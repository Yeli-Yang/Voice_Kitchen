import { getLanguageOption } from '../../config/languages';
import { getSttProviderMeta } from '../../config/stt-providers';
import { formatHttpProviderError } from '../../utils/http-error';
import { safeParseJson } from '../../utils/json';
import { uint8ArrayToBase64 } from '../audio/wav-encoder';
import type { PlatformBridge } from '../platform/platform-bridge';
import { transcribeWithRestMultipart } from './openai-compat';
import type { SttTranscribeOptions, SttTranscribeResult } from './types';

/**
 * 适配国内主流云厂商 STT：
 * 1. Qwen-Audio / Qwen3-ASR（阿里云百炼 OpenAI 兼容多模态音频接口）
 * 2. 豆包语音（火山引擎大模型极速识别接口）
 * 3. 科大讯飞（WebSocket HMAC-SHA256 鉴权，自动在 Web/桌面走原生加密签名）
 * 4. 腾讯云 ASR（TC3-HMAC-SHA256 签名一句话识别）
 */
export async function transcribeWithChineseCloud(
  options: SttTranscribeOptions,
  bridge: PlatformBridge,
): Promise<SttTranscribeResult> {
  const { providerId, config, language, wav16kMono } = options;
  const meta = getSttProviderMeta(providerId);
  const lang = getLanguageOption(language);
  const audioBase64 = uint8ArrayToBase64(wav16kMono);

  if (providerId === 'qwen-audio' || providerId === 'qwen3-asr') {
    const url = config.endpoint.trim() || meta.defaultEndpoint!;
    if (/^wss?:\/\//i.test(url)) {
      throw new Error(
        `${meta.name} 当前配置为 WebSocket 流式端点，仅支持实时录音流式识别，暂不支持离线 HTTP 音频切片/重新转写；如需离线转写，请改用 HTTP(S) 端点或在 Fallback 链中配置支持 HTTP 切片的备用 STT。`,
      );
    }
    const model = config.model.trim();
    if (!model) {
      throw new Error(`请先填写 ${meta.name} 的模型名称`);
    }
    // 自建 Qwen-ASR 若使用 OpenAI Whisper 兼容的 /audio/transcriptions 端点，自动走 multipart 协议
    if (/\/audio\/transcriptions(?:$|\?)/i.test(url)) {
      return await transcribeWithRestMultipart(options, bridge);
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (config.apiKey.trim()) {
      headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    }
    const glossaryHint = options.glossaryHint?.trim() || '';
    const isDashScope = /dashscope[^/]*\.aliyuncs\.com/i.test(url);
    const messages: Array<Record<string, unknown>> = [];
    if (glossaryHint) {
      messages.push({
        role: 'system',
        content: glossaryHint,
      });
    }
    const userContent: Array<Record<string, unknown>> = [
      {
        type: 'input_audio',
        input_audio: {
          data: `data:audio/wav;base64,${audioBase64}`,
          format: 'wav',
        },
      },
    ];
    if (providerId === 'qwen-audio') {
      userContent.push({
        type: 'text',
        text: `请精确转录上述音频内容（语言提示：${lang.name}），仅返回转写原文，不要添加额外说明。`,
      });
    }
    messages.push({
      role: 'user',
      content: userContent,
    });

    const payload: Record<string, unknown> = {
      model,
      messages,
    };
    if (providerId === 'qwen3-asr' && isDashScope) {
      payload.asr_options = {
        enable_itn: true,
        ...(language !== 'auto' ? { language: lang.whisperCode } : {}),
      };
    }

    const resp = await bridge.proxyHttp({
      url,
      method: 'POST',
      headers,
      bodyText: JSON.stringify(payload),
    });

    if (!resp.ok) {
      throw new Error(formatHttpProviderError(meta.name, resp.status, resp.bodyText));
    }

    const json = safeParseJson<{
      choices?: Array<{ message?: { content?: string } }>;
    }>(meta.name, resp.bodyText);
    return { text: (json.choices?.[0]?.message?.content || '').trim() };
  }

  if (providerId === 'doubao') {
    const url = config.endpoint.trim() || meta.defaultEndpoint!;
    const resp = await bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-App-Key': config.appId.trim(),
        'X-Api-Access-Key': config.apiKey.trim(),
        'X-Api-Resource-Id': 'volc.bigasr.auc_turbo',
        'X-Api-Request-Id': crypto.randomUUID(),
      },
      bodyText: JSON.stringify({
        user: { uid: 'voice-kitchen' },
        audio: { data: audioBase64, format: 'wav', rate: 16000, bits: 16, channel: 1 },
        request: { model_name: 'bigmodel', enable_itn: true, enable_punc: true },
      }),
    });

    if (!resp.ok) {
      throw new Error(`豆包语音请求失败 (${resp.status})：${resp.bodyText.slice(0, 200)}`);
    }

    const json = safeParseJson<{ result?: { text?: string } }>(meta.name, resp.bodyText);
    return { text: (json.result?.text || '').trim() };
  }

  if (providerId === 'tencent') {
    const endpoint = config.endpoint.trim() || 'https://asr.tencentcloudapi.com';
    let host = 'asr.tencentcloudapi.com';
    let canonicalUri = '/';
    try {
      const parsedEndpoint = new URL(endpoint);
      host = parsedEndpoint.host || host;
      canonicalUri = parsedEndpoint.pathname || '/';
    } catch {
      // ignore invalid URL and keep default host
    }
    const payload = JSON.stringify({
      EngSerViceType: lang.tencentEngine,
      SourceType: 1,
      VoiceFormat: 'wav',
      Data: audioBase64,
      DataLen: wav16kMono.byteLength,
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const authorization = await buildTencentTc3Auth({
      secretId: config.appId.trim(),
      secretKey: config.apiSecret.trim(),
      host,
      canonicalUri,
      payload,
      timestamp,
    });

    const resp = await bridge.proxyHttp({
      url: endpoint,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Host: host,
        'X-TC-Action': 'SentenceRecognition',
        'X-TC-Version': '2019-06-14',
        'X-TC-Timestamp': String(timestamp),
        'X-TC-Region': config.region.trim() || 'ap-shanghai',
        Authorization: authorization,
      },
      bodyText: payload,
    });

    if (!resp.ok) {
      throw new Error(`腾讯云 STT 请求失败 (${resp.status})：${resp.bodyText.slice(0, 200)}`);
    }
    const json = safeParseJson<{
      Response?: { Result?: string; Error?: { Message?: string } };
    }>(meta.name, resp.bodyText);
    if (json.Response?.Error) {
      throw new Error(`腾讯云 STT 错误：${json.Response.Error.Message}`);
    }
    return { text: (json.Response?.Result || '').trim() };
  }

  if (providerId === 'iflytek') {
    return await transcribeWithIflytekWs({
      config,
      languageCode: language,
      iflytekLanguage: lang.iflytekLanguage,
      iflytekAccent: lang.iflytekAccent,
      wav16kMono,
    });
  }

  throw new Error(`暂不支持的云端 STT：${providerId}`);
}

export interface IflytekWpgsResult {
  sn?: number;
  pgs?: 'apd' | 'rpl' | string;
  rg?: [number, number];
  ws?: Array<{ cw?: Array<{ w?: string }> }>;
}

/**
 * 科大讯飞动态修正 (wpgs) 句段合并器：按 sn 槽位写入与 rg 范围替换，避免重识别文本重复拼接。
 */
export function applyIflytekWpgs(slots: Map<number, string>, result: IflytekWpgsResult): string {
  const words = result.ws?.flatMap((item) => item.cw?.map((c) => c.w ?? '') ?? []) ?? [];
  const text = words.join('');

  if (result.pgs === 'rpl' && Array.isArray(result.rg) && result.rg.length === 2) {
    const [start, end] = result.rg;
    for (let k = start; k <= end; k++) {
      slots.delete(k);
    }
  }

  const sn = typeof result.sn === 'number' ? result.sn : slots.size + 1;
  slots.set(sn, text);

  return Array.from(slots.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, val]) => val)
    .join('');
}

function resolveIflytekWsEndpoint(rawEndpoint: string): {
  protocol: 'ws:' | 'wss:';
  host: string;
  path: string;
} {
  const defaultResult = {
    protocol: 'wss:' as const,
    host: 'iat-api.xfyun.cn',
    path: '/v2/iat',
  };
  const trimmed = rawEndpoint.trim();
  if (!trimmed) return defaultResult;

  const candidate = /^(?:wss?|https?):\/\//i.test(trimmed) ? trimmed : `wss://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const protocol: 'ws:' | 'wss:' =
      parsed.protocol === 'ws:' || parsed.protocol === 'http:' ? 'ws:' : 'wss:';
    const host = parsed.host || defaultResult.host;
    const rawPath = parsed.pathname.replace(/\/+$/, '');
    const path = rawPath && rawPath !== '' ? rawPath : defaultResult.path;
    return { protocol, host, path };
  } catch {
    return defaultResult;
  }
}

async function transcribeWithIflytekWs(params: {
  config: SttTranscribeOptions['config'];
  languageCode: string;
  iflytekLanguage?: string;
  iflytekAccent?: string;
  wav16kMono: Uint8Array;
}): Promise<SttTranscribeResult> {
  const { config, languageCode, wav16kMono } = params;
  const resolvedLang = getLanguageOption(languageCode);
  const xfyunLang = params.iflytekLanguage || resolvedLang.iflytekLanguage;
  const xfyunAccent = params.iflytekAccent || resolvedLang.iflytekAccent;
  const { protocol, host, path } = resolveIflytekWsEndpoint(config.endpoint || '');
  const date = new Date().toUTCString();
  const signatureOrigin = `host: ${host}\ndate: ${date}\nGET ${path} HTTP/1.1`;
  const signature = await hmacSha256Base64(config.apiSecret.trim(), signatureOrigin);
  const authOrigin = `api_key="${config.apiKey.trim()}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`;
  const authorization = btoa(authOrigin);
  const wsUrl = `${protocol}//${host}${path}?authorization=${encodeURIComponent(authorization)}&date=${encodeURIComponent(date)}&host=${encodeURIComponent(host)}`;

  // 跳过 44 字节 WAV 头并严格按科大讯飞规范 1280B/帧分包发送
  const pcm = wav16kMono.subarray(44);
  const FRAME_SIZE = 1280;
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < pcm.length; offset += FRAME_SIZE) {
    frames.push(pcm.subarray(offset, Math.min(offset + FRAME_SIZE, pcm.length)));
  }

  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const wpgsSlots = new Map<number, string>();
    let latestText = '';
    let settled = false;
    let frameTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (frameTimer) {
        clearInterval(frameTimer);
        frameTimer = null;
      }
      clearTimeout(timer);
    };

    const timer = setTimeout(() => {
      cleanup();
      ws.close();
      if (!settled) {
        settled = true;
        reject(new Error('科大讯飞 WebSocket 识别超时'));
      }
    }, 15000);

    ws.onopen = () => {
      let index = 0;
      const sendNext = () => {
        if (ws.readyState !== WebSocket.OPEN) {
          if (frameTimer) {
            clearInterval(frameTimer);
            frameTimer = null;
          }
          return;
        }
        if (frames.length === 0) {
          ws.send(
            JSON.stringify({
              common: { app_id: config.appId.trim() },
              business: {
                language: xfyunLang,
                domain: 'iat',
                accent: xfyunAccent,
                dwa: 'wpgs',
              },
              data: {
                status: 2,
                format: 'audio/L16;rate=16000',
                encoding: 'raw',
                audio: '',
              },
            }),
          );
          if (frameTimer) {
            clearInterval(frameTimer);
            frameTimer = null;
          }
          return;
        }

        if (index === 0) {
          const isSingle = frames.length === 1;
          ws.send(
            JSON.stringify({
              common: { app_id: config.appId.trim() },
              business: {
                language: xfyunLang,
                domain: 'iat',
                accent: xfyunAccent,
                dwa: 'wpgs',
              },
              data: {
                status: 0,
                format: 'audio/L16;rate=16000',
                encoding: 'raw',
                audio: uint8ArrayToBase64(frames[0]),
              },
            }),
          );
          index = 1;
          if (isSingle) {
            ws.send(
              JSON.stringify({
                data: {
                  status: 2,
                  format: 'audio/L16;rate=16000',
                  encoding: 'raw',
                  audio: '',
                },
              }),
            );
            if (frameTimer) {
              clearInterval(frameTimer);
              frameTimer = null;
            }
          }
          return;
        }

        if (index < frames.length) {
          const isLastData = index === frames.length - 1;
          ws.send(
            JSON.stringify({
              data: {
                status: isLastData ? 2 : 1,
                format: 'audio/L16;rate=16000',
                encoding: 'raw',
                audio: uint8ArrayToBase64(frames[index]),
              },
            }),
          );
          index += 1;
          if (isLastData && frameTimer) {
            clearInterval(frameTimer);
            frameTimer = null;
          }
        }
      };

      sendNext();
      if (frames.length > 1) {
        frameTimer = setInterval(sendNext, 10);
      }
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          code: number;
          message?: string;
          data?: {
            status: number;
            result?: IflytekWpgsResult;
          };
        };
        if (msg.code !== 0) {
          cleanup();
          ws.close();
          if (!settled) {
            settled = true;
            reject(new Error(`科大讯飞错误 (${msg.code})：${msg.message}`));
          }
          return;
        }
        if (msg.data?.result) {
          latestText = applyIflytekWpgs(wpgsSlots, msg.data.result);
        }
        if (msg.data?.status === 2) {
          cleanup();
          ws.close();
          if (!settled) {
            settled = true;
            resolve({ text: latestText.trim() });
          }
        }
      } catch (err) {
        cleanup();
        ws.close();
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    };

    ws.onerror = () => {
      cleanup();
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (!settled) {
        settled = true;
        reject(new Error('科大讯飞 WebSocket 连接失败'));
      }
    };

    ws.onclose = (ev) => {
      cleanup();
      if (!settled) {
        settled = true;
        reject(new Error(`科大讯飞 WebSocket 连接已关闭 (${ev.code || 1006})`));
      }
    };
  });
}

async function hmacSha256Raw(key: Uint8Array | string, message: string): Promise<Uint8Array> {
  const keyBytes = typeof key === 'string' ? new TextEncoder().encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(keyBytes).buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

async function hmacSha256Base64(secret: string, message: string): Promise<string> {
  const raw = await hmacSha256Raw(secret, message);
  return uint8ArrayToBase64(raw);
}

async function sha256Hex(message: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function buildTencentTc3Auth(params: {
  secretId: string;
  secretKey: string;
  host: string;
  canonicalUri?: string;
  payload: string;
  timestamp: number;
}): Promise<string> {
  const date = new Date(params.timestamp * 1000).toISOString().slice(0, 10);
  const service = 'asr';
  const hashedPayload = await sha256Hex(params.payload);
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${params.host}\n`;
  const signedHeaders = 'content-type;host';
  const canonicalUri = params.canonicalUri || '/';
  const canonicalRequest = `POST\n${canonicalUri}\n\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`;
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${params.timestamp}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;

  const kDate = await hmacSha256Raw(`TC3${params.secretKey}`, date);
  const kService = await hmacSha256Raw(kDate, service);
  const kSigning = await hmacSha256Raw(kService, 'tc3_request');
  const signature = toHex(await hmacSha256Raw(kSigning, stringToSign));

  return `TC3-HMAC-SHA256 Credential=${params.secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}
