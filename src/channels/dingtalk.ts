import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream';

import { ASSISTANT_NAME, TRIGGER_PATTERN } from '../config.js';
import { readEnvFile } from '../env.js';
import { logger } from '../logger.js';
import { registerChannel, ChannelOpts } from './registry.js';
import {
  Channel,
  OnChatMetadata,
  OnInboundMessage,
  RegisteredGroup,
} from '../types.js';

const MAX_MESSAGE_LENGTH = 4000;
const MAX_MARKDOWN_TITLE_LENGTH = 64;

interface DingTalkRobotMessage {
  msgId?: string;
  msgtype?: string;
  conversationId?: string;
  conversationType?: string;
  conversationTitle?: string;
  conversationName?: string;
  senderId?: string;
  senderStaffId?: string;
  senderNick?: string;
  chatbotUserId?: string;
  createAt?: number;
  isInAtList?: boolean;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  text?: {
    content?: string;
  };
  content?: {
    fileName?: string;
  };
  richText?: Array<{
    text?: string;
  }>;
}

interface DingTalkStreamEnvelope {
  data: string | DingTalkRobotMessage;
  headers?: {
    messageId?: string;
  };
}

interface SessionWebhookCacheEntry {
  webhook: string;
  expiresAt: number;
}

interface DingTalkWebhookResponse {
  errcode?: number;
  errmsg?: string;
  [key: string]: unknown;
}

interface DingTalkSendResult {
  ok: boolean;
  status: number;
  errcode?: number;
  errmsg?: string;
  rawBody?: string;
}

interface DingTalkSendErrorDetails {
  status: number;
  errcode?: number;
  errmsg?: string;
}

interface DingTalkSendError extends Error {
  details?: DingTalkSendErrorDetails;
}

export interface DingTalkChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
}

export class DingTalkChannel implements Channel {
  name = 'dingtalk';

  private client: any | null = null;
  private connected = false;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly opts: DingTalkChannelOpts;
  private readonly sessionWebhooks = new Map<
    string,
    SessionWebhookCacheEntry
  >();

  constructor(
    clientId: string,
    clientSecret: string,
    opts: DingTalkChannelOpts,
  ) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.opts = opts;
  }

  async connect(): Promise<void> {
    this.client = new DWClient({
      clientId: this.clientId,
      clientSecret: this.clientSecret,
    });

    this.client.registerCallbackListener(
      TOPIC_ROBOT,
      async (payload: DingTalkStreamEnvelope) => {
        await this.handleRobotMessage(payload);
      },
    );

    await Promise.resolve(this.client.connect());
    this.connected = true;

    logger.info('DingTalk bot connected');
    console.log('\n  DingTalk bot connected');
    console.log('  In a DingTalk group, @ the bot and send /chatid\n');
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    if (!this.client) {
      logger.warn({ jid }, 'DingTalk client not initialized');
      return;
    }

    const entry = this.getSessionWebhook(jid);
    if (!entry) {
      logger.warn(
        { jid },
        'No active DingTalk session webhook for conversation; cannot send',
      );
      return;
    }

    try {
      await this.postMarkdown(entry.webhook, text);
      logger.info({ jid, length: text.length }, 'DingTalk message sent');
    } catch (err) {
      logger.error({ jid, err }, 'Failed to send DingTalk message');
      const details = this.extractSendErrorDetails(err);
      if (details?.errcode === 430104) {
        await this.sendContentBlockedNotice(entry.webhook, jid, details);
      }
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith('ding:');
  }

  async disconnect(): Promise<void> {
    this.connected = false;

    if (this.client && typeof this.client.disconnect === 'function') {
      await Promise.resolve(this.client.disconnect());
    }

    this.client = null;
    this.sessionWebhooks.clear();
    logger.info('DingTalk bot disconnected');
  }

  async setTyping(_jid: string, _isTyping: boolean): Promise<void> {
    // DingTalk app bots do not expose a typing indicator in this integration path.
  }

  private async handleRobotMessage(
    payload: DingTalkStreamEnvelope,
  ): Promise<void> {
    const raw = this.parsePayload(payload);
    if (!raw?.conversationId) {
      logger.warn({ payload }, 'Invalid DingTalk robot payload');
      return;
    }

    const chatJid = `ding:${raw.conversationId}`;
    const isGroup = this.isGroupConversation(raw.conversationType);
    const timestamp = new Date(raw.createAt || Date.now()).toISOString();
    const sender = raw.senderStaffId || raw.senderId || '';
    const senderName =
      raw.senderNick || raw.senderStaffId || raw.senderId || 'Unknown';
    const chatName = isGroup
      ? raw.conversationTitle || raw.conversationName || chatJid
      : raw.senderNick ||
        raw.conversationTitle ||
        raw.conversationName ||
        chatJid;

    this.rememberSessionWebhook(chatJid, raw);
    this.opts.onChatMetadata(chatJid, timestamp, chatName, 'dingtalk', isGroup);

    if (raw.chatbotUserId && raw.senderId === raw.chatbotUserId) {
      logger.debug({ chatJid }, 'Ignoring DingTalk bot self-message');
      return;
    }

    const rawText = this.extractRawText(raw).trim();
    if (rawText === '/chatid' || rawText === 'chatid') {
      await this.replyWithChatId(chatJid, isGroup);
      return;
    }

    const group = this.opts.registeredGroups()[chatJid];
    if (!group) {
      logger.debug(
        { chatJid, chatName },
        'Message from unregistered DingTalk chat',
      );
      return;
    }

    const content = this.normalizeInboundContent(raw, rawText);
    const messageId = raw.msgId || payload.headers?.messageId || timestamp;

    this.opts.onMessage(chatJid, {
      id: messageId,
      chat_jid: chatJid,
      sender,
      sender_name: senderName,
      content,
      timestamp,
      is_from_me: false,
    });

    logger.info(
      { chatJid, chatName, sender: senderName },
      'DingTalk message stored',
    );
  }

  private parsePayload(
    payload: DingTalkStreamEnvelope,
  ): DingTalkRobotMessage | null {
    try {
      return typeof payload.data === 'string'
        ? (JSON.parse(payload.data) as DingTalkRobotMessage)
        : payload.data;
    } catch (err) {
      logger.error({ err, payload }, 'Failed to parse DingTalk payload');
      return null;
    }
  }

  private extractRawText(raw: DingTalkRobotMessage): string {
    const msgtype = (raw.msgtype || '').toLowerCase();

    if (msgtype === 'text') {
      return raw.text?.content || '';
    }

    if (msgtype === 'richtext') {
      return (raw.richText || [])
        .map((block) => block.text || '')
        .join('\n')
        .trim();
    }

    if (msgtype === 'file') {
      const name = raw.content?.fileName || 'file';
      return `[File: ${name}]`;
    }

    if (msgtype === 'picture' || msgtype === 'image') {
      return '[Image]';
    }

    if (msgtype === 'audio') {
      return '[Audio]';
    }

    if (msgtype === 'video') {
      return '[Video]';
    }

    return `[DingTalk ${raw.msgtype || 'message'}]`;
  }

  private normalizeInboundContent(
    raw: DingTalkRobotMessage,
    rawText: string,
  ): string {
    let content = rawText || `[DingTalk ${raw.msgtype || 'message'}]`;

    if (raw.isInAtList && !TRIGGER_PATTERN.test(content)) {
      content = `@${ASSISTANT_NAME} ${content}`;
    }

    return content.trim();
  }

  private isGroupConversation(conversationType?: string): boolean {
    if (conversationType === '2') return false;
    return true;
  }

  private rememberSessionWebhook(
    chatJid: string,
    raw: DingTalkRobotMessage,
  ): void {
    if (!raw.sessionWebhook) return;

    const expiresAt =
      raw.sessionWebhookExpiredTime && raw.sessionWebhookExpiredTime > 0
        ? raw.sessionWebhookExpiredTime
        : Date.now() + 15 * 60 * 1000;

    this.sessionWebhooks.set(chatJid, {
      webhook: raw.sessionWebhook,
      expiresAt,
    });
  }

  private getSessionWebhook(
    chatJid: string,
  ): SessionWebhookCacheEntry | undefined {
    const entry = this.sessionWebhooks.get(chatJid);
    if (!entry) return undefined;

    if (entry.expiresAt <= Date.now()) {
      this.sessionWebhooks.delete(chatJid);
      return undefined;
    }

    return entry;
  }

  private async replyWithChatId(
    chatJid: string,
    isGroup: boolean,
  ): Promise<void> {
    const text = `Chat ID: ${chatJid}\nType: ${isGroup ? 'group' : 'private'}`;
    const entry = this.getSessionWebhook(chatJid);

    if (!entry) {
      logger.warn(
        { chatJid },
        'Cannot reply to /chatid without a session webhook',
      );
      return;
    }

    await this.postText(entry.webhook, text);
  }

  private async postText(webhook: string, text: string): Promise<void> {
    if (!this.client) {
      throw new Error('DingTalk client not initialized');
    }

    const accessToken = await Promise.resolve(this.client.getAccessToken());
    const chunks = this.chunkText(text);

    for (const chunk of chunks) {
      await this.postTextChunk(webhook, accessToken, chunk);
    }
  }

  private async postMarkdown(webhook: string, text: string): Promise<void> {
    if (!this.client) {
      throw new Error('DingTalk client not initialized');
    }

    const accessToken = await Promise.resolve(this.client.getAccessToken());
    const normalized = this.normalizeOutboundMarkdown(text);
    const chunks = this.chunkText(normalized);

    for (const chunk of chunks) {
      const result = await this.sendWebhookChunk(webhook, accessToken, {
        msgtype: 'markdown',
        markdown: {
          title: this.deriveMarkdownTitle(chunk),
          text: chunk,
        },
      });

      if (!result.ok) {
        logger.warn(
          {
            status: result.status,
            errcode: result.errcode,
            errmsg: result.errmsg,
            rawBody: result.rawBody?.slice(0, 300),
          },
          'DingTalk markdown send rejected; falling back to text',
        );
        await this.postTextChunk(
          webhook,
          accessToken,
          this.renderMarkdownAsText(chunk),
        );
      }
    }
  }

  private async postTextChunk(
    webhook: string,
    accessToken: string,
    text: string,
  ): Promise<void> {
    const result = await this.sendWebhookChunk(webhook, accessToken, {
      msgtype: 'text',
      text: { content: text },
    });

    if (!result.ok) {
      const error = new Error(
        `DingTalk webhook rejected: status=${result.status}, errcode=${
          result.errcode ?? 'unknown'
        }, errmsg=${result.errmsg || 'unknown'}`,
      ) as DingTalkSendError;
      error.details = {
        status: result.status,
        errcode: result.errcode,
        errmsg: result.errmsg,
      };
      throw error;
    }
  }

  private extractSendErrorDetails(err: unknown): DingTalkSendErrorDetails | null {
    if (!err || typeof err !== 'object') return null;
    const details = (err as DingTalkSendError).details;
    if (!details || typeof details !== 'object') return null;
    return details;
  }

  private async sendContentBlockedNotice(
    webhook: string,
    jid: string,
    details: DingTalkSendErrorDetails,
  ): Promise<void> {
    const code = details.errcode ?? 'unknown';
    const reason = (details.errmsg || 'content check failed')
      .replace(/\s+/g, ' ')
      .trim();
    const notice = `提示：上一条回复未能送达，钉钉内容审核未通过（错误码 ${code}）。原因：${reason}。请回复“简版”让我重试。`;

    try {
      await this.postText(webhook, notice);
      logger.warn(
        { jid, errcode: details.errcode, errmsg: details.errmsg },
        'Sent DingTalk content-block notice',
      );
    } catch (notifyErr) {
      logger.error(
        { jid, err: notifyErr },
        'Failed to send DingTalk content-block notice',
      );
    }
  }

  private async sendWebhookChunk(
    webhook: string,
    accessToken: string,
    payload: Record<string, unknown>,
  ): Promise<DingTalkSendResult> {
    const response = await fetch(webhook, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify(payload),
    });
    return this.parseWebhookResponse(response);
  }

  private async parseWebhookResponse(
    response: Response,
  ): Promise<DingTalkSendResult> {
    let rawBody = '';
    try {
      rawBody = await response.text();
    } catch {
      // ignore body parse errors and fall back to status code checks
    }

    if (!response.ok) {
      return { ok: false, status: response.status, rawBody };
    }

    if (!rawBody) {
      return { ok: true, status: response.status };
    }

    try {
      const parsed = JSON.parse(rawBody) as DingTalkWebhookResponse;
      const errcode =
        typeof parsed.errcode === 'number' ? parsed.errcode : undefined;
      const errmsg = typeof parsed.errmsg === 'string' ? parsed.errmsg : '';

      if (errcode !== undefined && errcode !== 0) {
        return {
          ok: false,
          status: response.status,
          errcode,
          errmsg,
          rawBody,
        };
      }

      return {
        ok: true,
        status: response.status,
        errcode,
        errmsg,
        rawBody,
      };
    } catch {
      // Some gateways return non-JSON success payloads; treat as success.
      return { ok: true, status: response.status, rawBody };
    }
  }

  private chunkText(text: string): string[] {
    if (text.length <= MAX_MESSAGE_LENGTH) return [text];

    const chunks: string[] = [];
    let remaining = text;

    while (remaining.length > MAX_MESSAGE_LENGTH) {
      const boundary = this.findChunkBoundary(remaining);
      chunks.push(remaining.slice(0, boundary).trimEnd());
      remaining = remaining.slice(boundary).trimStart();
    }

    if (remaining) {
      chunks.push(remaining);
    }

    return chunks;
  }

  private findChunkBoundary(text: string): number {
    const preferredBoundaries = ['\n\n', '\n', ' '];

    for (const marker of preferredBoundaries) {
      const index = text.lastIndexOf(marker, MAX_MESSAGE_LENGTH);
      if (index >= Math.floor(MAX_MESSAGE_LENGTH / 2)) {
        return index;
      }
    }

    return MAX_MESSAGE_LENGTH;
  }

  private normalizeOutboundMarkdown(text: string): string {
    const normalized = text.replace(/\r\n?/g, '\n').trim();
    return normalized || '(empty response)';
  }

  private deriveMarkdownTitle(text: string): string {
    const firstLine = text
      .split('\n')
      .map((line) => this.stripMarkdown(line))
      .find((line) => line.length > 0);

    return (firstLine || 'NanoClaw').slice(0, MAX_MARKDOWN_TITLE_LENGTH);
  }

  private stripMarkdown(text: string): string {
    return text
      .replace(/^(\s{0,3}(#{1,6})\s+|\s*[-*+]\s+|\s*\d+\.\s+|\s*>\s?)/, '')
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/(\*\*|__|\*|_|~~)/g, '')
      .trim();
  }

  private renderMarkdownAsText(text: string): string {
    return (
      text
        .replace(/\r\n?/g, '\n')
        .replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_match, lang, code) => {
          const label = lang.trim() ? `[${lang.trim()}]` : '[code]';
          const body = code
            .trimEnd()
            .split('\n')
            .map((line: string) => `    ${line}`)
            .join('\n');
          return `${label}\n${body}`;
        })
        .replace(/`([^`]+)`/g, '$1')
        .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1 ($2)')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
        .replace(/^\s{0,3}(#{1,6})\s+/gm, '')
        .replace(/^\s*>\s?/gm, '| ')
        .replace(/^\s*[-*+]\s+/gm, '• ')
        .replace(/(\*\*|__)(.*?)\1/g, '$2')
        .replace(/(\*|_)(.*?)\1/g, '$2')
        .replace(/~~(.*?)~~/g, '$1')
        .replace(/\n{3,}/g, '\n\n')
        .trim() || '(empty response)'
    );
  }
}

registerChannel('dingtalk', (opts: ChannelOpts) => {
  const envVars = readEnvFile(['DINGTALK_CLIENT_ID', 'DINGTALK_CLIENT_SECRET']);
  const clientId =
    process.env.DINGTALK_CLIENT_ID || envVars.DINGTALK_CLIENT_ID || '';
  const clientSecret =
    process.env.DINGTALK_CLIENT_SECRET || envVars.DINGTALK_CLIENT_SECRET || '';

  if (!clientId || !clientSecret) {
    logger.warn(
      'DingTalk: DINGTALK_CLIENT_ID and DINGTALK_CLIENT_SECRET must be set',
    );
    return null;
  }

  return new DingTalkChannel(clientId, clientSecret, opts);
});
