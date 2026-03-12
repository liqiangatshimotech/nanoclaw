/**
 * Credential proxy for container isolation.
 * Containers connect here instead of directly to the Anthropic API.
 * The proxy injects real credentials so containers never see them.
 *
 * Two auth modes:
 *   API key:  Proxy injects x-api-key on every request.
 *   OAuth:    Container CLI exchanges its placeholder token for a temp
 *             API key via /api/oauth/claude_cli/create_api_key.
 *             Proxy injects real OAuth token on that exchange request;
 *             subsequent requests carry the temp key which is valid as-is.
 */
import { createServer, Server } from 'http';
import { request as httpsRequest } from 'https';
import { request as httpRequest, RequestOptions } from 'http';

import { readEnvFile } from './env.js';
import { logger } from './logger.js';

export type AuthMode = 'api-key' | 'oauth';

export interface ProxyConfig {
  authMode: AuthMode;
}

function buildUpstreamPath(
  upstreamUrl: URL,
  requestUrl: string | undefined,
): string {
  const [requestPath = '/', query = ''] = (requestUrl || '/').split('?', 2);
  const basePath =
    upstreamUrl.pathname && upstreamUrl.pathname !== '/'
      ? upstreamUrl.pathname.replace(/\/$/, '')
      : '';
  const normalizedRequestPath = requestPath.startsWith('/')
    ? requestPath
    : `/${requestPath}`;

  return `${basePath}${normalizedRequestPath}${query ? `?${query}` : ''}`;
}

function normalizeThinkingPayload(
  requestUrl: string | undefined,
  contentType: string | number | string[] | undefined,
  body: Buffer,
): { body: Buffer; changed: boolean } {
  const [requestPath = '/'] = (requestUrl || '/').split('?', 2);
  if (!requestPath.endsWith('/messages')) {
    return { body, changed: false };
  }

  const contentTypeValue = Array.isArray(contentType)
    ? contentType.join(';')
    : String(contentType || '');
  if (!contentTypeValue.toLowerCase().includes('application/json')) {
    return { body, changed: false };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf-8'));
  } catch {
    return { body, changed: false };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { body, changed: false };
  }

  const data = payload as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(data, 'thinking')) {
    return { body, changed: false };
  }

  const thinking = data.thinking;
  let normalizedThinking: Record<string, unknown>;

  if (typeof thinking === 'boolean') {
    normalizedThinking = { type: thinking ? 'enabled' : 'disabled' };
  } else if (typeof thinking === 'string') {
    const t = thinking.toLowerCase();
    normalizedThinking = { type: t === 'enabled' ? 'enabled' : 'disabled' };
  } else if (
    thinking &&
    typeof thinking === 'object' &&
    !Array.isArray(thinking)
  ) {
    const t = { ...(thinking as Record<string, unknown>) };
    const currentType =
      typeof t.type === 'string' ? String(t.type).toLowerCase() : '';

    if (currentType === 'enabled' || currentType === 'disabled') {
      return { body, changed: false };
    }

    const shouldEnable =
      t.enabled === true ||
      typeof t.budget_tokens === 'number' ||
      typeof t.max_tokens === 'number';

    t.type = shouldEnable ? 'enabled' : 'disabled';
    delete t.enabled;
    normalizedThinking = t;
  } else {
    normalizedThinking = { type: 'disabled' };
  }

  data.thinking = normalizedThinking;
  return {
    body: Buffer.from(JSON.stringify(data)),
    changed: true,
  };
}

export function startCredentialProxy(
  port: number,
  host = '127.0.0.1',
): Promise<Server> {
  const secrets = readEnvFile([
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
  ]);

  const authMode: AuthMode = secrets.CLAUDE_CODE_OAUTH_TOKEN
    ? 'oauth'
    : secrets.ANTHROPIC_API_KEY || secrets.ANTHROPIC_AUTH_TOKEN
      ? 'api-key'
      : 'oauth';
  const apiKey = secrets.ANTHROPIC_API_KEY || secrets.ANTHROPIC_AUTH_TOKEN;
  const oauthToken = secrets.CLAUDE_CODE_OAUTH_TOKEN;

  const upstreamUrl = new URL(
    secrets.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
  );
  const isHttps = upstreamUrl.protocol === 'https:';
  const makeRequest = isHttps ? httpsRequest : httpRequest;

  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks);
        const headers: Record<string, string | number | string[] | undefined> =
          {
            ...(req.headers as Record<string, string>),
            host: upstreamUrl.host,
            'content-length': rawBody.length,
          };

        // Strip hop-by-hop headers that must not be forwarded by proxies
        delete headers['connection'];
        delete headers['keep-alive'];
        delete headers['transfer-encoding'];

        if (authMode === 'api-key') {
          // API key mode: inject x-api-key on every request
          delete headers['x-api-key'];
          headers['x-api-key'] = apiKey;
        } else {
          // OAuth mode: replace placeholder Bearer token with the real one
          // only when the container actually sends an Authorization header
          // (exchange request + auth probes). Post-exchange requests use
          // x-api-key only, so they pass through without token injection.
          if (headers['authorization']) {
            delete headers['authorization'];
            if (oauthToken) {
              headers['authorization'] = `Bearer ${oauthToken}`;
            }
          }
        }

        const normalized = normalizeThinkingPayload(
          req.url,
          headers['content-type'],
          rawBody,
        );
        const body = normalized.body;
        if (normalized.changed) {
          logger.debug({ url: req.url }, 'Normalized thinking payload');
        }
        headers['content-length'] = body.length;

        const upstream = makeRequest(
          {
            hostname: upstreamUrl.hostname,
            port: upstreamUrl.port || (isHttps ? 443 : 80),
            path: buildUpstreamPath(upstreamUrl, req.url),
            method: req.method,
            headers,
          } as RequestOptions,
          (upRes) => {
            res.writeHead(upRes.statusCode!, upRes.headers);
            upRes.pipe(res);
          },
        );

        upstream.on('error', (err) => {
          logger.error(
            { err, url: req.url },
            'Credential proxy upstream error',
          );
          if (!res.headersSent) {
            res.writeHead(502);
            res.end('Bad Gateway');
          }
        });

        upstream.write(body);
        upstream.end();
      });
    });

    server.listen(port, host, () => {
      logger.info({ port, host, authMode }, 'Credential proxy started');
      resolve(server);
    });

    server.on('error', reject);
  });
}

/** Detect which auth mode the host is configured for. */
export function detectAuthMode(): AuthMode {
  const secrets = readEnvFile([
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
  ]);

  if (secrets.CLAUDE_CODE_OAUTH_TOKEN) return 'oauth';
  return secrets.ANTHROPIC_API_KEY || secrets.ANTHROPIC_AUTH_TOKEN
    ? 'api-key'
    : 'oauth';
}

export { buildUpstreamPath };
