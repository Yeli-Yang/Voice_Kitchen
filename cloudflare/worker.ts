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
}

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'origin',
  'referer',
  'accept-encoding',
  'cookie',
  'set-cookie',
  'forwarded',
  'x-forwarded-for',
  'x-real-ip',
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
  '.xfyun.cn',
];

function isBlockedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '0.0.0.0' || h === '::' || h === '::1') return true;
  if (h.endsWith('.local') || h.endsWith('.internal')) return true;
  // IPv4 私网/环回/链路本地/CGNAT
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;
  // IPv6 ULA (fc00::/7), link-local (fe80::/10), IPv4-mapped (::ffff:)
  if (/^(fc|fd)[0-9a-f]{0,2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h) || /^::ffff:/i.test(h)) return true;
  // 纯 IP 字面量（IPv4 十进制 / IPv6 冒号）一律禁止直接出站
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return true;
  return false;
}

function isAllowedUpstreamHost(hostname: string, env: WorkerEnv): boolean {
  const h = hostname.toLowerCase();
  if (DEFAULT_ALLOWED_EXACT_HOSTS.has(h)) return true;
  if (DEFAULT_ALLOWED_HOST_SUFFIXES.some((suffix) => h.endsWith(suffix))) return true;
  const extras = (env.EXTRA_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return extras.some((entry) => (entry.startsWith('.') ? h.endsWith(entry) : h === entry));
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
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
          const allowedOrigins = (env.ALLOWED_ORIGINS ?? '')
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
          originHostOk =
            originUrl.origin.toLowerCase() === reqUrl.origin.toLowerCase() ||
            allowedOrigins.includes(originUrl.origin.toLowerCase());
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
        const rawBody = await request.text();
        if (rawBody.length > MAX_PROXY_BODY_BYTES) {
          return Response.json(
            { ok: false, status: 413, bodyText: '代理请求体超过 25MB 安全上限' },
            { status: 413 },
          );
        }
        const payload = JSON.parse(rawBody) as ProxyRequestBody;
        const target = new URL(payload.url);

        if (target.protocol !== 'https:' || isBlockedHostname(target.hostname)) {
          return Response.json(
            { ok: false, status: 400, bodyText: '只允许转发公网 HTTPS 域名接口' },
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
          if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase()) && v !== undefined) {
            headers.set(k, v);
          }
        }

        const init: RequestInit = {
          method: (payload.method || 'POST').toUpperCase(),
          headers,
          redirect: 'manual',
        };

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

        const upstream = await fetch(target.toString(), init);
        const respLen = Number(upstream.headers.get('content-length') || '0');
        if (Number.isFinite(respLen) && respLen > MAX_RESPONSE_BYTES) {
          return Response.json(
            { ok: false, status: 502, bodyText: '上游响应体积超过 20MB 安全上限' },
            { status: 502 },
          );
        }
        const bodyBuf = new Uint8Array(await upstream.arrayBuffer());
        if (bodyBuf.byteLength > MAX_RESPONSE_BYTES) {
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

    return env.ASSETS.fetch(request);
  },
};
