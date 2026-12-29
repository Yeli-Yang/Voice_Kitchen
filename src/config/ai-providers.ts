import type {
  AiCapabilitySource,
  AiMultimodalSource,
  AiProviderConfig,
  AiProviderId,
  AiProviderMeta,
} from '../types/domain';

export const DEFAULT_AI_PROVIDER: AiProviderId = 'gemini';

/**
 * 各内置 AI 服务商严格依据官方 API 文档判定音频多模态直传支持：
 * - Gemini: 原生支持 inlineData (audio/wav)
 * - OpenAI: 仅 gpt-4o-audio-* / gpt-audio 等 audio 系列模型支持 input_audio
 * - Qwen-Omni: 百炼兼容接口 qwen-omni-* / qwen3-omni-* 支持 input_audio（需 stream: true）
 * - Mistral: 仅 voxtral-* 系列支持 input_audio
 * - Claude / DeepSeek Chat / Groq Chat / xAI Chat: Chat API 均不支持直接传入音频（需搭配 STT）
 * - Ollama / 自定义 API: 由用户按实际网关/模型显式勾选开关
 */
export const AI_PROVIDERS: AiProviderMeta[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    shortDesc: '综合能力均衡，audio 系列支持原生音频',
    supportsAudioMultimodal: true,
    supportsVision: true,
    format: 'openai',
    defaultEndpoint: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    requiresKey: true,
    docsUrl: 'https://platform.openai.com/api-keys',
    multimodalModelHint: '仅 audio 系列模型（如 gpt-4o-audio-preview / gpt-4o-mini-audio-preview）支持音频多模态（慢轨原声校准）；gpt-4o / gpt-4.1 为纯文本。',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    shortDesc: '提供免费调用层，原生支持音频多模态',
    supportsAudioMultimodal: true,
    supportsVision: true,
    format: 'gemini',
    defaultEndpoint: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    requiresKey: true,
    docsUrl: 'https://aistudio.google.com/apikey',
    multimodalModelHint: 'Gemini 2.5 / 2.0 系列原生支持音频多模态（可用于慢轨原声校准与实时音频翻译）。',
  },
  {
    id: 'claude',
    name: 'Anthropic Claude',
    shortDesc: '长文总结能力强，支持图片理解',
    supportsAudioMultimodal: false,
    supportsVision: true,
    format: 'claude',
    defaultEndpoint: 'https://api.anthropic.com/v1/messages',
    defaultModel: 'claude-sonnet-4-20250514',
    requiresKey: true,
    docsUrl: 'https://console.anthropic.com/settings/keys',
    multimodalModelHint: 'Claude 支持文本与图片理解，音频请搭配 STT 转写后总结。',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    shortDesc: '高性价比推理，中文总结与翻译出色',
    supportsAudioMultimodal: false,
    supportsVision: false,
    format: 'openai',
    defaultEndpoint: 'https://api.deepseek.com/v1/chat/completions',
    defaultModel: 'deepseek-chat',
    requiresKey: true,
    docsUrl: 'https://platform.deepseek.com/api_keys',
    multimodalModelHint: 'DeepSeek 为纯文本模型，请搭配 STT 使用。',
  },
  {
    id: 'qwen-omni',
    name: '通义 Qwen-Omni',
    shortDesc: '百炼新人免费额度，原生多模态流式',
    supportsAudioMultimodal: true,
    supportsVision: true,
    format: 'openai',
    defaultEndpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    defaultModel: 'qwen-omni-turbo',
    requiresKey: true,
    docsUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    multimodalModelHint: 'qwen-omni-turbo / qwen3-omni-flash 支持音频多模态直传。',
  },
  {
    id: 'groq',
    name: 'Groq',
    shortDesc: '提供免费额度，超低延迟文本翻译',
    supportsAudioMultimodal: false,
    supportsVision: false,
    format: 'openai',
    defaultEndpoint: 'https://api.groq.com/openai/v1/chat/completions',
    defaultModel: 'llama-3.3-70b-versatile',
    requiresKey: true,
    docsUrl: 'https://console.groq.com/keys',
    multimodalModelHint: 'Groq 仅支持文本；如需音频识别请在 STT 页选择 Groq Whisper。',
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    shortDesc: '按量付费，实时响应速度极快',
    supportsAudioMultimodal: false,
    supportsVision: true,
    format: 'openai',
    defaultEndpoint: 'https://api.x.ai/v1/chat/completions',
    defaultModel: 'grok-3-fast',
    requiresKey: true,
    docsUrl: 'https://console.x.ai/',
    multimodalModelHint: 'xAI Grok 仅支持文本/图像；音频请搭配 STT（含 xAI Grok Voice）。',
  },
  {
    id: 'mistral',
    name: 'Mistral',
    shortDesc: '提供免费试用层，Voxtral 支持音频',
    supportsAudioMultimodal: true,
    supportsVision: false,
    format: 'openai',
    defaultEndpoint: 'https://api.mistral.ai/v1/chat/completions',
    defaultModel: 'voxtral-small-latest',
    requiresKey: true,
    docsUrl: 'https://console.mistral.ai/api-keys',
    multimodalModelHint: '仅 voxtral-small-latest / voxtral-mini-latest 支持音频多模态；mistral-large 等为纯文本。',
  },
  {
    id: 'wanwu',
    name: 'Wanwu',
    shortDesc: 'Wanwu 大模型网关，兼容 OpenAI 接口',
    supportsAudioMultimodal: false,
    supportsVision: true,
    format: 'openai',
    defaultEndpoint: 'https://wan.vnet.com/v1/chat/completions',
    defaultModel: 'gpt-4o',
    requiresKey: true,
    allowMultimodalToggle: true,
    multimodalModelHint: '按实际所选模型决定是否支持音频多模态（慢轨原声校准）；如模型支持，可开启下方「支持音频多模态」开关。',
  },
  {
    id: 'ollama',
    name: 'Ollama',
    shortDesc: '本地完全离线运行，隐私零费用',
    supportsAudioMultimodal: false,
    supportsVision: false,
    format: 'openai',
    defaultEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    defaultModel: 'qwen2.5:7b',
    requiresKey: false,
    allowMultimodalToggle: true,
    docsUrl: 'https://ollama.com/download',
    multimodalModelHint: '常规 Ollama 模型仅支持文本，若运行支持音频的模型可开启下方「支持音频多模态」开关。',
  },
  {
    id: 'custom-openai',
    name: '自定义 OpenAI',
    shortDesc: '兼容 OpenAI 标准格式，灵活接入',
    supportsAudioMultimodal: false,
    supportsVision: false,
    format: 'openai',
    defaultEndpoint: 'https://your-gateway/v1/chat/completions',
    defaultModel: 'gpt-4o',
    requiresKey: true,
    allowMultimodalToggle: true,
  },
  {
    id: 'custom-claude',
    name: '自定义 Claude',
    shortDesc: '兼容 Claude Messages 协议接入',
    supportsAudioMultimodal: false,
    supportsVision: true,
    format: 'claude',
    defaultEndpoint: 'https://your-claude-gateway/v1/messages',
    defaultModel: 'claude-sonnet-4-20250514',
    requiresKey: true,
    allowMultimodalToggle: true,
  },
  {
    id: 'claude-code-mcp',
    name: 'MCP',
    shortDesc: '本地标准 MCP 协同，跨 Agent 通用',
    supportsAudioMultimodal: false,
    supportsVision: false,
    format: 'mcp',
    defaultModel: 'local-mcp-bridge',
    requiresKey: false,
  },
];

export function getAiProviderMeta(id: AiProviderId): AiProviderMeta {
  return AI_PROVIDERS.find((item) => item.id === id) ?? AI_PROVIDERS[0];
}

/**
 * 三级判定当前 AI 模型与端点的音频多模态直传能力：
 * 1. 若当前模型存在端点直接声明或实测探针结果，则优先采用；
 * 2. 若服务商允许手动开关（Ollama / 自定义 API），采用用户显式覆盖；
 * 3. 回退至官方模型家族规范规则。
 */
export function resolveAiAudioMultimodalDetail(
  providerId: AiProviderId,
  config: Pick<
    AiProviderConfig,
    | 'model'
    | 'supportsAudioMultimodalOverride'
    | 'detectedAudioMultimodal'
    | 'detectedAudioMultimodalModel'
    | 'detectedAudioMultimodalSource'
  >,
): { supported: boolean; source: AiMultimodalSource } {
  const meta = getAiProviderMeta(providerId);
  const model = config.model.trim();

  if (
    typeof config.detectedAudioMultimodal === 'boolean' &&
    config.detectedAudioMultimodalSource &&
    config.detectedAudioMultimodalModel &&
    config.detectedAudioMultimodalModel.trim() === model
  ) {
    return {
      supported: config.detectedAudioMultimodal,
      source: config.detectedAudioMultimodalSource,
    };
  }

  if (meta.allowMultimodalToggle) {
    return {
      supported: Boolean(config.supportsAudioMultimodalOverride),
      source: 'override',
    };
  }

  if (!model) {
    return { supported: false, source: 'rule' };
  }

  switch (providerId) {
    case 'gemini':
      return { supported: true, source: 'rule' };
    case 'openai':
      return { supported: /audio/i.test(model), source: 'rule' };
    case 'mistral':
      return { supported: /voxtral/i.test(model), source: 'rule' };
    case 'qwen-omni':
      return { supported: /omni|audio/i.test(model), source: 'rule' };
    default:
      return { supported: false, source: 'rule' };
  }
}

/**
 * 判定指定 AI 服务商与模型是否支持官方原生联网搜索（无需外置搜索 API Key）。
 */
export function supportsNativeWebSearch(
  providerId: AiProviderId,
  model?: string,
): { supported: boolean; label: string } {
  const meta = getAiProviderMeta(providerId);
  const m = (model ?? '').trim();
  switch (providerId) {
    case 'gemini':
      return { supported: true, label: 'Google 原生联网' };
    case 'claude':
      return { supported: true, label: 'Claude 原生联网' };
    case 'openai':
      return { supported: true, label: 'OpenAI 原生联网' };
    case 'deepseek':
      if (/flash|v4/i.test(m)) {
        return {
          supported: true,
          label: 'DeepSeek 原生联网',
        };
      }
      if (!m) {
        return {
          supported: false,
          label: '请先选择支持原生联网的 DeepSeek 模型（如 deepseek-flash / deepseek-v4；deepseek-chat 请配置外置搜索）',
        };
      }
      return {
        supported: false,
        label: '当前 DeepSeek 模型不支持原生联网（仅 deepseek-flash / deepseek-v4 等支持；可配置外置搜索）',
      };
    case 'qwen-omni':
      return { supported: true, label: '通义百炼原生联网' };
    case 'xai':
      return { supported: true, label: 'xAI 原生联网' };
    case 'groq':
      if (/gpt-oss/i.test(m)) {
        return { supported: true, label: 'Groq 原生联网' };
      }
      if (/compound/i.test(m)) {
        return { supported: true, label: 'Groq 原生联网（旧版 compound，建议迁移至 gpt-oss）' };
      }
      if (!m) {
        return {
          supported: false,
          label: '请先填写或选择 Groq 模型（openai/gpt-oss 系列支持原生联网）',
        };
      }
      return {
        supported: false,
        label: '当前 Groq 模型不支持原生联网（仅 openai/gpt-oss 系列支持；可配置外置搜索）',
      };
    default:
      return {
        supported: false,
        label: `${meta.name} 不支持原生联网，请配置外置搜索`,
      };
  }
}

/**
 * 根据官方模型规范与端点探测结果动态判定当前 AI 配置是否真正支持直传 WAV 音频多模态。
 */
export function resolveAiAudioMultimodal(
  providerId: AiProviderId,
  config: Pick<
    AiProviderConfig,
    | 'model'
    | 'supportsAudioMultimodalOverride'
    | 'detectedAudioMultimodal'
    | 'detectedAudioMultimodalModel'
    | 'detectedAudioMultimodalSource'
  >,
): boolean {
  return resolveAiAudioMultimodalDetail(providerId, config).supported;
}

const GENERIC_VISION_MODEL_RE =
  /(?:gpt-4o(?!-audio)|gpt-4\.1|gpt-4-turbo|gpt-4-vision|gpt-5|chatgpt-4o|^o[134](?!-mini)|^o4-mini|claude-(?:3|4|sonnet|opus|haiku)|gemini|qwen[^/]*(?:vl|omni)|pixtral|llava|minicpm-v|internvl|vision|llama-4-(?:scout|maverick)|glm-4v|glm-4\.5v|kimi-vl|step-1v|doubao-.*vision)/i;

/**
 * 三级判定当前 AI 模型是否支持图片理解（视觉 Vision）：
 * 1. 优先采用当前模型的 Endpoint 声明或 1×1 图片实测探针结果；
 * 2. 若服务商允许手动覆盖（Wanwu / Ollama / 自定义 API）且用户已显式点击覆盖，采用手动结果；
 * 3. 回退至官方模型家族规范规则。
 */
export function resolveAiVisionDetail(
  providerId: AiProviderId,
  config: Pick<
    AiProviderConfig,
    | 'model'
    | 'supportsVisionOverride'
    | 'detectedVision'
    | 'detectedVisionModel'
    | 'detectedVisionSource'
  >,
): { supported: boolean; source: AiCapabilitySource } {
  const meta = getAiProviderMeta(providerId);
  const model = config.model.trim();

  if (
    typeof config.detectedVision === 'boolean' &&
    config.detectedVisionSource &&
    config.detectedVisionModel &&
    config.detectedVisionModel.trim() === model
  ) {
    return {
      supported: config.detectedVision,
      source: config.detectedVisionSource,
    };
  }

  if (meta.allowMultimodalToggle && typeof config.supportsVisionOverride === 'boolean') {
    return {
      supported: config.supportsVisionOverride,
      source: 'override',
    };
  }

  if (!model) {
    return { supported: Boolean(meta.supportsVision), source: 'rule' };
  }

  switch (providerId) {
    case 'gemini':
    case 'claude':
      return { supported: true, source: 'rule' };
    case 'openai':
      return {
        supported: !/^(?:gpt-3\.5|text-|o1-mini|o3-mini|gpt-4o-audio|gpt-4o-mini-audio|gpt-audio)/i.test(
          model,
        ),
        source: 'rule',
      };
    case 'qwen-omni':
      return { supported: /omni|vl|vision/i.test(model), source: 'rule' };
    case 'xai':
      return { supported: /vision|grok-3(?!-mini)|grok-4/i.test(model), source: 'rule' };
    case 'groq':
      return { supported: /vision|llama-4-(?:scout|maverick)/i.test(model), source: 'rule' };
    case 'mistral':
      return {
        supported: /pixtral|vision|mistral-small-3\.[1-9]|mistral-medium-3|mistral-large-3/i.test(
          model,
        ),
        source: 'rule',
      };
    case 'deepseek':
      return { supported: /vl|vision/i.test(model), source: 'rule' };
    case 'wanwu':
    case 'ollama':
    case 'custom-openai':
    case 'custom-claude':
      return { supported: GENERIC_VISION_MODEL_RE.test(model), source: 'rule' };
    default:
      return { supported: false, source: 'rule' };
  }
}

export function resolveAiVision(
  providerId: AiProviderId,
  config: Pick<
    AiProviderConfig,
    | 'model'
    | 'supportsVisionOverride'
    | 'detectedVision'
    | 'detectedVisionModel'
    | 'detectedVisionSource'
  >,
): boolean {
  return resolveAiVisionDetail(providerId, config).supported;
}

/**
 * 结合官方规则与网关参数轻校验探针，判定当前模型是否支持原生联网搜索。
 */
export function resolveAiNativeWebSearchDetail(
  providerId: AiProviderId,
  config: Pick<
    AiProviderConfig,
    | 'model'
    | 'detectedNativeWebSearch'
    | 'detectedNativeWebSearchModel'
    | 'detectedNativeWebSearchSource'
  >,
): { supported: boolean; source: AiCapabilitySource; label: string } {
  const meta = getAiProviderMeta(providerId);
  const model = config.model.trim();
  const rule = supportsNativeWebSearch(providerId, model || meta.defaultModel);

  if (
    model &&
    typeof config.detectedNativeWebSearch === 'boolean' &&
    config.detectedNativeWebSearchSource === 'probe' &&
    config.detectedNativeWebSearchModel?.trim() === model
  ) {
    return {
      supported: config.detectedNativeWebSearch,
      source: 'probe',
      label: config.detectedNativeWebSearch
        ? rule.label
        : `${meta.name} 当前网关或模型实测不支持原生联网，可配置外置搜索`,
    };
  }

  return {
    supported: rule.supported,
    source: 'rule',
    label: rule.label,
  };
}
