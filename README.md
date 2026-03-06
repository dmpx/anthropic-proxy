# Anthropic API Cloudflare Worker 代理

通过部署在 Cloudflare Worker 上的代理服务，中转 Anthropic API 请求，解决网络访问限制问题。

## ✨ 功能特性

- 🔀 **完整代理** — 支持 Anthropic 所有 API 端点（`/v1/messages`、`/v1/complete` 等）
- 🌊 **流式响应** — 完整透传 SSE 流式输出，延迟极低
- 🔐 **访问控制** — 可选代理鉴权密钥（`PROXY_AUTH_KEY`），防止接口被滥用
- 🌐 **CORS 支持** — 完整 CORS 配置，支持浏览器直接调用
- ⚡ **速率限制** — 基于 IP 的每分钟请求限制（可选）
- 🩺 **健康检查** — 内置 `/health` 端点
- 🏷️ **多环境** — 开发 / 预发布 / 生产三套环境配置

## 📁 项目结构

```
anthropic-cf-proxy/
├── src/
│   └── index.js          # Worker 主逻辑
├── .dev.vars.example     # 本地开发环境变量示例
├── .gitignore
├── package.json
├── wrangler.toml         # Cloudflare Worker 配置
└── README.md
```

## 🚀 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 登录 Cloudflare

```bash
npx wrangler login
```

### 3. 配置本地开发变量

```bash
# 复制示例文件
cp .dev.vars.example .dev.vars

# 编辑 .dev.vars，填入真实的 Anthropic API Key
```

`.dev.vars` 内容示例：

```ini
ANTHROPIC_API_KEY=sk-ant-api03-你的真实密钥
# PROXY_AUTH_KEY=可选的代理访问密钥
```

### 4. 本地开发调试

```bash
npm run dev
# 或
npx wrangler dev
```

启动后访问 `http://localhost:8787`

### 5. 部署到 Cloudflare

**第一步：设置 Secret（API Key 不明文存储）**

```bash
# 设置 Anthropic API Key
npx wrangler secret put ANTHROPIC_API_KEY

# 可选：设置代理访问控制密钥
npx wrangler secret put PROXY_AUTH_KEY
```

**第二步：部署**

```bash
# 部署到默认环境
npm run deploy

# 或部署到生产环境
npx wrangler deploy --env production
```

部署成功后，你的代理地址为：
```
https://anthropic-proxy.<你的子域名>.workers.dev
```

---

## 🔧 配置说明

### `wrangler.toml` 环境变量

| 变量名 | 默认值 | 说明 |
|--------|--------|------|
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Anthropic API 上游地址 |
| `ALLOWED_ORIGINS` | `*` | 允许的 CORS 来源，逗号分隔，`*` 表示全部允许 |
| `PROXY_PREFIX` | `/anthropic` | 代理路径前缀 |
| `ENABLE_LOGGING` | `true` | 是否开启请求日志 |
| `RATE_LIMIT` | `60` | 每 IP 每分钟最大请求数，`0` 为不限制 |

### Secrets（通过 `wrangler secret put` 设置）

| 变量名 | 必填 | 说明 |
|--------|------|------|
| `ANTHROPIC_API_KEY` | ✅ 必填 | Anthropic 官方 API Key（`sk-ant-...`） |
| `PROXY_AUTH_KEY` | 可选 | 代理访问控制密钥，设置后客户端必须携带此密钥 |

---

## 📡 使用方式

### 访问路径格式

代理支持两种路径格式：

```
# 带前缀（默认）
https://your-worker.workers.dev/anthropic/v1/messages

# 直接路径
https://your-worker.workers.dev/v1/messages
```

### 示例：调用 Messages API

```bash
curl https://your-worker.workers.dev/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-opus-4-5",
    "max_tokens": 1024,
    "messages": [
      {"role": "user", "content": "Hello, Claude!"}
    ]
  }'
```

> ℹ️ **无需在客户端携带 `x-api-key`**，API Key 已在 Worker 端注入。

### 若设置了 `PROXY_AUTH_KEY`，客户端需携带：

```bash
curl https://your-worker.workers.dev/v1/messages \
  -H "x-proxy-auth: 你设置的代理密钥" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{ ... }'
```

### 流式响应（SSE）

```bash
curl https://your-worker.workers.dev/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-opus-4-5",
    "max_tokens": 1024,
    "stream": true,
    "messages": [
      {"role": "user", "content": "写一首诗"}
    ]
  }'
```

### 在 SDK 中使用

#### Python

```python
import anthropic

client = anthropic.Anthropic(
    api_key="any-string",          # Worker 端会替换为真实 Key，此处填任意值
    base_url="https://your-worker.workers.dev",
    default_headers={
        # 若设置了 PROXY_AUTH_KEY
        "x-proxy-auth": "你的代理密钥",
    },
)

message = client.messages.create(
    model="claude-opus-4-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}],
)
print(message.content)
```

#### Node.js

```javascript
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  apiKey: "any-string",            // Worker 端会替换，此处填任意值
  baseURL: "https://your-worker.workers.dev",
  defaultHeaders: {
    // 若设置了 PROXY_AUTH_KEY
    "x-proxy-auth": "你的代理密钥",
  },
});

const message = await client.messages.create({
  model: "claude-opus-4-5",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(message.content);
```

### 健康检查

```bash
curl https://your-worker.workers.dev/health
# 返回：{"status":"ok","service":"anthropic-cf-proxy","timestamp":"...","version":"1.0.0"}
```

---

## 🛡️ 安全建议

1. **始终设置 `PROXY_AUTH_KEY`** — 防止代理被公开滥用，消耗你的 Anthropic 额度
2. **收窄 `ALLOWED_ORIGINS`** — 若只有特定前端使用，将来源限制为你的域名
3. **开启速率限制** — 生产环境建议设置合理的 `RATE_LIMIT`
4. **不要将 API Key 提交到 Git** — 始终通过 `wrangler secret put` 管理密钥

---

## 🔄 常用命令

```bash
# 本地开发（热重载）
npm run dev

# 查看线上日志
npm run tail

# 部署
npm run deploy

# 更新 Secret
npx wrangler secret put ANTHROPIC_API_KEY

# 列出所有 Secrets
npx wrangler secret list

# 删除 Secret
npx wrangler secret delete ANTHROPIC_API_KEY

# 查看 Worker 信息
npx wrangler whoami
```

---

## 📌 注意事项

- **速率限制是实例级别的**：Cloudflare Worker 是无状态的，每个实例有独立内存。生产环境若需要全局准确限流，需配合 Durable Objects 或 KV 实现。
- **免费计划限制**：Cloudflare Worker 免费计划每天有 10 万次请求限额，超出后请求会被丢弃。
- **超时限制**：Cloudflare Worker 单次请求最长执行时间为 30 秒（CPU 时间）。对于极长的流式响应，建议在付费计划下使用。

---

## 📄 License

MIT
