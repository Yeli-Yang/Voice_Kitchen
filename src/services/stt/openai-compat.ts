import { getLanguageOption } from '../../config/languages';
import { getSttProviderMeta } from '../../config/stt-providers';
import { formatHttpProviderError } from '../../utils/http-error';
import { safeParseJson } from '../../utils/json';
import { uint8ArrayToBase64 } from '../audio/wav-encoder';
import type { PlatformBridge } from '../platform/platform-bridge';
import type { SttTranscribeOptions, SttTranscribeResult } from './types';

/**
 * 从兼容 OpenAI / faster-whisper / WhisperX / ElevenLabs 的返回 JSON 中统一提取说话人 ID
 */
export function extractSpeakerIdFromJson(json: unknown): string | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const obj = json as Record<string, unknown>;
  const firstSeg = Array.isArray(obj.segments) && obj.segments[0] && typeof obj.segments[0] === 'object'
    ? (obj.segments[0] as Record<string, unknown>)
    : undefined;
  const firstWord = Array.isArray(obj.words) && obj.words[0] && typeof obj.words[0] === 'object'
    ? (obj.words[0] as Record<string, unknown>)
    : undefined;

  const candidates: unknown[] = [
    obj.speaker_id,
    obj.speaker,
    obj.speakerId,
    firstSeg?.speaker_id,
    firstSeg?.speaker,
    firstWord?.speaker_id,
    firstWord?.speaker,
  ];

  for (const val of candidates) {
    if (typeof val === 'string' || typeof val === 'number') {
      const cleaned = String(val).trim();
      if (cleaned && !/^unknown$/i.test(cleaned)) {
        return cleaned;
      }
    }
  }
  return undefined;
}

/**
 * 适配所有 OpenAI Multipart 风格、xAI、ElevenLabs Scribe 等 REST STT 接口：
 * Groq / OpenAI / Mistral Voxtral / DeepInfra / xAI / ElevenLabs / Custom API / faster-whisper HTTP
 */
export async function transcribeWithRestMultipart(
  options: SttTranscribeOptions,
  bridge: PlatformBridge,
): Promise<SttTranscribeResult> {
  const { providerId, config, language, wav16kMono } = options;
  const meta = getSttProviderMeta(providerId);
  const isAuto = language === 'auto';
  const lang = isAuto ? null : getLanguageOption(language);
  const url = config.endpoint.trim() || meta.defaultEndpoint || '';

  if (!url) {
    throw new Error(`${meta.name} 缺少 Endpoint`);
  }
  if (/^wss?:\/\//i.test(url)) {
    throw new Error(
      `${meta.name} 当前配置为 WebSocket 流式端点，暂不支持离线 HTTP 切片转写；请改用 HTTP(S) 端点或在 Fallback 链中添加 HTTP STT 服务商。`,
    );
  }

  const modelName = config.model.trim() || (meta.requiresModel ? '' : meta.defaultModel || 'whisper-1');
  if (!modelName) {
    throw new Error(`请先填写 ${meta.name} 的模型名称`);
  }

  if (providerId === 'elevenlabs') {
    const extraFields: Record<string, string> = {
      model_id: modelName,
    };
    if (!isAuto && lang) {
      extraFields.language_code = lang.whisperCode;
    }
    const resp = await bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        'xi-api-key': config.apiKey.trim(),
      },
      multipart: {
        fieldName: 'file',
        filename: 'chunk.wav',
        mimeType: 'audio/wav',
        fileBase64: uint8ArrayToBase64(wav16kMono),
        extraFields,
      },
    });
    if (!resp.ok) {
      throw new Error(formatHttpProviderError(meta.name, resp.status, resp.bodyText));
    }
    const json = safeParseJson<{ text?: string; words?: Array<{ speaker_id?: string }> }>(
      meta.name,
      resp.bodyText,
    );
    return {
      text: (json.text || '').trim(),
      speakerId: json.words?.[0]?.speaker_id,
    };
  }

  if (providerId === 'xai') {
    const extraFields: Record<string, string> = {
      model: modelName,
    };
    if (!isAuto && lang) {
      extraFields.language = lang.whisperCode;
    }
    const resp = await bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey.trim()}`,
      },
      multipart: {
        fieldName: 'file',
        filename: 'chunk.wav',
        mimeType: 'audio/wav',
        fileBase64: uint8ArrayToBase64(wav16kMono),
        extraFields,
      },
    });
    if (!resp.ok) {
      throw new Error(formatHttpProviderError(meta.name, resp.status, resp.bodyText));
    }
    const json = safeParseJson<{ text?: string }>(meta.name, resp.bodyText);
    return {
      text: (json.text || '').trim(),
      speakerId: extractSpeakerIdFromJson(json),
    };
  }

  const headers: Record<string, string> = {};
  if (config.apiKey.trim()) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }

  const extraFields: Record<string, string> = {
    model: modelName,
  };
  const promptParts: string[] = [];
  if (!isAuto && lang) {
    extraFields.language = lang.whisperCode;
    if (providerId !== 'mistral' && lang.whisperPromptHint.trim()) {
      promptParts.push(lang.whisperPromptHint.trim());
    }
  }
  if (providerId !== 'mistral' && options.glossaryHint?.trim()) {
    promptParts.push(options.glossaryHint.trim());
  }
  if (promptParts.length > 0) {
    extraFields.prompt = promptParts.join(' ');
  }

  const resp = await bridge.proxyHttp({
    url,
    method: 'POST',
    headers,
    multipart: {
      fieldName: 'file',
      filename: 'chunk.wav',
      mimeType: 'audio/wav',
      fileBase64: uint8ArrayToBase64(wav16kMono),
      extraFields,
    },
  });

  if (!resp.ok) {
    throw new Error(formatHttpProviderError(meta.name, resp.status, resp.bodyText));
  }

  const json = safeParseJson<{ text?: string }>(meta.name, resp.bodyText);
  return {
    text: (json.text || '').trim(),
    speakerId: extractSpeakerIdFromJson(json),
  };
}
