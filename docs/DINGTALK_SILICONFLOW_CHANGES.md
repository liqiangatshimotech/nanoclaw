# DingTalk + SiliconFlow Update Notes

This document describes the fixes made on **2026-03-13** for:

1. DingTalk replies not arriving when platform content moderation blocks outbound messages.
2. SiliconFlow compatibility for Anthropic-style traffic through the credential proxy.

No real API keys are included in this repository.

---

## 1. DingTalk Delivery Failure Visibility

### Problem

Some outbound replies were logged as sent but never appeared in DingTalk.

Typical blocked case:

- HTTP status was `200`
- DingTalk payload returned `errcode=430104`
- `errmsg=the message contains inappropriate content`

The old logic checked only `response.ok` and missed JSON-level business errors.

### Fix

Changed in `src/channels/dingtalk.ts`:

- Parse DingTalk response body (`errcode` / `errmsg`) even when status is 200.
- Treat non-zero `errcode` as send failure.
- Keep markdown -> text fallback when markdown is rejected.
- When send fails with `errcode=430104`, send an additional short text notice to the user including:
  - blocked status
  - error code
  - reason (`errmsg`)

This gives the user explicit feedback instead of silent non-delivery.

---

## 2. SiliconFlow Compatibility

### Problem

Two issues were observed while using SiliconFlow as Anthropic-compatible upstream:

1. Path duplication when `ANTHROPIC_BASE_URL` includes `/v1`:
   - forwarded path could become `/v1/v1/messages`
2. Some providers reject `thinking` payload without explicit `type`:
   - expected `type: enabled|disabled`

### Fix

Changed in `src/credential-proxy.ts`:

- Added `normalizeThinkingPayload(...)` before forwarding upstream.
- For `/messages` JSON requests, normalize `thinking` to Anthropic-compatible shape.
  - e.g. `{ budget_tokens: 16 }` -> `{ type: "enabled", budget_tokens: 16 }`
  - `true` -> `{ type: "enabled" }`
  - `false` -> `{ type: "disabled" }`
- Recalculate `content-length` after payload normalization.

---

## 3. SiliconFlow Configuration

Use `.env` values like below (example only):

```bash
# Keep BASE_URL without /v1 in this project
ANTHROPIC_BASE_URL=https://api.siliconflow.cn

# Use one credential mode:
# Option A
ANTHROPIC_API_KEY=sk-xxxxx
# Option B
# ANTHROPIC_AUTH_TOKEN=sk-xxxxx

ANTHROPIC_MODEL=Pro/zai-org/GLM-5
```

Important:

- Do **not** commit real API keys.
- In this codebase, prefer `https://api.siliconflow.cn` (without `/v1`) for `ANTHROPIC_BASE_URL`.

---

## 4. Tests Added/Updated

- `src/channels/dingtalk.test.ts`
  - verifies content-block (`430104`) notice is sent to user
  - updates fetch mocks to include response text payload
- `src/credential-proxy.test.ts`
  - verifies thinking normalization for object/boolean inputs

---

## 5. Verification Checklist

```bash
npm run build
npx vitest run src/channels/dingtalk.test.ts
npx vitest run src/credential-proxy.test.ts
```

At runtime, if DingTalk blocks content, logs should include:

- `DingTalk markdown send rejected; falling back to text`
- `Failed to send DingTalk message` (for blocked payload)
- `Sent DingTalk content-block notice` (for user-facing explanation)

---

## 6. Detailed Q&A

### Q1: Why did logs show "message sent" but DingTalk had no message?

A1: DingTalk can return HTTP 200 while still rejecting content at business level.  
The rejection appears in response JSON (`errcode=430104`), not HTTP status.

### Q2: What does the new behavior do when content is blocked?

A2: The channel now parses `errcode/errmsg` and sends a follow-up plain-text notice to the same chat for `430104`, so users can see that moderation blocked the previous reply and why.

### Q3: Why should `ANTHROPIC_BASE_URL` use `https://api.siliconflow.cn` instead of `/v1`?

A3: This project appends request path segments (for example `/v1/messages`) at proxy time.  
If base URL already contains `/v1`, forwarding can become `/v1/v1/messages`.

### Q4: What caused `API Error: 400 thinking type should be enabled or disabled`?

A4: Upstream expects `thinking.type` to be explicit.  
The proxy now normalizes common shapes to Anthropic-compatible form before forwarding.

### Q5: Does this change expose or commit private API keys?

A5: No. Documentation and `.env.example` only use placeholders (`sk-xxxxx`) and include explicit reminders not to commit real secrets.
