/**
 * Anthropic API Cloudflare Worker 代理服务
 *
 * 功能：
 *  - 完整代理 Anthropic API（/v1/messages、/v1/complete 等所有端点）
 *  - 支持流式响应（SSE）
 *  - 可选的访问控制（PROXY_AUTH_KEY）
 *  - CORS 处理
 *  - 简单速率限制（基于 IP，依赖 CF 头信息）
 *  - 健康检查端点
 */

// ===================== 常量 =====================

const ANTHROPIC_API_VERSION_HEADER = "anthropic-version";
const DEFAULT_API_VERSION = "2023-06-01";

// ===================== 入口 =====================

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleRequest(request, env, ctx);
    } catch (err) {
      console.error("[Worker] Unhandled error:", err);
      return errorResponse(500, "Internal server error", err.message);
    }
  },
};

// ===================== 请求分发 =====================

async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  // 日志
  if (env.ENABLE_LOGGING === "true") {
    console.log(`[${method}] ${url.pathname}`);
  }

  // 健康检查
  if (url.pathname === "/health" || url.pathname === "/ping") {
    return healthCheck();
  }

  // CORS 预检
  if (method === "OPTIONS") {
    return handleCORS(request, env);
  }

  // 代理路径匹配：支持 /anthropic/v1/... 或直接 /v1/...
  const proxyPrefix = env.PROXY_PREFIX || "/anthropic";
  let apiPath = "";

  if (url.pathname.startsWith(proxyPrefix + "/")) {
    apiPath = url.pathname.slice(proxyPrefix.length);
  } else if (url.pathname.startsWith("/v1/")) {
    apiPath = url.pathname;
  } else {
    return errorResponse(
      404,
      "Not Found",
      `Path not found. Use ${proxyPrefix}/v1/<endpoint> or /v1/<endpoint>`
    );
  }

  // 访问控制：验证代理鉴权密钥（可选）
  if (env.PROXY_AUTH_KEY) {
    const authError = verifyProxyAuth(request, env.PROXY_AUTH_KEY);
    if (authError) return addCORSHeaders(authError, request, env);
  }

  // 速率限制
  const rateLimit = parseInt(env.RATE_LIMIT || "0", 10);
  if (rateLimit > 0) {
    const ip =
      request.headers.get("CF-Connecting-IP") ||
      request.headers.get("X-Real-IP") ||
      "unknown";
    const limited = await checkRateLimit(ip, rateLimit, ctx);
    if (limited) {
      return addCORSHeaders(
        errorResponse(429, "Too Many Requests", "Rate limit exceeded"),
        request,
        env
      );
    }
  }

  // 转发到 Anthropic API
  const proxyResponse = await proxyToAnthropic(request, apiPath, url, env);
  return addCORSHeaders(proxyResponse, request, env);
}

// ===================== 代理核心 =====================

async function proxyToAnthropic(request, apiPath, originalUrl, env) {
  const baseUrl = (env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");

  // 拼接目标 URL（保留查询参数）
  const targetUrl = `${baseUrl}${apiPath}${originalUrl.search}`;

  // 构建转发 Headers
  const forwardHeaders = new Headers();

  // 复制客户端原始 headers（排除敏感/跳过的字段）
  const skipHeaders = new Set([
    "host",
    "cf-ray",
    "cf-connecting-ip",
    "cf-ipcountry",
    "cf-visitor",
    "x-forwarded-for",
    "x-forwarded-proto",
    "x-real-ip",
    "connection",
    "keep-alive",
    "proxy-authorization",
    "proxy-authenticate",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    // 代理鉴权头（不转发给 Anthropic）
    "x-proxy-auth",
    "x-proxy-key",
  ]);

  for (const [key, value] of request.headers.entries()) {
    if (!skipHeaders.has(key.toLowerCase())) {
      forwardHeaders.set(key, value);
    }
  }

  // 注入 Anthropic API Key（从 Worker Secret 读取）
  if (env.ANTHROPIC_API_KEY) {
    forwardHeaders.set("x-api-key", env.ANTHROPIC_API_KEY);
  }

  // 确保 anthropic-version 头存在
  if (!forwardHeaders.has(ANTHROPIC_API_VERSION_HEADER)) {
    forwardHeaders.set(ANTHROPIC_API_VERSION_HEADER, DEFAULT_API_VERSION);
  }

  // content-type 默认为 json
  if (
    !forwardHeaders.has("content-type") &&
    ["POST", "PUT", "PATCH"].includes(request.method.toUpperCase())
  ) {
    forwardHeaders.set("content-type", "application/json");
  }

  // 构建转发请求
  const proxyReq = new Request(targetUrl, {
    method: request.method,
    headers: forwardHeaders,
    body: ["GET", "HEAD"].includes(request.method.toUpperCase())
      ? undefined
      : request.body,
    // 流式转发不缓冲 body
    duplex: "half",
  });

  let upstream;
  try {
    upstream = await fetch(proxyReq);
  } catch (err) {
    console.error("[Proxy] Fetch error:", err);
    return errorResponse(502, "Bad Gateway", `Failed to reach Anthropic API: ${err.message}`);
  }

  // 构建响应 Headers（过滤掉不必要的上游头）
  const respHeaders = new Headers();
  const skipRespHeaders = new Set([
    "connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailers",
    "upgrade",
    "alt-svc",
  ]);

  for (const [key, value] of upstream.headers.entries()) {
    if (!skipRespHeaders.has(key.toLowerCase())) {
      respHeaders.set(key, value);
    }
  }

  // 添加代理标识
  respHeaders.set("x-proxy-by", "anthropic-cf-worker");

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  });
}

// ===================== CORS 处理 =====================

function handleCORS(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowedOrigins = env.ALLOWED_ORIGINS || "*";

  const isAllowed =
    allowedOrigins === "*" ||
    allowedOrigins
      .split(",")
      .map((o) => o.trim())
      .includes(origin);

  if (!isAllowed) {
    return new Response("CORS origin not allowed", { status: 403 });
  }

  return new Response(null, {
    status: 204,
    headers: buildCORSHeaders(origin, allowedOrigins),
  });
}

function addCORSHeaders(response, request, env) {
  const origin = request.headers.get("Origin") || "*";
  const allowedOrigins = env.ALLOWED_ORIGINS || "*";
  const corsHeaders = buildCORSHeaders(origin, allowedOrigins);

  const newHeaders = new Headers(response.headers);
  for (const [key, value] of corsHeaders.entries()) {
    newHeaders.set(key, value);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

function buildCORSHeaders(origin, allowedOrigins) {
  const headers = new Headers();
  const resolvedOrigin = allowedOrigins === "*" ? "*" : origin;

  headers.set("Access-Control-Allow-Origin", resolvedOrigin);
  headers.set(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS"
  );
  headers.set(
    "Access-Control-Allow-Headers",
    [
      "Content-Type",
      "Authorization",
      "x-api-key",
      "anthropic-version",
      "anthropic-beta",
      "x-proxy-auth",
      "x-proxy-key",
    ].join(", ")
  );
  headers.set("Access-Control-Max-Age", "86400");
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set(
    "Access-Control-Expose-Headers",
    "Content-Type, x-request-id, request-id"
  );

  return headers;
}

// ===================== 鉴权 =====================

function verifyProxyAuth(request, proxyAuthKey) {
  // 支持两种方式传入代理密钥
  const key =
    request.headers.get("x-proxy-auth") ||
    request.headers.get("x-proxy-key") ||
    extractBearerToken(request.headers.get("authorization"));

  if (!key || key !== proxyAuthKey) {
    return errorResponse(
      401,
      "Unauthorized",
      "Invalid or missing proxy authentication key. Set x-proxy-auth header."
    );
  }
  return null;
}

function extractBearerToken(authHeader) {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}

// ===================== 速率限制（内存级，单 Worker 实例） =====================

// 注意：Cloudflare Worker 每个实例有独立内存，此实现适用于轻量限流。
// 生产环境建议使用 Durable Objects 或 KV 进行全局限流。
const rateLimitMap = new Map();

async function checkRateLimit(ip, limitPerMinute, ctx) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const key = `${ip}:${Math.floor(now / windowMs)}`;

  const current = rateLimitMap.get(key) || 0;
  if (current >= limitPerMinute) {
    return true; // 超出限制
  }

  rateLimitMap.set(key, current + 1);

  // 清理过期条目
  ctx.waitUntil(
    Promise.resolve().then(() => {
      const expiredKey = `${ip}:${Math.floor((now - windowMs) / windowMs)}`;
      rateLimitMap.delete(expiredKey);
    })
  );

  return false;
}

// ===================== 健康检查 =====================

function healthCheck() {
  return new Response(
    JSON.stringify({
      status: "ok",
      service: "anthropic-cf-proxy",
      timestamp: new Date().toISOString(),
      version: "1.0.0",
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }
  );
}

// ===================== 工具函数 =====================

function errorResponse(status, error, message) {
  return new Response(
    JSON.stringify({
      error: {
        type: error.toLowerCase().replace(/\s+/g, "_"),
        message,
      },
    }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    }
  );
}
