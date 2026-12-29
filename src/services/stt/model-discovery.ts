import { getSttProviderMeta } from '../../config/stt-providers';
import type {
  SttDiscoveredModel,
  SttProviderConfig,
  SttProviderId,
} from '../../types/domain';
import {
  deriveTailReplacedUrl,
  formatHttpProviderError,
} from '../../utils/http-error';
import type { PlatformBridge } from '../platform/platform-bridge';

export type SttDiscoveryEndpointKind = 'openai' | 'elevenlabs';

export interface DerivedSttModelEndpoint {
  url: string;
  headers: Record<string, string>;
  kind: SttDiscoveryEndpointKind;
}

const SPEECH_MODEL_RE =
  /(whisper|transcribe|stt|asr|voxtral|scribe|audio|speech|paraformer|sensevoice|funasr)/i;

export function deriveSttModelsEndpoint(
  providerId: SttProviderId,
  config: SttProviderConfig,
): DerivedSttModelEndpoint | null {
  const meta = getSttProviderMeta(providerId);
  if (!meta.supportsModelDiscovery || providerId === 'local-whisper') {
    return null;
  }

  const rawEndpoint = (config.endpoint || meta.defaultEndpoint || '').trim();
  const apiKey = config.apiKey.trim();

  if (providerId === 'elevenlabs') {
    let url = 'https://api.elevenlabs.io/v1/models';
    if (rawEndpoint) {
      url = deriveTailReplacedUrl(
        rawEndpoint,
        /\/speech-to-text(?:\/.*)?$/i,
        '/models',
        '/models',
      );
    }
    const headers: Record<string, string> = {};
    if (apiKey) headers['xi-api-key'] = apiKey;
    return { url, headers, kind: 'elevenlabs' };
  }

  if (!rawEndpoint || /^wss?:\/\//i.test(rawEndpoint)) {
    return null;
  }

  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const url = deriveTailReplacedUrl(
    rawEndpoint,
    /\/(?:audio\/transcriptions|audio\/translations|stt|chat\/completions|responses)$/i,
    '/models',
    '/models',
  );
  return { url, headers, kind: 'openai' };
}

export function parseSttDiscoveredModels(
  providerId: SttProviderId,
  rawText: string,
  kind: SttDiscoveryEndpointKind,
): SttDiscoveredModel[] {
  const parsed = JSON.parse(rawText) as unknown;
  const meta = getSttProviderMeta(providerId);
  const out = new Map<string, SttDiscoveredModel>();

  if (kind === 'elevenlabs') {
    const arr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).models)
        ? ((parsed as Record<string, unknown>).models as unknown[])
        : [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = String(obj.model_id || obj.id || obj.name || '').trim();
      if (!id) continue;
      const canStt =
        obj.can_do_speech_to_text === true || SPEECH_MODEL_RE.test(id);
      const label =
        typeof obj.name === 'string' && obj.name.trim() && obj.name.trim() !== id
          ? obj.name.trim()
          : undefined;
      out.set(id, { id, label, isSpeechModel: canStt, source: 'endpoint' });
    }
    const items = Array.from(out.values());
    const hasSpeech = items.some((m) => m.isSpeechModel);
    if (!hasSpeech) {
      // ElevenLabs /v1/models 往往仅返回 TTS 语音合成模型，未包含 Scribe STT 时自动补齐官方 STT 模型
      items.unshift(
        { id: 'scribe_v2', isSpeechModel: true, source: 'endpoint' },
        { id: 'scribe_v1', isSpeechModel: true, source: 'endpoint' },
      );
    }
    return items.sort((a, b) => {
      if (a.id === meta.defaultModel) return -1;
      if (b.id === meta.defaultModel) return 1;
      if (Boolean(a.isSpeechModel) !== Boolean(b.isSpeechModel)) {
        return a.isSpeechModel ? -1 : 1;
      }
      return a.id.localeCompare(b.id);
    });
  }

  const objRoot = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  const list = Array.isArray(objRoot.data)
    ? objRoot.data
    : Array.isArray(objRoot.models)
      ? objRoot.models
      : [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = String(obj.id || obj.name || '').trim();
    if (!id) continue;
    const label =
      typeof obj.display_name === 'string' && obj.display_name.trim()
        ? obj.display_name.trim()
        : typeof obj.name === 'string' && obj.name.trim() && obj.name.trim() !== id
          ? obj.name.trim()
          : undefined;
    out.set(id, {
      id,
      label,
      isSpeechModel: SPEECH_MODEL_RE.test(id),
      source: 'endpoint',
    });
  }

  return Array.from(out.values()).sort((a, b) => {
    if (a.id === meta.defaultModel) return -1;
    if (b.id === meta.defaultModel) return 1;
    if (Boolean(a.isSpeechModel) !== Boolean(b.isSpeechModel)) {
      return a.isSpeechModel ? -1 : 1;
    }
    return a.id.localeCompare(b.id);
  });
}

export async function fetchSttProviderModels(
  providerId: SttProviderId,
  config: SttProviderConfig,
  bridge: PlatformBridge,
): Promise<SttDiscoveredModel[]> {
  const meta = getSttProviderMeta(providerId);

  if (providerId === 'local-whisper') {
    if (!bridge.isDesktop || !bridge.listLocalWhisperModels) {
      throw new Error('仅桌面端支持扫描本地 Whisper (.bin) 模型文件');
    }
    const ids = await bridge.listLocalWhisperModels();
    return ids.map((id) => ({
      id,
      isSpeechModel: true,
      source: 'local',
    }));
  }

  if (providerId === 'faster-whisper' && !config.endpoint.trim()) {
    throw new Error('请先填写本地 HTTP Endpoint（例如 http://127.0.0.1:8000/v1/audio/transcriptions）后再拉取模型');
  }

  const endpoint = deriveSttModelsEndpoint(providerId, config);
  if (!endpoint) {
    throw new Error(`${meta.name} 不支持从 Endpoint 拉取模型列表`);
  }

  if (meta.requiresKey && !config.apiKey.trim()) {
    throw new Error(`请先填写 ${meta.name} 的 API Key 再拉取模型列表`);
  }

  const resp = await bridge.proxyHttp({
    url: endpoint.url,
    method: 'GET',
    headers: endpoint.headers,
  });

  if (!resp.ok) {
    throw new Error(formatHttpProviderError(meta.name, resp.status, resp.bodyText));
  }

  const models = parseSttDiscoveredModels(providerId, resp.bodyText, endpoint.kind);
  if (models.length === 0) {
    throw new Error('Endpoint 未返回模型列表，请手动输入模型名称');
  }
  return models;
}
