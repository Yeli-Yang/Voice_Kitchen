import {
  getAiProviderMeta,
  resolveAiAudioMultimodal,
  supportsNativeWebSearch,
} from '../../config/ai-providers';
import type { AiDiscoveredModel, AiProviderConfig, AiProviderId } from '../../types/domain';
import { encodeMono16kWav } from '../audio/wav-encoder';
import { deriveTailReplacedUrl, formatHttpProviderError } from '../../utils/http-error';
import type { PlatformBridge } from '../platform/platform-bridge';
import {
  runAiAudioCompletion,
  runAiTextCompletionRich,
  runAiVisionCompletion,
} from './ai-client';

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

function inspectExplicitModalities(
  raw: Record<string, unknown>,
): { supportsAudio: boolean | null; supportsVision: boolean | null; source?: 'endpoint' } {
  let supportsAudio: boolean | null = null;
  let supportsVision: boolean | null = null;
  let hasEndpointSignal = false;

  const modalities = extractModalityArray(raw);
  if (modalities) {
    supportsAudio = modalities.some((m) => m === 'audio' || m.includes('audio'));
    supportsVision = modalities.some(
      (m) => m === 'image' || m === 'vision' || m.includes('image') || m.includes('vision'),
    );
    hasEndpointSignal = true;
  }

  const caps = raw.capabilities;
  if (Array.isArray(caps)) {
    const capStrs = caps.map((c) => String(c));
    if (supportsAudio === null) {
      supportsAudio = capStrs.some((c) => /audio/i.test(c));
    }
    if (supportsVision === null) {
      supportsVision = capStrs.some((c) => /vision|image/i.test(c));
    }
    hasEndpointSignal = true;
  } else if (caps && typeof caps === 'object') {
    const capObj = caps as Record<string, unknown>;
    if (supportsAudio === null) {
      if (typeof capObj.audio === 'boolean') {
        supportsAudio = capObj.audio;
        hasEndpointSignal = true;
      } else if (typeof capObj.audio_input === 'boolean') {
        supportsAudio = capObj.audio_input;
        hasEndpointSignal = true;
      }
    }
    if (supportsVision === null) {
      if (typeof capObj.vision === 'boolean') {
        supportsVision = capObj.vision;
        hasEndpointSignal = true;
      } else if (typeof capObj.image === 'boolean') {
        supportsVision = capObj.image;
        hasEndpointSignal = true;
      } else if (typeof capObj.image_input === 'boolean') {
        supportsVision = capObj.image_input;
        hasEndpointSignal = true;
      }
    }
  }

  return {
    supportsAudio,
    supportsVision,
    source: hasEndpointSignal ? 'endpoint' : undefined,
  };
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

      const explicit = inspectExplicitModalities(obj);
      const label = typeof obj.displayName === 'string' && obj.displayName.trim() ? obj.displayName.trim() : undefined;
      out.set(id, {
        id,
        label,
        supportsAudio: explicit.supportsAudio,
        supportsVision: explicit.supportsVision,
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
      const explicit = inspectExplicitModalities(obj);
      out.set(id, {
        id,
        supportsAudio: explicit.supportsAudio,
        supportsVision: explicit.supportsVision,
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

      const explicit = inspectExplicitModalities(obj);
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
        supportsVision: explicit.supportsVision,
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

export async function inspectOllamaModelCapabilities(
  config: AiProviderConfig,
  modelId: string,
  bridge: PlatformBridge,
): Promise<{ supportsAudio: boolean | null; supportsVision: boolean | null } | null> {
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
    const caps = json.capabilities.map((c) => String(c));
    return {
      supportsAudio: caps.some((c) => /audio/i.test(c)),
      supportsVision: caps.some((c) => /vision|image/i.test(c)),
    };
  } catch {
    return null;
  }
}

export async function inspectOllamaModelAudioSupport(
  config: AiProviderConfig,
  modelId: string,
  bridge: PlatformBridge,
): Promise<boolean | null> {
  const caps = await inspectOllamaModelCapabilities(config, modelId, bridge);
  return caps ? caps.supportsAudio : null;
}

const UNSUPPORTED_AUDIO_ERR_RE =
  /(400|415|422|input_audio|audio|modality|modalities|inlineData|unsupported media|does not support|not supported|invalid.*type|cannot read)/i;
const UNSUPPORTED_VISION_ERR_RE =
  /(400|415|422|image_url|image|vision|multimodal|modality|modalities|inline_data|inlineData|unsupported media|does not support|not supported|invalid.*type|unknown variant|cannot read|expect.*string)/i;
const UNSUPPORTED_WEB_SEARCH_ERR_RE =
  /(400|404|422|tool|search|grounding|responses|unsupported|does not support|not supported|unknown.*field|unrecognized|invalid.*param)/i;
const AUTH_OR_RATE_ERR_RE = /(401|403|429|鉴权失败|速率限制|HTTP 请求发送失败|Proxy|CORS)/i;

/** 32×32 合法 24-bit RGB 纯白 PNG（仅 95 字节，CRC32 完整校验，兼容 Qwen-VL ≥28px 与严格 PNG 解码网关） */
export const TINY_PROBE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR42u3NMQ0AAAwDoPo33arYsQQMkB6LQCAQCAQCgUAg+BIMi1X0ptsIcT0AAAAASUVORK5CYII=';

const PROBE_TIMEOUT_MS = 20_000;

export async function probeModelVisionSupport(
  providerId: AiProviderId,
  config: AiProviderConfig,
  bridge: PlatformBridge,
): Promise<{ supported: boolean; detail: string }> {
  const meta = getAiProviderMeta(providerId);
  const format = resolveFormat(providerId, config);
  if (format === 'mcp') {
    return {
      supported: false,
      detail: 'MCP 模式暂不支持直接传入截图分析',
    };
  }
  const isCustomLocalKeyless =
    (providerId === 'custom-openai' || providerId === 'custom-claude') &&
    isLocalOrLanEndpoint(config.endpoint);
  if (meta.requiresKey && !isCustomLocalKeyless && !config.apiKey.trim()) {
    throw new Error(`请先填写 ${meta.name} 的 API Key 再检测图片理解能力`);
  }
  const targetModel = config.model.trim();
  if (!targetModel) {
    throw new Error('请先填写模型名称后再检测图片理解能力');
  }

  try {
    await runAiVisionCompletion(
      { providerId, config, bridge, allowThinking: false, maxTokens: 16, timeoutMs: PROBE_TIMEOUT_MS },
      'You are a vision capability probe.',
      'Reply with OK only.',
      TINY_PROBE_PNG_DATA_URL,
      { detail: 'low' },
    );
    return {
      supported: true,
      detail: `实测通过：模型「${targetModel}」支持图片理解（可用于抓屏实时分析）`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (AUTH_OR_RATE_ERR_RE.test(msg)) {
      throw err instanceof Error ? err : new Error(msg);
    }
    if (UNSUPPORTED_VISION_ERR_RE.test(msg)) {
      return {
        supported: false,
        detail: `实测不支持：模型「${targetModel}」暂不支持图片输入`,
      };
    }
    throw err instanceof Error ? err : new Error(msg);
  }
}

/**
 * 轻量原生联网参数校验探针：仅在规则判定可能支持原生联网的服务商上运行，
 * 附带原生联网参数但明确指令不触发外部搜索，以零/极低额外搜索费检验中转网关与模型是否接受搜索工具参数。
 */
export async function probeModelNativeWebSearchSupport(
  providerId: AiProviderId,
  config: AiProviderConfig,
  bridge: PlatformBridge,
): Promise<{ supported: boolean; detail: string } | null> {
  const targetModel = config.model.trim();
  const rule = supportsNativeWebSearch(providerId, targetModel);
  if (!rule.supported || !targetModel) {
    return { supported: false, detail: rule.label };
  }

  try {
    await runAiTextCompletionRich(
      { providerId, config, bridge, allowThinking: false, maxTokens: 16, timeoutMs: PROBE_TIMEOUT_MS },
      'Connectivity probe. Do NOT call any web search tool.',
      'Reply with OK only.',
      { enableNativeWebSearch: true },
    );
    return {
      supported: true,
      detail: `实测通过：${rule.label}参数已被网关接受`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (AUTH_OR_RATE_ERR_RE.test(msg)) {
      return null;
    }
    if (UNSUPPORTED_WEB_SEARCH_ERR_RE.test(msg)) {
      return {
        supported: false,
        detail: `实测不支持：当前网关或模型拒绝了原生联网参数（可配置外置搜索）`,
      };
    }
    return null;
  }
}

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
      { providerId, config, bridge, timeoutMs: PROBE_TIMEOUT_MS },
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
