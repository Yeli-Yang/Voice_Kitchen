import type {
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
    shortDesc: '综合能力均衡，audio系列支持原生音频',
    isFree: false,
    supportsAudioMultimodal: true,
    format: 'openai',
    defaultEndpoint: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    requiresKey: true,
    docsUrl: 'https://platform.openai.com/api-keys',
    multimodalModelHint: '仅 audio 系列模型（如 gpt-4o-audio-preview / gpt-4o-mini-audio-preview）支持直传 WAV 音频；gpt-4o / gpt-4.1 为纯文本。',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    shortDesc: '提供免费调用层，原生支持音频多模态',
    isFree: true,
    supportsAudioMultimodal: true,
    format: 'gemini',
    defaultEndpoint: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    requiresKey: true,
    docsUrl: 'https://aistudio.google.com/apikey',
    multimodalModelHint: 'Gemini 2.5 / 2.0 Flash & Pro 原生支持 inlineData WAV 音频输入。',
  },
  {
    id: 'claude',
    name: 'Anthropic Claude',
    shortDesc: '长文总结能力强，按量付费纯文本',
    isFree: false,
    supportsAudioMultimodal: false,
    format: 'claude',
    defaultEndpoint: 'https://api.anthropic.com/v1/messages',
    defaultModel: 'claude-sonnet-4-20250514',
    requiresKey: true,
    docsUrl: 'https://console.anthropic.com/settings/keys',
    multimodalModelHint: 'Anthropic Messages API 当前不支持音频输入，需搭配 STT 转写后总结。',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    shortDesc: '高性价比推理，中文总结与翻译出色',
    isFree: false,
    supportsAudioMultimodal: false,
    format: 'openai',
    defaultEndpoint: 'https://api.deepseek.com/v1/chat/completions',
    defaultModel: 'deepseek-chat',
    requiresKey: true,
    docsUrl: 'https://platform.deepseek.com/api_keys',
    multimodalModelHint: 'DeepSeek Chat Completions 为纯文本模型，请搭配 STT 使用。',
  },
  {
    id: 'qwen-omni',
    name: '通义 Qwen-Omni',
    shortDesc: '百炼新人免费额度，原生多模态流式',
    isFree: true,
    supportsAudioMultimodal: true,
    format: 'openai',
    defaultEndpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    defaultModel: 'qwen-omni-turbo',
    requiresKey: true,
    docsUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    multimodalModelHint: 'qwen-omni-turbo / qwen3-omni-flash 支持音频多模态（官方兼容接口要求 stream 模式）。',
  },
  {
    id: 'groq',
    name: 'Groq LLM',
    shortDesc: '提供免费额度，超低延迟文本翻译',
    isFree: true,
    supportsAudioMultimodal: false,
    format: 'openai',
    defaultEndpoint: 'https://api.groq.com/openai/v1/chat/completions',
    defaultModel: 'llama-3.3-70b-versatile',
    requiresKey: true,
    docsUrl: 'https://console.groq.com/keys',
    multimodalModelHint: 'Groq Chat 接口仅支持文本；如需音频识别请在 STT 页选用 Groq Whisper。',
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    shortDesc: '按量付费，实时响应速度极快',
    isFree: false,
    supportsAudioMultimodal: false,
    format: 'openai',
    defaultEndpoint: 'https://api.x.ai/v1/chat/completions',
    defaultModel: 'grok-3-fast',
    requiresKey: true,
    docsUrl: 'https://console.x.ai/',
    multimodalModelHint: 'xAI Chat Completions 仅支持文本/图像；音频请搭配 STT（含 xAI Grok Voice）。',
  },
  {
    id: 'mistral',
    name: 'Mistral',
    shortDesc: '提供免费试用层，Voxtral支持音频',
    isFree: true,
    supportsAudioMultimodal: true,
    format: 'openai',
    defaultEndpoint: 'https://api.mistral.ai/v1/chat/completions',
    defaultModel: 'voxtral-small-latest',
    requiresKey: true,
    docsUrl: 'https://console.mistral.ai/api-keys',
    multimodalModelHint: '仅 voxtral-small-latest / voxtral-mini-latest 支持音频直传；mistral-large 等为纯文本。',
  },
  {
    id: 'ollama',
    name: 'Ollama 本地',
    shortDesc: '本地完全离线运行，隐私零费用',
    isFree: true,
    supportsAudioMultimodal: false,
    format: 'openai',
    defaultEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    defaultModel: 'qwen2.5:7b',
    requiresKey: false,
    allowMultimodalToggle: true,
    docsUrl: 'https://ollama.com/download',
    multimodalModelHint: '常规 Ollama 模型仅支持文本，若运行定制音频模型可手动勾选下方多模态开关。',
  },
  {
    id: 'custom-openai',
    name: '自定义 OpenAI',
    shortDesc: '兼容 OpenAI 标准格式，灵活接入',
    isFree: false,
    supportsAudioMultimodal: false,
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
    isFree: false,
    supportsAudioMultimodal: false,
    format: 'claude',
    defaultEndpoint: 'https://your-claude-gateway/v1/messages',
    defaultModel: 'claude-sonnet-4-20250514',
    requiresKey: true,
    allowMultimodalToggle: true,
  },
  {
    id: 'claude-code-mcp',
    name: 'Claude Code / MCP',
    shortDesc: '本地标准 MCP 协同，跨 Agent 通用',
    isFree: true,
    supportsAudioMultimodal: false,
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
      return { supported: true, label: 'Google Search 原生联网 (google_search)' };
    case 'claude':
      return { supported: true, label: 'Claude 原生联网 (web_search_20250305)' };
    case 'openai':
      return { supported: true, label: 'OpenAI Responses API 原生联网 (web_search)' };
    case 'deepseek':
      return {
        supported: true,
        label: 'DeepSeek 原生联网 (deepseek_web_search，需 deepseek-flash 等支持模型)',
      };
    case 'qwen-omni':
      return { supported: true, label: '通义百炼原生联网 (enable_search)' };
    case 'xai':
      return { supported: true, label: 'xAI Live Search 原生联网 (search_parameters)' };
    case 'groq':
      if (/gpt-oss/i.test(m)) {
        return { supported: true, label: 'Groq 原生联网 (browser_search)' };
      }
      if (/compound/i.test(m)) {
        return { supported: true, label: 'Groq Compound 内置联网' };
      }
      if (!m) {
        return {
          supported: false,
          label: '请先输入或拉取 Groq 模型（gpt-oss / compound 系列支持原生联网）',
        };
      }
      return {
        supported: false,
        label: '当前 Groq 模型不支持原生联网（仅 gpt-oss / compound 系列支持；可自动切换外置搜索）',
      };
    default:
      return {
        supported: false,
        label: `${meta.name} 无标准原生联网参数（智能双模式下将使用外置搜索引擎）`,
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
