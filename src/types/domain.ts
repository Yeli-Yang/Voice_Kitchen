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
  | 'ollama'
  | 'custom-openai'
  | 'custom-claude'
  | 'claude-code-mcp';

export type CustomApiFormat = 'openai' | 'claude';

export type WebSearchMode = 'auto' | 'native-only' | 'external-only';
export type ExternalSearchProviderId = 'tavily' | 'bocha' | 'brave' | 'searxng';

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

export type AiMultimodalSource = 'endpoint' | 'probe' | 'override' | 'rule';

export interface AiDiscoveredModel {
  id: string;
  label?: string;
  supportsAudio?: boolean | null;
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
  shortDesc: string; // 严格 <= 10 字
  isFree: boolean;
  category: 'cloud' | 'local' | 'custom';
  defaultEndpoint?: string;
  defaultModel?: string;
  requiresKey: boolean;
  requiresModel?: boolean;
  supportsModelDiscovery?: boolean;
  supportsDiarization: boolean;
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
  shortDesc: string; // 严格 <= 10 字
  isFree: boolean;
  supportsAudioMultimodal: boolean;
  format: 'openai' | 'claude' | 'gemini' | 'mcp';
  defaultEndpoint?: string;
  defaultModel: string;
  requiresKey: boolean;
  allowMultimodalToggle?: boolean;
  multimodalModelHint?: string;
  docsUrl?: string;
}

export interface SttProviderConfig {
  enabled: boolean;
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
  enabled: boolean;
  apiKey: string;
  endpoint: string;
  model: string;
  customFormat: CustomApiFormat;
  supportsAudioMultimodalOverride?: boolean;
  detectedAudioMultimodal?: boolean;
  detectedAudioMultimodalModel?: string;
  detectedAudioMultimodalSource?: 'endpoint' | 'probe';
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
}

export interface SummaryTemplate {
  id: string;
  name: string;
  description: string;
  isBuiltin: boolean;
  systemPrompt: string;
  userPromptTemplate: string;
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

export interface SystemSettings {
  theme: 'system' | 'light' | 'dark';
  autoStart: boolean;
  minimizeToTray: boolean;
  globalShortcut: string;
  showFloatingPill: boolean;
  captureSystemAudio: boolean;
  captureMicAudio: boolean;
  liveSttEnabled: boolean;
  liveStreamingSttEnabled?: boolean;
  offlineVoiceprintEnabled?: boolean;
  liveTranslateEnabled: boolean;
  sourceLanguage: SourceLanguageCode;
  targetLanguage: SupportedLanguageCode;
  summaryTargetLanguage?: SupportedLanguageCode;
  exportDirectory: string;
  sessionOnlyKeys?: boolean;
  onboardingDismissed?: boolean;
  usingHeadphones?: boolean; // 已废弃：桌面端自动按播放设备识别耳机，Web 端使用浏览器原生 AEC
  updateCheckIntervalHours?: number; // 自动检查更新周期（小时）；0 表示仅手动检查
  webSearch: WebSearchSettings;
}
