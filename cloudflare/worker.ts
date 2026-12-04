interface WorkerEnv {
  ASSETS: {
    fetch: (request: Request) => Promise<Response>;
  };
}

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
]);

function isBlockedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h === '[::1]') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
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

      try {
        const payload = (await request.json()) as ProxyRequestBody;
        const target = new URL(payload.url);

        if (target.protocol !== 'https:' || isBlockedHostname(target.hostname)) {
          return Response.json(
            { ok: false, status: 400, bodyText: '只允许转发公网 HTTPS 接口' },
            { status: 400 },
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
        const bodyText = await upstream.text();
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
