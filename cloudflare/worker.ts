interface WorkerEnv {
  ASSETS: {
    fetch: (request: Request) => Promise<Response>;
  };
  ALLOWED_ORIGINS?: string;
  EXTRA_ALLOWED_HOSTS?: string;
  ALLOW_NO_ORIGIN?: string;
}

const MAX_PROXY_BODY_BYTES = 25 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 90_000;

interface ProxyRequestBody {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyBase64?: string;
  bodyText?: string;
  multipart?: {
    fieldName: string;
    filename: string;
    mimeType: string;
    fileBase64: string;
    extraFields: Record<string, string>;
  };
  timeoutMs?: number;
}

const ALLOWED_PROXY_METHODS = new Set(['GET', 'POST']);

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'origin',
  'referer',
  'accept-encoding',
  'cookie',
  'set-cookie',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'true-client-ip',
]);

const DEFAULT_ALLOWED_EXACT_HOSTS = new Set([
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.deepseek.com',
  'api.groq.com',
  'api.x.ai',
  'dashscope.aliyuncs.com',
  'nls-gateway-cn-shanghai.aliyuncs.com',
  'nls-gateway-cn-beijing.aliyuncs.com',
  'api.mistral.ai',
  'wan.vnet.com',
  'api.assemblyai.com',
  'api.deepgram.com',
  'api.deepinfra.com',
  'api.gladia.io',
  'api.elevenlabs.io',
  'api.rev.ai',
  'api.soniox.com',
  'api.cartesia.ai',
  'api.tavily.com',
  'api.bochaai.com',
  'api.search.brave.com',
  'api.querit.ai',
  'openspeech.bytedance.com',
  'asr.tencentcloudapi.com',
  'vop.baidu.com',
  'aip.baidubce.com',
  'iat-api.xfyun.cn',
  'rtasr.xfyun.cn',
  'raasr.xfyun.cn',
  'tts-api.xfyun.cn',
  'itrans.xfyun.cn',
  'spark-api.xf-yun.com',
  'spark-api-open.xf-yun.com',
]);

const DEFAULT_ALLOWED_HOST_SUFFIXES = [
  '.stt.speech.microsoft.com',
  '.stt.speech.azure.cn',
  '.api.cognitive.microsoft.com',
  '.api.cognitive.azure.cn',
  '.cognitiveservices.azure.com',
  '.cognitiveservices.azure.cn',
  '.openai.azure.com',
  '.speechmatics.com',
];

function isBlockedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '0.0.0.0' || h === '::' || h === '::1') return true;
  if (h.endsWith('.local') || h.endsWith('.internal')) return true;
  // IPv4 私网/环回/链路本地/CGNAT/云元数据
  if (
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^169\.254\./.test(h) ||
    h === '168.63.129.16'
  ) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) {
    return true;
  }
  // IPv6 ULA (fc00::/7), link-local (fe80::/10), IPv4-mapped (::ffff:)
  if (/^(fc|fd)[0-9a-f]{0,2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h) || /^::ffff:/i.test(h)) {
    return true;
  }
  // 纯 IP 字面量（IPv4 十进制 / IPv6 冒号）一律禁止直接出站
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return true;
  return false;
}

function normalizeExtraAllowedHostEntry(raw: string): string | null {
  let entry = raw.trim().toLowerCase();
  if (!entry) return null;
  if (entry.startsWith('*.')) {
    entry = entry.slice(1);
  }
  if (entry.startsWith('.')) {
    // 拒绝单段顶级域通配后缀（如 .com / .cn / .），至少要求两级域名后缀（如 .example.com）
    const labels = entry
      .slice(1)
      .split('.')
      .filter(Boolean);
    if (labels.length < 2) return null;
    return `.${labels.join('.')}`;
  }
  return entry;
}

function isAllowedUpstreamHost(hostname: string, env: WorkerEnv): boolean {
  const h = hostname.toLowerCase();
  if (DEFAULT_ALLOWED_EXACT_HOSTS.has(h)) return true;
  if (DEFAULT_ALLOWED_HOST_SUFFIXES.some((suffix) => h.endsWith(suffix))) return true;
  const extras = (env.EXTRA_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(normalizeExtraAllowedHostEntry)
    .filter((entry): entry is string => entry !== null);
  return extras.some((entry) => (entry.startsWith('.') ? h.endsWith(entry) : h === entry));
}

function parseAllowedOrigins(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      // 自动规范化移除末尾斜杠与路径，避免 https://example.com/ 误判 403
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        out.add(parsed.origin.toLowerCase());
      }
    } catch {
      // ignore invalid origin entries
    }
  }
  return out;
}

function shouldStripForwardHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return HOP_BY_HOP_HEADERS.has(lower) || lower.startsWith('cf-');
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/**
 * 基于 ReadableStream 逐块累计真实字节数并硬截断，彻底阻断无 Content-Length 的 chunked 绕过与 128MB Isolate OOM。
 * 超限时立刻 cancel 流并返回 null。
 */
async function readStreamWithByteLimit(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function parseBoundedProxyRequest(
  request: Request,
): Promise<{ payload: ProxyRequestBody } | { errorResponse: Response }> {
  const bodyBytes = await readStreamWithByteLimit(request.body, MAX_PROXY_BODY_BYTES);
  if (bodyBytes === null) {
    return {
      errorResponse: Response.json(
        { ok: false, status: 413, bodyText: '代理请求体超过 25MB 安全上限' },
        { status: 413 },
      ),
    };
  }
  const rawBody = new TextDecoder('utf-8', { fatal: false }).decode(bodyBytes);
  const payload = JSON.parse(rawBody) as ProxyRequestBody;
  return { payload };
}

function attachAssetSecurityHeaders(assetResponse: Response): Response {
  const headers = new Headers(assetResponse.headers);
  headers.set('X-Frame-Options', 'DENY');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  const contentType = (headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html') && !headers.has('content-security-policy')) {
    headers.set(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss: http: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self' blob: data:; child-src 'self' blob: data:; object-src 'none'; base-uri 'self';",
    );
  }
  return new Response(assetResponse.body, {
    status: assetResponse.status,
    statusText: assetResponse.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const reqUrl = new URL(request.url);

    if (reqUrl.pathname === '/api/proxy') {
      if (request.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 });
      }

      const secFetchSite = request.headers.get('sec-fetch-site');
      if (secFetchSite && secFetchSite !== 'same-origin') {
        return Response.json(
          { ok: false, status: 403, bodyText: '拒绝跨站请求代理接口' },
          { status: 403 },
        );
      }

      const origin = request.headers.get('origin');
      if (!origin && env.ALLOW_NO_ORIGIN !== 'true') {
        return Response.json(
          { ok: false, status: 403, bodyText: '缺少 Origin 头，代理仅限同源浏览器前端调用' },
          { status: 403 },
        );
      }

      if (origin) {
        let originHostOk = false;
        try {
          const originUrl = new URL(origin);
          const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
          const normalizedOrigin = originUrl.origin.toLowerCase();
          originHostOk =
            normalizedOrigin === reqUrl.origin.toLowerCase() ||
            allowedOrigins.has(normalizedOrigin);
        } catch {
          originHostOk = false;
        }
        if (!originHostOk) {
          return Response.json(
            { ok: false, status: 403, bodyText: '非法来源 Origin，代理仅限同源前端调用' },
            { status: 403 },
          );
        }
      }

      const contentLengthHeader = Number(request.headers.get('content-length') || '0');
      if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_PROXY_BODY_BYTES) {
        return Response.json(
          { ok: false, status: 413, bodyText: '代理请求体超过 25MB 安全上限' },
          { status: 413 },
        );
      }

      try {
        const parsed = await parseBoundedProxyRequest(request);
        if ('errorResponse' in parsed) {
          return parsed.errorResponse;
        }
        const { payload } = parsed;

        const method = (payload.method || 'POST').toUpperCase();
        if (!ALLOWED_PROXY_METHODS.has(method)) {
          return Response.json(
            { ok: false, status: 405, bodyText: '代理仅允许转发 GET / POST 请求' },
            { status: 405 },
          );
        }

        const target = new URL(payload.url);

        if (
          target.protocol !== 'https:' ||
          (target.port !== '' && target.port !== '443') ||
          isBlockedHostname(target.hostname)
        ) {
          return Response.json(
            { ok: false, status: 400, bodyText: '只允许转发公网 HTTPS (443) 域名接口' },
            { status: 400 },
          );
        }

        if (!isAllowedUpstreamHost(target.hostname, env)) {
          return Response.json(
            {
              ok: false,
              status: 403,
              bodyText: `目标域名 ${target.hostname} 不在 Workers 安全白名单内；如需自建网关，请在环境变量 EXTRA_ALLOWED_HOSTS 中放行。`,
            },
            { status: 403 },
          );
        }

        const headers = new Headers();
        for (const [k, v] of Object.entries(payload.headers ?? {})) {
          if (!shouldStripForwardHeader(k) && v !== undefined) {
            headers.set(k, v);
          }
        }

        const effectiveTimeoutMs =
          typeof payload.timeoutMs === 'number' && Number.isFinite(payload.timeoutMs)
            ? Math.min(UPSTREAM_TIMEOUT_MS, Math.max(1_000, Math.round(payload.timeoutMs)))
            : UPSTREAM_TIMEOUT_MS;

        const init: RequestInit = {
          method,
          headers,
          redirect: 'manual',
          signal: AbortSignal.timeout(effectiveTimeoutMs),
        };

        if (method !== 'GET') {
          if (payload.multipart) {
            headers.delete('content-type');
            const fd = new FormData();
            const bin = decodeBase64(payload.multipart.fileBase64);
            fd.append(
              payload.multipart.fieldName,
              new Blob([bin.buffer as ArrayBuffer], { type: payload.multipart.mimeType }),
              payload.multipart.filename,
            );
            for (const [k, v] of Object.entries(payload.multipart.extraFields ?? {})) {
              fd.append(k, v);
            }
            init.body = fd;
          } else if (payload.bodyBase64) {
            const bin = decodeBase64(payload.bodyBase64);
            init.body = bin.buffer as ArrayBuffer;
          } else if (payload.bodyText !== undefined) {
            init.body = payload.bodyText;
          }
        }

        const upstream = await fetch(target.toString(), init);
        const respLen = Number(upstream.headers.get('content-length') || '0');
        if (Number.isFinite(respLen) && respLen > MAX_RESPONSE_BYTES) {
          try {
            await upstream.body?.cancel();
          } catch {
            // ignore cancel error
          }
          return Response.json(
            { ok: false, status: 502, bodyText: '上游响应体积超过 20MB 安全上限' },
            { status: 502 },
          );
        }

        const bodyBuf = await readStreamWithByteLimit(upstream.body, MAX_RESPONSE_BYTES);
        if (bodyBuf === null) {
          return Response.json(
            { ok: false, status: 502, bodyText: '上游响应体积超过 20MB 安全上限' },
            { status: 502 },
          );
        }

        const bodyText = new TextDecoder('utf-8', { fatal: false }).decode(bodyBuf);
        return Response.json({
          ok: upstream.ok,
          status: upstream.status,
          bodyText,
        });
      } catch (err) {
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          return Response.json(
            {
              ok: false,
              status: 504,
              bodyText: '上游接口请求超时',
            },
            { status: 504 },
          );
        }
        return Response.json(
          {
            ok: false,
            status: 502,
            bodyText: `Workers 无状态代理转发失败: ${err instanceof Error ? err.message : String(err)}`,
          },
          { status: 502 },
        );
      }
    }

    const assetResponse = await env.ASSETS.fetch(request);
    return attachAssetSecurityHeaders(assetResponse);
  },
};
