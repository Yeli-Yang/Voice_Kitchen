import { getAiProviderMeta, resolveAiAudioMultimodal } from '../../config/ai-providers';
import type { AiDiscoveredModel, AiProviderConfig, AiProviderId } from '../../types/domain';
import { encodeMono16kWav } from '../audio/wav-encoder';
import { deriveTailReplacedUrl, formatHttpProviderError } from '../../utils/http-error';
import type { PlatformBridge } from '../platform/platform-bridge';
import { runAiAudioCompletion } from './ai-client';

export type DiscoveryEndpointKind = 'openai' | 'gemini' | 'claude' | 'xai-lang' | 'ollama-tags';

export interface DerivedModelEndpoint {
  url: string;
  headers: Record<string, string>;
  kind: DiscoveryEndpointKind;
}

const NON_CHAT_MODEL_RE = /(embedding|whisper|tts-|dall-e|moderation|rerank|babbage|davinci|sora|flux|stable-diffusion|midjourney)/i;
const KEEP_AUDIO_CHAT_RE = /(audio|omni|voxtral)/i;

function resolveFormat(providerId: AiProviderId, config: AiProviderConfig) {
  const meta = getAiProviderMeta(providerId);
  return providerId === 'custom-openai' || providerId === 'custom-claude'
    ? config.customFormat
    : meta.format;
}

function replaceTailPath(rawUrl: string, fromPattern: RegExp, targetSuffix: string, fallbackSuffix: string): string {
  return deriveTailReplacedUrl(rawUrl, fromPattern, targetSuffix, fallbackSuffix);
}

export function deriveModelsEndpoints(
  providerId: AiProviderId,
  config: AiProviderConfig,
): DerivedModelEndpoint[] {
  const meta = getAiProviderMeta(providerId);
  const format = resolveFormat(providerId, config);
  const rawEndpoint = (config.endpoint || meta.defaultEndpoint || '').trim();
  const apiKey = config.apiKey.trim();

  if (format === 'mcp' || !rawEndpoint) return [];

  if (providerId === 'ollama') {
    try {
      const u = new URL(rawEndpoint);
      return [{ url: `${u.origin}/api/tags`, headers: {}, kind: 'ollama-tags' }];
    } catch {
      return [];
    }
  }

  if (format === 'gemini') {
    const base = rawEndpoint.replace(/\/+$/, '').replace(/\/models(?:\/[^/]+)?$/i, '');
    return [
      {
        url: `${base}/models`,
        headers: apiKey ? { 'x-goog-api-key': apiKey } : {},
        kind: 'gemini',
      },
    ];
  }

  if (format === 'claude') {
    const url = replaceTailPath(rawEndpoint, /\/messages$/i, '/models', '/models');
    const headers: Record<string, string> = {
      'anthropic-version': '2023-06-01',
    };
    if (apiKey) headers['x-api-key'] = apiKey;
    return [{ url, headers, kind: 'claude' }];
  }

  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  if (providerId === 'xai') {
    const langUrl = replaceTailPath(rawEndpoint, /\/chat\/completions$/i, '/language-models', '/language-models');
    const stdUrl = replaceTailPath(rawEndpoint, /\/chat\/completions$/i, '/models', '/models');
    return [
      { url: langUrl, headers, kind: 'xai-lang' },
      { url: stdUrl, headers, kind: 'openai' },
    ];
  }

  const openaiUrl = replaceTailPath(
    rawEndpoint,
    /\/(?:chat\/completions|responses)$/i,
    '/models',
    '/models',
  );
  const candidates: DerivedModelEndpoint[] = [{ url: openaiUrl, headers, kind: 'openai' }];
  // 自建网关若只填了根域名（如 http://192.168.1.10:8000），补充 /v1/models 作为备选探测路径
  if (!/\/v\d+\/models$/i.test(openaiUrl)) {
    try {
      const u = new URL(rawEndpoint);
      const basePath = u.pathname.replace(/\/+$/, '');
      if (!basePath || basePath === '/') {
        candidates.push({ url: `${u.origin}/v1/models`, headers, kind: 'openai' });
      }
    } catch {
      // ignore
    }
  }
  return candidates;
}

function extractModalityArray(raw: Record<string, unknown>): string[] | null {
  const arch = raw.architecture as Record<string, unknown> | undefined;
  const candidates = [arch?.input_modalities, raw.input_modalities, raw.modalities];
  for (const cand of candidates) {
    if (Array.isArray(cand)) {
      return cand.map((item) => String(item).toLowerCase());
    }
  }
  return null;
}

function inspectExplicitAudioSupport(
  raw: Record<string, unknown>,
): { supportsAudio: boolean | null; source?: 'endpoint' } {
  const modalities = extractModalityArray(raw);
  if (modalities) {
    return {
      supportsAudio: modalities.some((m) => m === 'audio' || m.includes('audio')),
      source: 'endpoint',
    };
  }

  const caps = raw.capabilities;
  if (Array.isArray(caps)) {
    return {
      supportsAudio: caps.some((c) => /audio/i.test(String(c))),
      source: 'endpoint',
    };
  }

  if (caps && typeof caps === 'object') {
    const capObj = caps as Record<string, unknown>;
    if (typeof capObj.audio === 'boolean') {
      return { supportsAudio: capObj.audio, source: 'endpoint' };
    }
    if (typeof capObj.audio_input === 'boolean') {
      return { supportsAudio: capObj.audio_input, source: 'endpoint' };
    }
  }

  return { supportsAudio: null };
}

export function parseDiscoveredModels(
  providerId: AiProviderId,
  rawText: string,
  kind: DiscoveryEndpointKind,
): AiDiscoveredModel[] {
  const parsed = JSON.parse(rawText) as Record<string, unknown>;
  const meta = getAiProviderMeta(providerId);
  const out = new Map<string, AiDiscoveredModel>();

  if (kind === 'gemini') {
    const models = Array.isArray(parsed.models) ? parsed.models : [];
    for (const item of models) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const methods = Array.isArray(obj.supportedGenerationMethods)
        ? obj.supportedGenerationMethods.map(String)
        : null;
      if (methods && !methods.includes('generateContent')) continue;

      const rawName = String(obj.baseModelId || obj.name || '').trim();
      const id = rawName.replace(/^models\//, '').trim();
      if (!id) continue;

      const explicit = inspectExplicitAudioSupport(obj);
      const label = typeof obj.displayName === 'string' && obj.displayName.trim() ? obj.displayName.trim() : undefined;
      out.set(id, {
        id,
        label,
        supportsAudio: explicit.supportsAudio,
        source: explicit.source,
      });
    }
  } else if (kind === 'ollama-tags') {
    const models = Array.isArray(parsed.models) ? parsed.models : [];
    for (const item of models) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = String(obj.name || obj.model || '').trim();
      if (!id) continue;
      const explicit = inspectExplicitAudioSupport(obj);
      out.set(id, {
        id,
        supportsAudio: explicit.supportsAudio,
        source: explicit.source,
      });
    }
  } else {
    const list = Array.isArray(parsed.models)
      ? parsed.models
      : Array.isArray(parsed.data)
        ? parsed.data
        : [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = String(obj.id || obj.name || '').trim();
      if (!id) continue;

      const capObj =
        obj.capabilities && typeof obj.capabilities === 'object' && !Array.isArray(obj.capabilities)
          ? (obj.capabilities as Record<string, unknown>)
          : null;
      if (capObj && capObj.completion_chat === false) {
        continue;
      }
      if (NON_CHAT_MODEL_RE.test(id) && !KEEP_AUDIO_CHAT_RE.test(id)) {
        continue;
      }

      const explicit = inspectExplicitAudioSupport(obj);
      const label =
        typeof obj.display_name === 'string' && obj.display_name.trim()
          ? obj.display_name.trim()
          : typeof obj.name === 'string' && obj.name.trim() && obj.name.trim() !== id
            ? obj.name.trim()
            : undefined;

      out.set(id, {
        id,
        label,
        supportsAudio: explicit.supportsAudio,
        source: explicit.source,
      });
    }
  }

  return Array.from(out.values()).sort((a, b) => {
    if (a.id === meta.defaultModel) return -1;
    if (b.id === meta.defaultModel) return 1;
    const aAudio =
      a.supportsAudio === true ||
      (a.supportsAudio == null && resolveAiAudioMultimodal(providerId, { model: a.id }));
    const bAudio =
      b.supportsAudio === true ||
      (b.supportsAudio == null && resolveAiAudioMultimodal(providerId, { model: b.id }));
    if (aAudio !== bAudio) return aAudio ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

function isLocalOrLanEndpoint(rawEndpoint: string): boolean {
  try {
    const host = new URL(rawEndpoint.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.local') ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    );
  } catch {
    return false;
  }
}

export async function fetchProviderModels(
  providerId: AiProviderId,
  config: AiProviderConfig,
  bridge: PlatformBridge,
): Promise<AiDiscoveredModel[]> {
  const meta = getAiProviderMeta(providerId);
  const isCustomLocalKeyless =
    (providerId === 'custom-openai' || providerId === 'custom-claude') &&
    isLocalOrLanEndpoint(config.endpoint);
  if (meta.requiresKey && !isCustomLocalKeyless && !config.apiKey.trim()) {
    throw new Error(`请先填写 ${meta.name} 的 API Key 再拉取模型列表`);
  }
  const endpoints = deriveModelsEndpoints(providerId, config);
  if (endpoints.length === 0) {
    throw new Error(`当前服务商 (${meta.name}) 暂不支持自动拉取模型列表`);
  }

  let lastErr: Error | null = null;
  for (const ep of endpoints) {
    const resp = await bridge.proxyHttp({
      url: ep.url,
      method: 'GET',
      headers: ep.headers,
    });
    if (!resp.ok) {
      lastErr = new Error(formatHttpProviderError(meta.name, resp.status, resp.bodyText));
      continue;
    }
    try {
      const models = parseDiscoveredModels(providerId, resp.bodyText, ep.kind);
      if (models.length === 0) {
        lastErr = new Error('Endpoint 返回成功但未解析到可用对话模型');
        continue;
      }
      return models;
    } catch (err) {
      lastErr = new Error(
        `解析模型列表响应失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  throw lastErr ?? new Error('拉取模型列表失败');
}

export async function inspectOllamaModelAudioSupport(
  config: AiProviderConfig,
  modelId: string,
  bridge: PlatformBridge,
): Promise<boolean | null> {
  const rawEndpoint = (config.endpoint || getAiProviderMeta('ollama').defaultEndpoint || '').trim();
  const targetModel = modelId.trim();
  if (!rawEndpoint || !targetModel) return null;

  let origin = '';
  try {
    origin = new URL(rawEndpoint).origin;
  } catch {
    return null;
  }

  try {
    const resp = await bridge.proxyHttp({
      url: `${origin}/api/show`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      bodyText: JSON.stringify({ model: targetModel }),
    });
    if (!resp.ok) return null;
    const json = JSON.parse(resp.bodyText) as { capabilities?: unknown };
    if (!Array.isArray(json.capabilities)) return null;
    return json.capabilities.some((c) => /audio/i.test(String(c)));
  } catch {
    return null;
  }
}

const UNSUPPORTED_AUDIO_ERR_RE =
  /(400|415|422|input_audio|audio|modality|modalities|inlineData|unsupported media|does not support|not supported|invalid.*type|cannot read)/i;
const AUTH_OR_RATE_ERR_RE = /(401|403|429|鉴权失败|速率限制|HTTP 请求发送失败|Proxy|CORS)/i;

export async function probeModelAudioMultimodal(
  providerId: AiProviderId,
  config: AiProviderConfig,
  bridge: PlatformBridge,
): Promise<{ supported: boolean; detail: string }> {
  const meta = getAiProviderMeta(providerId);
  const format = resolveFormat(providerId, config);
  if (format === 'claude' || format === 'mcp') {
    return {
      supported: false,
      detail: `${meta.name} 当前协议不支持音频多模态直传（将使用 STT 转写稿生成总结）`,
    };
  }
  const isCustomLocalKeyless =
    (providerId === 'custom-openai' || providerId === 'custom-claude') &&
    isLocalOrLanEndpoint(config.endpoint);
  if (meta.requiresKey && !isCustomLocalKeyless && !config.apiKey.trim()) {
    throw new Error(`请先填写 ${meta.name} 的 API Key 再检测音频多模态能力`);
  }
  const targetModel = config.model.trim();
  if (!targetModel) {
    throw new Error('请先填写模型名称后再检测音频能力');
  }

  // 生成 0.25s 16kHz 极小静音测试 WAV
  const samples = new Float32Array(4000);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.005;
  }
  const wav16k = encodeMono16kWav(samples, 16000);

  try {
    await runAiAudioCompletion(
      { providerId, config, bridge },
      'You are an audio capability probe.',
      'Reply with OK only.',
      wav16k,
    );
    return {
      supported: true,
      detail: `实测通过：模型「${targetModel}」支持音频多模态直传`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (AUTH_OR_RATE_ERR_RE.test(msg)) {
      throw err instanceof Error ? err : new Error(msg);
    }
    if (UNSUPPORTED_AUDIO_ERR_RE.test(msg)) {
      return {
        supported: false,
        detail: `实测不支持：模型「${targetModel}」仅支持文本输入（请搭配 STT 使用）`,
      };
    }
    throw err instanceof Error ? err : new Error(msg);
  }
}
