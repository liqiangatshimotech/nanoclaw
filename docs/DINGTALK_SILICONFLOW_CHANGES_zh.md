# DingTalk + SiliconFlow 改动说明

本文档记录 **2026-03-13** 的两类修复：

1. 钉钉消息因内容风控被拦截时，用户端无感知的问题。
2. 使用 SiliconFlow 时的 Anthropic 兼容调用问题。

仓库中不包含任何真实 API Key。

---

## 1. 钉钉发送失败可见性修复

### 问题现象

日志显示“已发送”，但钉钉端收不到消息。

典型拦截返回：

- HTTP 状态码 `200`
- 响应体 `errcode=430104`
- `errmsg=the message contains inappropriate content`

旧逻辑只看 `response.ok`，没有检查钉钉返回体中的业务错误码。

### 修复内容

修改 `src/channels/dingtalk.ts`：

- 即使 HTTP 200，也解析响应 JSON 的 `errcode/errmsg`。
- `errcode != 0` 视为发送失败。
- 保留 markdown 失败后自动降级 text 的逻辑。
- 当失败错误码是 `430104` 时，自动再发一条简短提示给用户，内容包含：
  - 被拦截状态
  - 错误码
  - 钉钉返回原因（`errmsg`）

这样用户不会再遇到“无回执”的情况。

---

## 2. SiliconFlow 兼容性修复

### 问题现象

接 SiliconFlow（Anthropic 兼容）时出现两类问题：

1. `ANTHROPIC_BASE_URL` 带 `/v1` 时可能出现路径叠加：
   - `/v1/v1/messages`
2. 部分上游要求 `thinking` 必须显式带 `type`：
   - `enabled` / `disabled`

### 修复内容

修改 `src/credential-proxy.ts`：

- 在转发前增加 `normalizeThinkingPayload(...)`。
- 对 `/messages` 的 JSON 请求自动标准化 `thinking` 字段：
  - `{ budget_tokens: 16 }` -> `{ type: "enabled", budget_tokens: 16 }`
  - `true` -> `{ type: "enabled" }`
  - `false` -> `{ type: "disabled" }`
- 标准化后重新计算 `content-length`。

---

## 3. SiliconFlow 配置方式

`.env` 建议如下（示例占位，不要填真实密钥到仓库）：

```bash
# 本项目建议 BASE_URL 不带 /v1
ANTHROPIC_BASE_URL=https://api.siliconflow.cn

# 二选一
# 方案 A
ANTHROPIC_API_KEY=sk-xxxxx
# 方案 B
# ANTHROPIC_AUTH_TOKEN=sk-xxxxx

ANTHROPIC_MODEL=Pro/zai-org/GLM-5
```

注意：

- 不要提交真实 API Key。
- 在本项目里 `ANTHROPIC_BASE_URL` 推荐不带 `/v1`。

---

## 4. 测试更新

- `src/channels/dingtalk.test.ts`
  - 新增：命中 `430104` 时会给用户发送拦截原因提示
  - 调整：fetch mock 改为返回 `text()`，匹配真实解析逻辑
- `src/credential-proxy.test.ts`
  - 新增：`thinking` 对象/布尔值标准化用例

---

## 5. 验证命令

```bash
npm run build
npx vitest run src/channels/dingtalk.test.ts
npx vitest run src/credential-proxy.test.ts
```

运行时若触发钉钉拦截，日志应出现：

- `DingTalk markdown send rejected; falling back to text`
- `Failed to send DingTalk message`
- `Sent DingTalk content-block notice`

---

## 6. 详细问答

### 问：为什么日志里看起来发出去了，但钉钉没有收到？

答：钉钉可能返回 HTTP 200，但在业务层拒绝消息。  
真正的拒绝信息在响应体 JSON（如 `errcode=430104`），不在 HTTP 状态码里。

### 问：现在被风控拦截时系统会怎么处理？

答：系统会解析 `errcode/errmsg`。如果是 `430104`，会自动在同一会话再发一条纯文本提示，明确告知“上一条被拦截”以及原因。

### 问：为什么 `ANTHROPIC_BASE_URL` 建议不带 `/v1`？

答：本项目代理层会再拼接请求路径（例如 `/v1/messages`）。  
如果基础地址已经带 `/v1`，可能变成 `/v1/v1/messages`。

### 问：`API Error: 400 thinking type should be enabled or disabled` 是什么原因？

答：上游要求 `thinking.type` 必填且只能是 `enabled` 或 `disabled`。  
现在代理会在转发前自动把常见 `thinking` 写法标准化成兼容格式。

### 问：这次改动会不会把 API Key 提交到仓库？

答：不会。文档和 `.env.example` 只使用占位符（`sk-xxxxx`），并且明确注明不要提交真实密钥。
