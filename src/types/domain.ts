export type SupportedLanguageCode = 'zh-CN' | 'en-US' | 'it-IT' | 'ja-JP';
export type SourceLanguageCode = 'auto' | SupportedLanguageCode;

export type SttProviderId =
  | 'azure-china'
  | 'azure-global'
  | 'local-whisper'
  | 'faster-whisper'
  | 'groq'
  | 'openai'
  | 'xai'
  | 'elevenlabs'
  | 'mistral'
  | 'deepinfra'
  | 'iflytek'
  | 'doubao'
  | 'tencent'
  | 'qwen-audio'
  | 'qwen3-asr'
  | 'wanwu-stt'
  | 'custom-api'
  | 'local-command';

export type AiProviderId =
  | 'openai'
  | 'gemini'
  | 'claude'
  | 'deepseek'
  | 'qwen-omni'
  | 'groq'
  | 'xai'
  | 'mistral'
  | 'wanwu'
  | 'ollama'
  | 'custom-openai'
  | 'custom-claude'
  | 'claude-code-mcp';

export type CustomApiFormat = 'openai' | 'claude';

export type WebSearchMode = 'auto' | 'native-only' | 'external-only';
export type ExternalSearchProviderId = 'tavily' | 'bocha' | 'brave' | 'querit' | 'searxng';

export interface WebSearchSettings {
  mode: WebSearchMode;
  externalProvider: ExternalSearchProviderId;
  apiKey: string;
  endpoint: string;
  maxResults: number;
}

export interface WebSearchCitation {
  title: string;
  url: string;
  snippet?: string;
}

export type AiCapabilitySource = 'endpoint' | 'probe' | 'override' | 'rule';
export type AiMultimodalSource = AiCapabilitySource;

export interface AiDiscoveredModel {
  id: string;
  label?: string;
  supportsAudio?: boolean | null;
  supportsVision?: boolean | null;
  source?: 'endpoint' | 'rule';
}

export interface SttDiscoveredModel {
  id: string;
  label?: string;
  isSpeechModel?: boolean;
  source?: 'endpoint' | 'local';
}

export interface SttProviderMeta {
  id: SttProviderId;
  name: string;
  shortDesc: string;
  category: 'cloud' | 'local' | 'custom';
  defaultEndpoint?: string;
  defaultModel?: string;
  requiresKey: boolean;
  requiresModel?: boolean;
  supportsModelDiscovery?: boolean;
  supportsStreaming: boolean;
  docsUrl?: string;
  fields: Array<{
    key: 'apiKey' | 'appId' | 'apiSecret' | 'region' | 'endpoint' | 'model' | 'command';
    label: string;
    placeholder: string;
    secret?: boolean;
  }>;
}

export interface AiProviderMeta {
  id: AiProviderId;
  name: string;
  shortDesc: string;
  supportsAudioMultimodal: boolean;
  supportsVision?: boolean;
  format: 'openai' | 'claude' | 'gemini' | 'mcp';
  defaultEndpoint?: string;
  defaultModel: string;
  requiresKey: boolean;
  allowMultimodalToggle?: boolean;
  multimodalModelHint?: string;
  docsUrl?: string;
}

export interface SttProviderConfig {
  apiKey: string;
  appId: string;
  apiSecret: string;
  region: string;
  endpoint: string;
  model: string;
  command: string;
  cachedModels?: SttDiscoveredModel[];
  verified?: boolean;
  verifiedAt?: number;
  lastCheckMessage?: string;
  lastCheckError?: string;
}

export interface AiProviderConfig {
  apiKey: string;
  endpoint: string;
  /** 总结模型名称（主模型；若未单独指定实时翻译模型则同时用于翻译） */
  model: string;
  /** 可选：该服务商专用的实时翻译模型名称（留空则复用 model） */
  translationModel?: string;
  /** 会后总结是否允许模型开启思考模式（默认关闭） */
  summaryThinkingEnabled?: boolean;
  /** 实时翻译是否允许模型开启思考模式（默认关闭） */
  translationThinkingEnabled?: boolean;
  customFormat: CustomApiFormat;
  supportsAudioMultimodalOverride?: boolean;
  detectedAudioMultimodal?: boolean;
  detectedAudioMultimodalModel?: string;
  detectedAudioMultimodalSource?: 'endpoint' | 'probe';
  supportsVisionOverride?: boolean;
  detectedVision?: boolean;
  detectedVisionModel?: string;
  detectedVisionSource?: 'endpoint' | 'probe';
  detectedNativeWebSearch?: boolean;
  detectedNativeWebSearchModel?: string;
  detectedNativeWebSearchSource?: 'probe';
  cachedModels?: AiDiscoveredModel[];
  verified?: boolean;
  verifiedAt?: number;
  lastCheckMessage?: string;
  lastCheckError?: string;
}

export interface SearchProviderConfig {
  apiKey: string;
  endpoint: string;
  maxResults: number;
  verified?: boolean;
  verifiedAt?: number;
  lastCheckMessage?: string;
  lastCheckError?: string;
}

export interface CustomSttProviderEntry {
  id: string;
  name: string;
  config: SttProviderConfig;
}

export interface CustomAiProviderEntry {
  id: string;
  name: string;
  format: CustomApiFormat;
  config: AiProviderConfig;
}

export interface CustomSearchProviderEntry {
  id: string;
  name: string;
  baseType: ExternalSearchProviderId;
  config: SearchProviderConfig;
}

export type SpeakerRole = 'me' | 'remote' | 'unknown';

export interface TranscriptSegment {
  id: string;
  speakerId: string;
  speakerLabel: string;
  speakerRole: SpeakerRole;
  startMs: number;
  endMs: number;
  text: string;
  translation?: string;
  language?: SupportedLanguageCode;
  provider?: string;
  pendingTranslation?: boolean;
  /** 是否已由后台文字大模型完成多句语义精修（合句/纠错/校准译文） */
  refined?: boolean;
  /** 用户手动编辑过正文或译文，后台精修必须跳过以防覆盖 */
  userEdited?: boolean;
}

export interface SummaryTemplate {
  id: string;
  name: string;
  description: string;
  isBuiltin: boolean;
  /** 模板专属提示词（角色、语气、输出结构与约束）；底层会自动与全局系统底线合并发送至 Model 的 system 通道 */
  prompt: string;
}

export interface SessionKeyframe {
  id: string;
  /** 稳定递增的 1-based 关键帧编号（删除旧帧不重排，避免总结中 [[KEYFRAME:#N]] 错位） */
  index?: number;
  /** 相对于录音开始的时间戳（ms）；未录音时为 0 或墙钟偏移 */
  timestamp: number;
  /** 捕获时的本地时间戳（Date.now()） */
  capturedAt: number;
  /** 桌面端为本地磁盘 JPEG 绝对路径；Web 端为 IndexedDB 键（web-kf://...） */
  imagePath: string;
  /** 捕获前 30 秒的实时转写上下文片段（未录音时为空） */
  transcriptSnippet: string;
  /** 多模态视觉模型实时分析结论 */
  aiAnalysis: string;
  /** 简短图注（≤24字，用于关键帧列表与图文总结） */
  caption: string;
}

export interface RecordingSession {
  id: string;
  title: string;
  createdAt: number;
  durationMs: number;
  sourceLanguage: SourceLanguageCode;
  targetLanguage: SupportedLanguageCode;
  sampleRate: number;
  channels: number;
  hasSystemAudio: boolean;
  hasMicAudio: boolean;
  wavPath?: string;
  wavSizeBytes?: number;
  segments: TranscriptSegment[];
  summaryMarkdown?: string;
  summaryTemplateId?: string;
  summaryTemplateName?: string;
  summaryMode?: 'audio-multimodal' | 'transcript-text' | 'mcp-agent';
  summaryTargetLanguage?: SupportedLanguageCode;
  summaryUpdatedAt?: number;
  summaryWebSearchUsed?: boolean;
  summaryWebSearchMode?: 'native' | 'external';
  summaryCitations?: WebSearchCitation[];
  titleAutoGenerated?: boolean;
  previousSegmentsBackup?: TranscriptSegment[];
  /** 会议过程中一键抓屏沉淀的关键帧与 AI 视觉分析 */
  keyframes?: SessionKeyframe[];
  speakerNames: Record<string, string>;
}

export interface SystemCapabilities {
  recordingReady: boolean;
  sttReady: boolean;
  aiReady: boolean;
  aiMultimodal: boolean;
  claudeMcpEnabled: boolean;
  modeLabel: string;
}

export interface GlossaryGroup {
  id: string;
  name: string;
  enabled: boolean;
  /** 每行 `原文=译文` / `原文,译文` / `原文\t译文` 或单个热词 */
  rawText: string;
}

export interface SystemSettings {
  theme: 'system' | 'light' | 'dark';
  autoStart: boolean;
  minimizeToTray: boolean;
  globalShortcut: string;
  /** 桌面端（Windows / macOS）全局一键抓屏分析快捷键（默认 Alt+A，macOS 为 Option+A） */
  screenCaptureShortcut?: string;
  showFloatingPill: boolean;
  /** 开始录音时自动最小化主窗口（仅桌面端且开启悬浮窗时生效，默认开启） */
  minimizeMainOnRecord?: boolean;
  captureSystemAudio: boolean;
  captureMicAudio: boolean;
  liveSttEnabled: boolean;
  liveStreamingSttEnabled?: boolean;
  /** 是否自动过滤 STT 输出中的多语言语气词/填充词（默认开启） */
  filterFillerWords?: boolean;
  /** 是否开启后台大模型实时精修（每 4–5 句异步合句、纠错并校准译文，默认开启） */
  liveRefinementEnabled?: boolean;
  /** 实时精修时是否附带对应 10–30 秒原始短音频，供音频多模态模型靠真实发音救回听岔生僻词（默认开启；不支持时自动静默退回纯文本精修） */
  liveRefinementAudioEnabled?: boolean;
  liveTranslateEnabled: boolean;
  sourceLanguage: SourceLanguageCode;
  targetLanguage: SupportedLanguageCode;
  summaryTargetLanguage?: SupportedLanguageCode;
  exportDirectory: string;
  sessionOnlyKeys?: boolean;
  onboardingDismissed?: boolean;
  updateCheckIntervalHours?: number; // 自动检查更新周期（小时）；0 表示仅手动检查
  /** 可选：为实时翻译单独指定极速 AI 服务商（留空则跟随 AI Fallback 主用模型） */
  translationAiProviderKey?: string;
  /** 可选：为抓屏视觉分析单独指定多模态视觉服务商（留空则沿用主用 Model） */
  visionAiProviderKey?: string;
  /** 总结时是否允许模型开启思考模式（默认关闭；实时翻译始终关闭思考以保证极速） */
  summaryThinkingEnabled?: boolean;
  /** 用户自定义与导入的多分组术语词库（按需独立开关） */
  glossaryGroups?: GlossaryGroup[];
  /** @deprecated 仅保留用于旧版持久化自动迁移，不再使用内置预设 */
  enabledGlossaryPresets?: string[];
  /** @deprecated 仅保留用于旧版持久化自动迁移至 glossaryGroups */
  customGlossaryText?: string;
  /** @deprecated 仅保留用于旧版持久化自动迁移至 searchConfigs / searchFailoverChain，迁移后清零 */
  webSearch: WebSearchSettings;
}
