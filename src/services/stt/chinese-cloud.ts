import { getLanguageOption } from '../../config/languages';
import { getSttProviderMeta } from '../../config/stt-providers';
import { uint8ArrayToBase64 } from '../audio/wav-encoder';
import type { PlatformBridge } from '../platform/platform-bridge';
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
    const model = config.model.trim() || meta.defaultModel!;
    const resp = await bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey.trim()}`,
        'Content-Type': 'application/json',
      },
      bodyText: JSON.stringify({
        model,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'input_audio',
                input_audio: {
                  data: `data:audio/wav;base64,${audioBase64}`,
                  format: 'wav',
                },
              },
              {
                type: 'text',
                text: `请精确转录上述音频内容（语言提示：${lang.name}），仅返回转写原文，不要添加额外说明。`,
              },
            ],
          },
        ],
      }),
    });

    if (!resp.ok) {
      throw new Error(`${meta.name} 请求失败 (${resp.status}): ${resp.bodyText.slice(0, 200)}`);
    }

    const json = JSON.parse(resp.bodyText) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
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
      throw new Error(`豆包语音请求失败 (${resp.status}): ${resp.bodyText.slice(0, 200)}`);
    }

    const json = JSON.parse(resp.bodyText) as { result?: { text?: string } };
    return { text: (json.result?.text || '').trim() };
  }

  if (providerId === 'tencent') {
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
      payload,
      timestamp,
    });

    const resp = await bridge.proxyHttp({
      url: config.endpoint.trim() || 'https://asr.tencentcloudapi.com',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Host: 'asr.tencentcloudapi.com',
        'X-TC-Action': 'SentenceRecognition',
        'X-TC-Version': '2019-06-14',
        'X-TC-Timestamp': String(timestamp),
        'X-TC-Region': config.region.trim() || 'ap-shanghai',
        Authorization: authorization,
      },
      bodyText: payload,
    });

    if (!resp.ok) {
      throw new Error(`腾讯云 ASR 请求失败 (${resp.status}): ${resp.bodyText.slice(0, 200)}`);
    }
    const json = JSON.parse(resp.bodyText) as {
      Response?: { Result?: string; Error?: { Message?: string } };
    };
    if (json.Response?.Error) {
      throw new Error(`腾讯云 ASR 错误: ${json.Response.Error.Message}`);
    }
    return { text: (json.Response?.Result || '').trim() };
  }

  if (providerId === 'iflytek') {
    return await transcribeWithIflytekWs({ config, langCode: lang.iflytekAccent, wav16kMono });
  }

  throw new Error(`未支持的中文云端 STT: ${providerId}`);
}

async function transcribeWithIflytekWs(params: {
  config: SttTranscribeOptions['config'];
  langCode: string;
  wav16kMono: Uint8Array;
}): Promise<SttTranscribeResult> {
  const { config, langCode, wav16kMono } = params;
  const host = 'iat-api.xfyun.cn';
  const date = new Date().toUTCString();
  const signatureOrigin = `host: ${host}\ndate: ${date}\nGET /v2/iat HTTP/1.1`;
  const signature = await hmacSha256Base64(config.apiSecret.trim(), signatureOrigin);
  const authOrigin = `api_key="${config.apiKey.trim()}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`;
  const authorization = btoa(authOrigin);
  const wsUrl = `wss://${host}/v2/iat?authorization=${encodeURIComponent(authorization)}&date=${encodeURIComponent(date)}&host=${host}`;

  // 跳过 44 字节 WAV 头发送 PCM
  const pcm = wav16kMono.subarray(44);
  const audioBase64 = uint8ArrayToBase64(pcm);

  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let collected = '';
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('科大讯飞 WebSocket 识别超时'));
    }, 15000);

    ws.onopen = () => {
      const frame = {
        common: { app_id: config.appId.trim() },
        business: {
          language: langCode === 'mandarin' ? 'zh_cn' : 'en_us',
          domain: 'iat',
          accent: langCode,
          dwa: 'wpgs',
        },
        data: {
          status: 2,
          format: 'audio/L16;rate=16000',
          encoding: 'raw',
          audio: audioBase64,
        },
      };
      ws.send(JSON.stringify(frame));
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          code: number;
          message?: string;
          data?: {
            status: number;
            result?: { ws?: Array<{ cw?: Array<{ w?: string }> }> };
          };
        };
        if (msg.code !== 0) {
          clearTimeout(timer);
          ws.close();
          reject(new Error(`科大讯飞错误 (${msg.code}): ${msg.message}`));
          return;
        }
        const words = msg.data?.result?.ws?.flatMap((item) => item.cw?.map((c) => c.w ?? '') ?? []) ?? [];
        collected += words.join('');
        if (msg.data?.status === 2) {
          clearTimeout(timer);
          ws.close();
          resolve({ text: collected.trim() });
        }
      } catch (err) {
        clearTimeout(timer);
        ws.close();
        reject(err);
      }
    };

    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('科大讯飞 WebSocket 连接失败'));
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
  payload: string;
  timestamp: number;
}): Promise<string> {
  const date = new Date(params.timestamp * 1000).toISOString().slice(0, 10);
  const service = 'asr';
  const hashedPayload = await sha256Hex(params.payload);
  const canonicalHeaders = 'content-type:application/json; charset=utf-8\nhost:asr.tencentcloudapi.com\n';
  const signedHeaders = 'content-type;host';
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`;
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${params.timestamp}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;

  const kDate = await hmacSha256Raw(`TC3${params.secretKey}`, date);
  const kService = await hmacSha256Raw(kDate, service);
  const kSigning = await hmacSha256Raw(kService, 'tc3_request');
  const signature = toHex(await hmacSha256Raw(kSigning, stringToSign));

  return `TC3-HMAC-SHA256 Credential=${params.secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}
