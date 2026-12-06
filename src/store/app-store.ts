import type {
  AiProviderConfig,
  AiProviderId,
  CustomAiProviderEntry,
  CustomApiFormat,
  CustomSearchProviderEntry,
  CustomSttProviderEntry,
  ExternalSearchProviderId,
  RecordingSession,
  SearchProviderConfig,
  SttProviderConfig,
  SttProviderId,
  SummaryTemplate,
  SupportedLanguageCode,
  SystemCapabilities,
  SystemSettings,
  TranscriptSegment,
  WebSearchCitation,
  WebSearchSettings,
} from '../types/domain';
import { DEFAULT_STT_PROVIDER, STT_PROVIDERS, getSttProviderMeta } from '../config/stt-providers';
import {
  AI_PROVIDERS,
  DEFAULT_AI_PROVIDER,
  getAiProviderMeta,
  resolveAiAudioMultimodal,
  supportsNativeWebSearch,
} from '../config/ai-providers';
import { BUILTIN_TEMPLATES } from '../config/templates';
import { normalizeLanguageCode, normalizeSourceLanguageCode } from '../config/languages';
import { EXTERNAL_SEARCH_PROVIDERS, LLM_NATIVE_SEARCH_ID } from '../services/ai/web-search';
import {
  getEffectiveAiChain,
  getEffectiveSttChain,
  inferCustomAiFormat,
  inferCustomSearchBaseType,
  isAiConfigComplete,
  isSearchConfigComplete,
  isSttConfigComplete,
  type ProviderStoreSlice,
} from '../services/provider-registry';
import { isTauriEnvironment } from '../services/platform/platform-bridge';
import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';

const safeLocalStorage: StateStorage = {
  getItem: (name) => {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    try {
      return window.localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.setItem(name, value);
    } catch {
      // 忽略 QuotaExceededError / 隐私模式只读异常，避免崩溃
    }
  },
  removeItem: (name) => {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.removeItem(name);
    } catch {
      // ignore
    }
  },
};

const DEFAULT_RECORDING_TITLE_RE = /^录音\s+\d{4}-\d{2}-\d{2}\s+\d{2}\.\d{2}$/;

export function isDefaultRecordingTitle(title: string): boolean {
  return DEFAULT_RECORDING_TITLE_RE.test(title.trim());
}

/**
 * 增量合并持久化模板：
 * - 始终保留用户修改过的内置模板与自定义模板，绝不覆盖
 * - 版本更新引入的新增内置模板（不在 persisted 且未被显式删除）自动追加到列表
 */
export function mergePersistedTemplates(
  persistedTemplates: SummaryTemplate[] | undefined,
  templatesCustomized: boolean,
  deletedBuiltinIds: string[] = [],
): SummaryTemplate[] {
  const deletedSet = new Set(deletedBuiltinIds);
  const incoming = Array.isArray(persistedTemplates) ? persistedTemplates : [];

  if (templatesCustomized && incoming.length > 0) {
    const existingIds = new Set(incoming.map((t) => t.id));
    const newlyAddedBuiltins = BUILTIN_TEMPLATES.filter(
      (b) => !existingIds.has(b.id) && !deletedSet.has(b.id),
    ).map((b) => ({ ...b }));
    return [...incoming, ...newlyAddedBuiltins];
  }

  const baseBuiltins = BUILTIN_TEMPLATES.filter((b) => !deletedSet.has(b.id)).map((b) => ({ ...b }));
  const builtinIdSet = new Set(BUILTIN_TEMPLATES.map((b) => b.id));
  const customOnly = incoming.filter((t) => !t.isBuiltin && !builtinIdSet.has(t.id));
  return [...baseBuiltins, ...customOnly];
}

function stripCachedModels(
  aiConfigs: Record<AiProviderId, AiProviderConfig>,
): Record<AiProviderId, AiProviderConfig> {
  const out = {} as Record<AiProviderId, AiProviderConfig>;
  for (const [k, v] of Object.entries(aiConfigs) as Array<[AiProviderId, AiProviderConfig]>) {
    const { cachedModels: _omitted, ...rest } = v;
    out[k] = rest;
  }
  return out;
}

function stripSttCachedModels(
  sttConfigs: Record<SttProviderId, SttProviderConfig>,
): Record<SttProviderId, SttProviderConfig> {
  const out = {} as Record<SttProviderId, SttProviderConfig>;
  for (const [k, v] of Object.entries(sttConfigs) as Array<[SttProviderId, SttProviderConfig]>) {
    const { cachedModels: _omitted, ...rest } = v;
    out[k] = rest;
  }
  return out;
}

function stripCustomSttCachedModels(entries: CustomSttProviderEntry[]): CustomSttProviderEntry[] {
  return entries.map((item) => {
    const { cachedModels: _omitted, ...rest } = item.config;
    return { ...item, config: rest };
  });
}

function stripCustomAiCachedModels(entries: CustomAiProviderEntry[]): CustomAiProviderEntry[] {
  return entries.map((item) => {
    const { cachedModels: _omitted, ...rest } = item.config;
    return { ...item, config: rest };
  });
}

const SESSION_SECRETS_KEY = 'voice-kitchen-session-secrets-v1';

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  mode: 'auto',
  externalProvider: 'tavily',
  apiKey: '',
  endpoint: '',
  maxResults: 5,
};

function createInitialSearchConfigs(): Record<ExternalSearchProviderId, SearchProviderConfig> {
  const result = {} as Record<ExternalSearchProviderId, SearchProviderConfig>;
  for (const provider of EXTERNAL_SEARCH_PROVIDERS) {
    result[provider.id] = {
      apiKey: '',
      endpoint: '',
      maxResults: 5,
    };
  }
  return result;
}

function readSessionSecrets(): {
  stt?: Record<string, { apiKey?: string; apiSecret?: string }>;
  customStt?: Record<string, { apiKey?: string; apiSecret?: string }>;
  ai?: Record<string, { apiKey?: string }>;
  customAi?: Record<string, { apiKey?: string }>;
  search?: Record<string, { apiKey?: string }>;
  customSearch?: Record<string, { apiKey?: string }>;
  webSearchApiKey?: string;
} {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return {};
    const raw = window.sessionStorage.getItem(SESSION_SECRETS_KEY);
    return raw ? (JSON.parse(raw) as ReturnType<typeof readSessionSecrets>) : {};
  } catch {
    return {};
  }
}

function writeSessionSecrets(params: {
  sttConfigs: Record<SttProviderId, SttProviderConfig>;
  customSttProviders: CustomSttProviderEntry[];
  aiConfigs: Record<AiProviderId, AiProviderConfig>;
  customAiProviders: CustomAiProviderEntry[];
  searchConfigs: Record<ExternalSearchProviderId, SearchProviderConfig>;
  customSearchProviders: CustomSearchProviderEntry[];
  webSearchApiKey: string;
}): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    const stt: Record<string, { apiKey: string; apiSecret: string }> = {};
    for (const [k, v] of Object.entries(params.sttConfigs)) {
      if (v.apiKey || v.apiSecret) {
        stt[k] = { apiKey: v.apiKey, apiSecret: v.apiSecret };
      }
    }
    const customStt: Record<string, { apiKey: string; apiSecret: string }> = {};
    for (const entry of params.customSttProviders) {
      if (entry.config.apiKey || entry.config.apiSecret) {
        customStt[entry.id] = { apiKey: entry.config.apiKey, apiSecret: entry.config.apiSecret };
      }
    }
    const ai: Record<string, { apiKey: string }> = {};
    for (const [k, v] of Object.entries(params.aiConfigs)) {
      if (v.apiKey) {
        ai[k] = { apiKey: v.apiKey };
      }
    }
    const customAi: Record<string, { apiKey: string }> = {};
    for (const entry of params.customAiProviders) {
      if (entry.config.apiKey) {
        customAi[entry.id] = { apiKey: entry.config.apiKey };
      }
    }
    const search: Record<string, { apiKey: string }> = {};
    for (const [k, v] of Object.entries(params.searchConfigs)) {
      if (v.apiKey) {
        search[k] = { apiKey: v.apiKey };
      }
    }
    const customSearch: Record<string, { apiKey: string }> = {};
    for (const entry of params.customSearchProviders) {
      if (entry.config.apiKey) {
        customSearch[entry.id] = { apiKey: entry.config.apiKey };
      }
    }
    window.sessionStorage.setItem(
      SESSION_SECRETS_KEY,
      JSON.stringify({
        stt,
        customStt,
        ai,
        customAi,
        search,
        customSearch,
        webSearchApiKey: params.webSearchApiKey,
      }),
    );
  } catch {
    // ignore sessionStorage failure
  }
}

function redactSttConfigs(
  sttConfigs: Record<SttProviderId, SttProviderConfig>,
): Record<SttProviderId, SttProviderConfig> {
  const out = {} as Record<SttProviderId, SttProviderConfig>;
  for (const [k, v] of Object.entries(sttConfigs) as Array<[SttProviderId, SttProviderConfig]>) {
    out[k] = { ...v, apiKey: '', apiSecret: '' };
  }
  return out;
}

function redactAiConfigs(
  aiConfigs: Record<AiProviderId, AiProviderConfig>,
): Record<AiProviderId, AiProviderConfig> {
  const out = {} as Record<AiProviderId, AiProviderConfig>;
  for (const [k, v] of Object.entries(aiConfigs) as Array<[AiProviderId, AiProviderConfig]>) {
    out[k] = { ...v, apiKey: '' };
  }
  return out;
}

function redactSearchConfigs(
  searchConfigs: Record<ExternalSearchProviderId, SearchProviderConfig>,
): Record<ExternalSearchProviderId, SearchProviderConfig> {
  const out = {} as Record<ExternalSearchProviderId, SearchProviderConfig>;
  for (const [k, v] of Object.entries(searchConfigs) as Array<[ExternalSearchProviderId, SearchProviderConfig]>) {
    out[k] = { ...v, apiKey: '' };
  }
  return out;
}

export function getDefaultSttProvider(isDesktop = isTauriEnvironment()): SttProviderId {
  return isDesktop ? 'local-whisper' : DEFAULT_STT_PROVIDER;
}

function createInitialSttConfigs(isDesktop = isTauriEnvironment()): Record<SttProviderId, SttProviderConfig> {
  const defaultId = getDefaultSttProvider(isDesktop);
  const result = {} as Record<SttProviderId, SttProviderConfig>;
  for (const provider of STT_PROVIDERS) {
    result[provider.id] = {
      enabled: provider.id === defaultId,
      apiKey: '',
      appId: '',
      apiSecret: '',
      region: provider.id === 'azure-china' ? 'chinaeast2' : provider.id === 'azure-global' ? 'eastus' : '',
      endpoint: provider.defaultEndpoint ?? '',
      // 内置本地 Whisper 保留 ggml-base-q5_1 实现开箱离线即用；云端模型全部初始置空，引导填写或从端点拉取
      model: provider.id === 'local-whisper' ? (provider.defaultModel ?? 'ggml-base-q5_1') : '',
      command: '',
    };
  }
  return result;
}

function createInitialAiConfigs(): Record<AiProviderId, AiProviderConfig> {
  const result = {} as Record<AiProviderId, AiProviderConfig>;
  for (const provider of AI_PROVIDERS) {
    result[provider.id] = {
      enabled: provider.id === DEFAULT_AI_PROVIDER,
      apiKey: '',
      endpoint: provider.id === 'ollama' ? '' : (provider.defaultEndpoint ?? ''),
      model: '',
      customFormat: provider.format === 'claude' ? 'claude' : 'openai',
      supportsAudioMultimodalOverride: provider.supportsAudioMultimodal,
    };
  }
  return result;
}

/**
 * 评估录音 / STT / AI 三大子系统的当前可用组合与优雅降级策略。
 */
export function evaluateCapabilities(params: {
  sttEnabled: boolean;
  activeSttId: SttProviderId;
  sttConfig: SttProviderConfig;
  aiEnabled: boolean;
  activeAiId: AiProviderId;
  aiConfig: AiProviderConfig;
  isDesktop: boolean;
}): SystemCapabilities {
  const sttMeta = getSttProviderMeta(params.activeSttId);
  const aiMeta = getAiProviderMeta(params.activeAiId);

  let sttReady = false;
  const hasSttModel = Boolean(params.sttConfig.model.trim());
  if (params.sttEnabled) {
    if (sttMeta.id === 'local-whisper') {
      sttReady = params.isDesktop;
    } else if (sttMeta.id === 'faster-whisper') {
      sttReady =
        params.isDesktop ||
        Boolean(params.sttConfig.endpoint.trim() && hasSttModel);
    } else if (sttMeta.id === 'local-command') {
      sttReady = params.isDesktop && Boolean(params.sttConfig.command.trim());
    } else if (sttMeta.id === 'custom-api') {
      const ep = params.sttConfig.endpoint.trim();
      sttReady =
        Boolean(ep) &&
        ep !== 'https://your-stt-endpoint/v1/audio/transcriptions' &&
        (!sttMeta.requiresModel || hasSttModel);
    } else if (sttMeta.id === 'iflytek') {
      sttReady = Boolean(
        params.sttConfig.appId.trim() &&
          params.sttConfig.apiKey.trim() &&
          params.sttConfig.apiSecret.trim(),
      );
    } else if (sttMeta.id === 'tencent') {
      sttReady = Boolean(params.sttConfig.appId.trim() && params.sttConfig.apiSecret.trim());
    } else if (sttMeta.id === 'doubao') {
      sttReady = Boolean(params.sttConfig.appId.trim() && params.sttConfig.apiKey.trim());
    } else {
      sttReady =
        Boolean(params.sttConfig.apiKey.trim()) &&
        (!sttMeta.requiresModel || hasSttModel);
    }
  }

  let aiReady = false;
  const claudeMcpEnabled = params.aiEnabled && params.activeAiId === 'claude-code-mcp';
  const hasAiModel = Boolean(params.aiConfig.model.trim());
  if (params.aiEnabled) {
    if (claudeMcpEnabled) {
      aiReady = true;
    } else if (aiMeta.id === 'ollama') {
      aiReady = hasAiModel;
    } else if (aiMeta.id === 'custom-openai' || aiMeta.id === 'custom-claude') {
      aiReady = Boolean(params.aiConfig.endpoint.trim() && params.aiConfig.apiKey.trim() && hasAiModel);
    } else {
      aiReady = Boolean(params.aiConfig.apiKey.trim() && hasAiModel);
    }
  }

  const aiMultimodal = resolveAiAudioMultimodal(params.activeAiId, params.aiConfig);

  let modeLabel = '纯录音模式（WAV 双轨离线保存）';
  if (sttReady && aiReady) {
    modeLabel = aiMultimodal ? '全能模式（STT 字幕 + 音频多模态 AI）' : '全能模式（STT 字幕 + 文本 AI）';
  } else if (sttReady) {
    modeLabel = '仅 STT 模式（实时字幕 + MD/DOCX 导出）';
  } else if (aiReady && aiMultimodal) {
    modeLabel = '直传音频 AI 模式（无需 STT 即可实时翻译与总结）';
  } else if (claudeMcpEnabled) {
    modeLabel = 'MCP 协同模式（本地连接 Claude Code / Agent）';
  } else if (aiReady) {
    modeLabel = 'AI 已配（纯文本模型，建议启用本地 Whisper 配合）';
  }

  return {
    recordingReady: true,
    sttReady,
    aiReady,
    aiMultimodal,
    claudeMcpEnabled,
    modeLabel,
  };
}

/**
 * 基于完整 Store（含多自定义服务商与 Failover 链）评估录音 / STT / AI 当前可用组合。
 */
export function evaluateStoreCapabilities(
  state: ProviderStoreSlice,
  isDesktop: boolean,
): SystemCapabilities {
  const sttChain = getEffectiveSttChain(state, isDesktop);
  const aiChain = getEffectiveAiChain(state, isDesktop);

  const sttReady = sttChain.length > 0;
  const aiReady = aiChain.length > 0;
  const primaryAi = aiChain[0];
  const aiMultimodal = primaryAi ? primaryAi.aiMultimodal : false;
  const claudeMcpEnabled = Boolean(primaryAi && primaryAi.baseId === 'claude-code-mcp');

  let modeLabel = '纯录音模式（WAV 双轨离线保存）';
  if (sttReady && aiReady) {
    modeLabel = aiMultimodal ? '全能模式（STT 字幕 + 音频多模态 AI）' : '全能模式（STT 字幕 + 文本 AI）';
  } else if (sttReady) {
    modeLabel = '仅 STT 模式（实时字幕 + MD/DOCX 导出）';
  } else if (aiReady && aiMultimodal) {
    modeLabel = '直传音频 AI 模式（无需 STT 即可实时翻译与总结）';
  } else if (claudeMcpEnabled) {
    modeLabel = 'MCP 协同模式（本地连接 Claude Code / Agent）';
  } else if (aiReady) {
    modeLabel = 'AI 已配（纯文本模型，建议启用本地 Whisper 配合）';
  }

  return {
    recordingReady: true,
    sttReady,
    aiReady,
    aiMultimodal,
    claudeMcpEnabled,
    modeLabel,
  };
}

export type ActiveNavTab = 'studio' | 'summary' | 'templates' | 'history' | 'settings' | 'mcp' | 'about';
export type SettingsSubTab = 'routing' | 'stt' | 'ai' | 'search' | 'system';

interface AppState {
  activeTab: ActiveNavTab;
  setActiveTab: (tab: ActiveNavTab) => void;
  settingsSubTab: SettingsSubTab;
  setSettingsSubTab: (subTab: SettingsSubTab) => void;

  sttEnabled: boolean;
  setSttEnabled: (enabled: boolean) => void;
  activeSttId: SttProviderId;
  setActiveSttId: (id: SttProviderId) => void;
  sttConfigs: Record<SttProviderId, SttProviderConfig>;
  updateSttConfig: (id: SttProviderId, patch: Partial<SttProviderConfig>) => void;
  customSttProviders: CustomSttProviderEntry[];
  addCustomSttProvider: (name?: string) => string;
  updateCustomSttProvider: (id: string, patch: { name?: string; config?: Partial<SttProviderConfig> }) => void;
  deleteCustomSttProvider: (id: string) => void;
  sttFailoverChain: string[];
  setSttFailoverChain: (chain: string[]) => void;

  aiEnabled: boolean;
  setAiEnabled: (enabled: boolean) => void;
  activeAiId: AiProviderId;
  setActiveAiId: (id: AiProviderId) => void;
  aiConfigs: Record<AiProviderId, AiProviderConfig>;
  updateAiConfig: (id: AiProviderId, patch: Partial<AiProviderConfig>) => void;
  customAiProviders: CustomAiProviderEntry[];
  addCustomAiProvider: (formatOrName?: CustomApiFormat | string, maybeName?: string) => string;
  updateCustomAiProvider: (
    id: string,
    patch: { name?: string; format?: CustomApiFormat; config?: Partial<AiProviderConfig> },
  ) => void;
  deleteCustomAiProvider: (id: string) => void;
  aiFailoverChain: string[];
  setAiFailoverChain: (chain: string[]) => void;

  searchConfigs: Record<ExternalSearchProviderId, SearchProviderConfig>;
  updateSearchConfig: (id: ExternalSearchProviderId, patch: Partial<SearchProviderConfig>) => void;
  customSearchProviders: CustomSearchProviderEntry[];
  addCustomSearchProvider: (baseType?: ExternalSearchProviderId, name?: string) => string;
  updateCustomSearchProvider: (
    id: string,
    patch: { name?: string; baseType?: ExternalSearchProviderId; config?: Partial<SearchProviderConfig> },
  ) => void;
  deleteCustomSearchProvider: (id: string) => void;
  searchFailoverChain: string[];
  setSearchFailoverChain: (chain: string[]) => void;

  settings: SystemSettings;
  updateSettings: (patch: Partial<SystemSettings>) => void;

  templates: SummaryTemplate[];
  templatesCustomized: boolean;
  deletedBuiltinTemplateIds: string[];
  selectedTemplateId: string;
  setSelectedTemplateId: (id: string) => void;
  addTemplate: (tpl: Omit<SummaryTemplate, 'id' | 'isBuiltin'>) => string;
  updateTemplate: (id: string, patch: Partial<Omit<SummaryTemplate, 'id'>>) => void;
  deleteTemplate: (id: string) => void;
  resetBuiltinTemplates: () => void;
  addCustomTemplate: (tpl: Omit<SummaryTemplate, 'id' | 'isBuiltin'>) => string;
  updateCustomTemplate: (id: string, patch: Partial<SummaryTemplate>) => void;
  deleteCustomTemplate: (id: string) => void;

  sessions: RecordingSession[];
  activeSessionId: string | null;
  setActiveSessionId: (id: string | null) => void;
  setSessions: (sessions: RecordingSession[]) => void;
  upsertSession: (session: RecordingSession) => void;
  renameSession: (sessionId: string, title: string) => void;
  replaceSessionSegments: (sessionId: string, segments: TranscriptSegment[], saveBackup?: boolean) => void;
  restorePreviousSegments: (sessionId: string) => boolean;
  appendSegment: (sessionId: string, segment: TranscriptSegment) => void;
  mergeLastSegment: (
    sessionId: string,
    segmentId: string,
    mergedText: string,
    endMs: number,
    pendingTranslation: boolean,
    clearTranslation?: boolean,
  ) => void;
  updateSegmentText: (sessionId: string, segmentId: string, text: string, translation?: string) => void;
  updateSegmentTranslation: (sessionId: string, segmentId: string, translation: string) => void;
  clearSegmentPendingTranslation: (sessionId: string, segmentId: string) => void;
  updateSessionSummary: (
    sessionId: string,
    summaryMarkdown: string,
    templateId: string,
    mode: RecordingSession['summaryMode'],
    targetLanguage?: SupportedLanguageCode,
    extra?: {
      webSearchUsed?: boolean;
      webSearchMode?: 'native' | 'external';
      citations?: WebSearchCitation[];
      templateName?: string;
      autoTitle?: string;
    },
  ) => void;
  renameSpeaker: (sessionId: string, speakerId: string, newName: string) => void;
  registerSpeakerName: (sessionId: string, speakerId: string, defaultLabel: string) => void;
  deleteSession: (sessionId: string) => void;
  clearSessions: (keepIds?: string[]) => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      activeTab: 'studio',
      setActiveTab: (activeTab) => set({ activeTab }),
      settingsSubTab: 'stt',
      setSettingsSubTab: (settingsSubTab) => set({ settingsSubTab }),

      sttEnabled: true,
      setSttEnabled: (sttEnabled) => set({ sttEnabled }),
      activeSttId: getDefaultSttProvider(),
      setActiveSttId: (activeSttId) => set({ activeSttId }),
      sttConfigs: createInitialSttConfigs(),
      updateSttConfig: (id, patch) =>
        set((state) => ({
          sttConfigs: {
            ...state.sttConfigs,
            [id]: { ...state.sttConfigs[id], ...patch },
          },
        })),
      customSttProviders: [],
      addCustomSttProvider: (name) => {
        const id = `custom-stt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        set((state) => ({
          customSttProviders: [
            ...state.customSttProviders,
            {
              id,
              name: name?.trim() || `自定义 STT ${state.customSttProviders.length + 1}`,
              config: {
                enabled: true,
                apiKey: '',
                appId: '',
                apiSecret: '',
                region: '',
                endpoint: '',
                model: '',
                command: '',
              },
            },
          ],
        }));
        return id;
      },
      updateCustomSttProvider: (id, patch) =>
        set((state) => ({
          customSttProviders: state.customSttProviders.map((item) =>
            item.id === id
              ? {
                  ...item,
                  ...(patch.name !== undefined ? { name: patch.name } : {}),
                  ...(patch.config ? { config: { ...item.config, ...patch.config } } : {}),
                }
              : item,
          ),
        })),
      deleteCustomSttProvider: (id) =>
        set((state) => ({
          customSttProviders: state.customSttProviders.filter((item) => item.id !== id),
          sttFailoverChain: state.sttFailoverChain.filter((k) => k !== id),
        })),
      sttFailoverChain: isTauriEnvironment() ? ['local-whisper'] : [],
      setSttFailoverChain: (chain) =>
        set((state) => {
          const deduped = Array.from(new Set(chain));
          const head = deduped[0];
          const isBuiltinHead = head && STT_PROVIDERS.some((p) => p.id === head);
          return {
            sttFailoverChain: deduped,
            ...(isBuiltinHead ? { activeSttId: head as SttProviderId } : {}),
            ...(deduped.length === 0 ? { activeSttId: state.activeSttId } : {}),
          };
        }),

      aiEnabled: true,
      setAiEnabled: (aiEnabled) => set({ aiEnabled }),
      activeAiId: DEFAULT_AI_PROVIDER,
      setActiveAiId: (activeAiId) => set({ activeAiId }),
      aiConfigs: createInitialAiConfigs(),
      updateAiConfig: (id, patch) =>
        set((state) => ({
          aiConfigs: {
            ...state.aiConfigs,
            [id]: { ...state.aiConfigs[id], ...patch },
          },
        })),
      customAiProviders: [],
      addCustomAiProvider: (formatOrName, maybeName) => {
        const isExplicitFormat = formatOrName === 'openai' || formatOrName === 'claude';
        const format: CustomApiFormat = isExplicitFormat ? formatOrName : 'openai';
        const customName = isExplicitFormat ? maybeName : formatOrName;
        const id = `custom-ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        set((state) => ({
          customAiProviders: [
            ...state.customAiProviders,
            {
              id,
              name: customName?.trim() || `自定义大模型 ${state.customAiProviders.length + 1}`,
              format,
              config: {
                enabled: true,
                apiKey: '',
                endpoint: '',
                model: '',
                customFormat: format,
                supportsAudioMultimodalOverride: false,
              },
            },
          ],
        }));
        return id;
      },
      updateCustomAiProvider: (id, patch) =>
        set((state) => ({
          customAiProviders: state.customAiProviders.map((item) => {
            if (item.id !== id) return item;
            const nextEndpoint = patch.config?.endpoint ?? item.config.endpoint;
            const nextFormat: CustomApiFormat =
              patch.format ??
              (patch.config?.endpoint !== undefined && nextEndpoint.trim()
                ? inferCustomAiFormat(nextEndpoint)
                : item.format);
            return {
              ...item,
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              format: nextFormat,
              config: {
                ...item.config,
                ...(patch.config ?? {}),
                customFormat: nextFormat,
              },
            };
          }),
        })),
      deleteCustomAiProvider: (id) =>
        set((state) => ({
          customAiProviders: state.customAiProviders.filter((item) => item.id !== id),
          aiFailoverChain: state.aiFailoverChain.filter((k) => k !== id),
        })),
      aiFailoverChain: [],
      setAiFailoverChain: (chain) =>
        set((state) => {
          const deduped = Array.from(new Set(chain));
          const head = deduped[0];
          const isBuiltinHead = head && AI_PROVIDERS.some((p) => p.id === head);
          return {
            aiFailoverChain: deduped,
            ...(isBuiltinHead ? { activeAiId: head as AiProviderId } : {}),
            ...(deduped.length === 0 ? { activeAiId: state.activeAiId } : {}),
          };
        }),

      searchConfigs: createInitialSearchConfigs(),
      updateSearchConfig: (id, patch) =>
        set((state) => {
          const nextConfigs = {
            ...state.searchConfigs,
            [id]: { ...state.searchConfigs[id], ...patch },
          };
          const headKey = state.searchFailoverChain[0];
          const syncLegacy =
            headKey === id || (!headKey && state.settings.webSearch.externalProvider === id);
          return {
            searchConfigs: nextConfigs,
            ...(syncLegacy
              ? {
                  settings: {
                    ...state.settings,
                    webSearch: {
                      ...state.settings.webSearch,
                      externalProvider: id,
                      apiKey: nextConfigs[id].apiKey,
                      endpoint: nextConfigs[id].endpoint,
                      maxResults: nextConfigs[id].maxResults,
                    },
                  },
                }
              : {}),
          };
        }),
      customSearchProviders: [],
      addCustomSearchProvider: (baseType, name) => {
        const resolvedBase = baseType ?? 'searxng';
        const id = `custom-search-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        set((state) => ({
          customSearchProviders: [
            ...state.customSearchProviders,
            {
              id,
              name: name?.trim() || `自定义搜索 ${state.customSearchProviders.length + 1}`,
              baseType: resolvedBase,
              config: {
                apiKey: '',
                endpoint: '',
                maxResults: 5,
              },
            },
          ],
        }));
        return id;
      },
      updateCustomSearchProvider: (id, patch) =>
        set((state) => ({
          customSearchProviders: state.customSearchProviders.map((item) => {
            if (item.id !== id) return item;
            const nextEndpoint = patch.config?.endpoint ?? item.config.endpoint;
            const nextBaseType: ExternalSearchProviderId =
              patch.baseType ??
              (patch.config?.endpoint !== undefined && nextEndpoint.trim()
                ? inferCustomSearchBaseType(nextEndpoint)
                : item.baseType);
            return {
              ...item,
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              baseType: nextBaseType,
              ...(patch.config ? { config: { ...item.config, ...patch.config } } : {}),
            };
          }),
        })),
      deleteCustomSearchProvider: (id) =>
        set((state) => ({
          customSearchProviders: state.customSearchProviders.filter((item) => item.id !== id),
          searchFailoverChain: state.searchFailoverChain.filter((k) => k !== id),
        })),
      searchFailoverChain: [LLM_NATIVE_SEARCH_ID],
      setSearchFailoverChain: (chain) =>
        set((state) => {
          const deduped = Array.from(new Set(chain));
          const headKey = deduped.find((k) => k !== LLM_NATIVE_SEARCH_ID) ?? deduped[0];
          const customHead = state.customSearchProviders.find((c) => c.id === headKey);
          const builtinHead = EXTERNAL_SEARCH_PROVIDERS.find((p) => p.id === headKey);
          const nextWebSearch = customHead
            ? {
                ...state.settings.webSearch,
                externalProvider: customHead.baseType,
                apiKey: customHead.config.apiKey,
                endpoint: customHead.config.endpoint,
                maxResults: customHead.config.maxResults || 5,
              }
            : builtinHead
              ? {
                  ...state.settings.webSearch,
                  externalProvider: builtinHead.id,
                  apiKey: state.searchConfigs[builtinHead.id].apiKey,
                  endpoint: state.searchConfigs[builtinHead.id].endpoint,
                  maxResults: state.searchConfigs[builtinHead.id].maxResults || 5,
                }
              : state.settings.webSearch;
          return {
            searchFailoverChain: deduped,
            settings: {
              ...state.settings,
              webSearch: nextWebSearch,
            },
          };
        }),

      settings: {
        theme: 'system',
        autoStart: false,
        minimizeToTray: true,
        globalShortcut: 'CommandOrControl+Shift+R',
        showFloatingPill: true,
        captureSystemAudio: true,
        captureMicAudio: true,
        liveSttEnabled: true,
        liveStreamingSttEnabled: true,
        offlineVoiceprintEnabled: true,
        liveTranslateEnabled: false,
        sourceLanguage: 'auto',
        targetLanguage: 'zh-CN',
        summaryTargetLanguage: 'zh-CN',
        exportDirectory: '',
        sessionOnlyKeys: false,
        onboardingDismissed: false,
        usingHeadphones: false,
        updateCheckIntervalHours: 12,
        webSearch: DEFAULT_WEB_SEARCH_SETTINGS,
      },
      updateSettings: (patch) =>
        set((state) => ({
          settings: { ...state.settings, ...patch },
        })),

      templates: BUILTIN_TEMPLATES,
      templatesCustomized: false,
      deletedBuiltinTemplateIds: [],
      selectedTemplateId: BUILTIN_TEMPLATES[0].id,
      setSelectedTemplateId: (selectedTemplateId) => set({ selectedTemplateId }),
      addTemplate: (tpl) => {
        const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        set((state) => ({
          templates: [
            ...state.templates,
            {
              ...tpl,
              id,
              isBuiltin: false,
            },
          ],
          templatesCustomized: true,
        }));
        return id;
      },
      updateTemplate: (id, patch) =>
        set((state) => ({
          templates: state.templates.map((item) => (item.id === id ? { ...item, ...patch } : item)),
          templatesCustomized: true,
        })),
      deleteTemplate: (id) =>
        set((state) => {
          const remaining = state.templates.filter((item) => item.id !== id);
          const isBuiltinId = BUILTIN_TEMPLATES.some((b) => b.id === id);
          const deletedBuiltinTemplateIds =
            isBuiltinId && !state.deletedBuiltinTemplateIds.includes(id)
              ? [...state.deletedBuiltinTemplateIds, id]
              : state.deletedBuiltinTemplateIds;
          return {
            templates: remaining,
            templatesCustomized: true,
            deletedBuiltinTemplateIds,
            selectedTemplateId:
              state.selectedTemplateId === id ? (remaining[0]?.id ?? '') : state.selectedTemplateId,
          };
        }),
      resetBuiltinTemplates: () =>
        set((state) => {
          const builtinIds = new Set(BUILTIN_TEMPLATES.map((b) => b.id));
          const customOnly = state.templates.filter((t) => !t.isBuiltin && !builtinIds.has(t.id));
          const restored = [...BUILTIN_TEMPLATES.map((b) => ({ ...b })), ...customOnly];
          const validSelected = restored.some((t) => t.id === state.selectedTemplateId)
            ? state.selectedTemplateId
            : (restored[0]?.id ?? '');
          return {
            templates: restored,
            templatesCustomized: false,
            deletedBuiltinTemplateIds: [],
            selectedTemplateId: validSelected,
          };
        }),
      addCustomTemplate: (tpl) => {
        const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        set((state) => ({
          templates: [
            ...state.templates,
            {
              ...tpl,
              id,
              isBuiltin: false,
            },
          ],
          templatesCustomized: true,
        }));
        return id;
      },
      updateCustomTemplate: (id, patch) =>
        set((state) => ({
          templates: state.templates.map((item) => (item.id === id ? { ...item, ...patch } : item)),
          templatesCustomized: true,
        })),
      deleteCustomTemplate: (id) =>
        set((state) => {
          const remaining = state.templates.filter((item) => item.id !== id);
          const isBuiltinId = BUILTIN_TEMPLATES.some((b) => b.id === id);
          const deletedBuiltinTemplateIds =
            isBuiltinId && !state.deletedBuiltinTemplateIds.includes(id)
              ? [...state.deletedBuiltinTemplateIds, id]
              : state.deletedBuiltinTemplateIds;
          return {
            templates: remaining,
            templatesCustomized: true,
            deletedBuiltinTemplateIds,
            selectedTemplateId:
              state.selectedTemplateId === id ? (remaining[0]?.id ?? '') : state.selectedTemplateId,
          };
        }),

      sessions: [],
      activeSessionId: null,
      setActiveSessionId: (activeSessionId) => set({ activeSessionId }),
      setSessions: (incoming) =>
        set((state) => {
          const map = new Map<string, RecordingSession>();
          for (const s of incoming) {
            map.set(s.id, {
              ...s,
              sourceLanguage: normalizeSourceLanguageCode(s.sourceLanguage, 'auto'),
              targetLanguage: normalizeLanguageCode(s.targetLanguage, 'zh-CN'),
              summaryTargetLanguage: s.summaryTargetLanguage
                ? normalizeLanguageCode(s.summaryTargetLanguage, 'zh-CN')
                : undefined,
            });
          }
          for (const s of state.sessions) map.set(s.id, s);
          const merged = Array.from(map.values()).sort((a, b) => b.createdAt - a.createdAt);
          return {
            sessions: merged,
            activeSessionId: state.activeSessionId ?? merged[0]?.id ?? null,
          };
        }),
      upsertSession: (session) =>
        set((state) => {
          const exists = state.sessions.some((s) => s.id === session.id);
          return {
            sessions: exists
              ? state.sessions.map((s) => (s.id === session.id ? session : s))
              : [session, ...state.sessions],
          };
        }),
      renameSession: (sessionId, title) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  title: title.trim() || s.title,
                  titleAutoGenerated: false,
                }
              : s,
          ),
        })),
      replaceSessionSegments: (sessionId, segments, saveBackup = true) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  ...(saveBackup && s.segments.length > 0
                    ? { previousSegmentsBackup: s.segments }
                    : {}),
                  segments: [...segments].sort((a, b) => a.startMs - b.startMs),
                }
              : s,
          ),
        })),
      restorePreviousSegments: (sessionId) => {
        let restored = false;
        set((state) => ({
          sessions: state.sessions.map((s) => {
            if (s.id === sessionId && s.previousSegmentsBackup && s.previousSegmentsBackup.length > 0) {
              restored = true;
              const prev = s.previousSegmentsBackup;
              return {
                ...s,
                segments: prev,
                previousSegmentsBackup: undefined,
              };
            }
            return s;
          }),
        }));
        return restored;
      },
      appendSegment: (sessionId, segment) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  segments: [...s.segments, segment].sort((a, b) => a.startMs - b.startMs),
                }
              : s,
          ),
        })),
      mergeLastSegment: (
        sessionId,
        segmentId,
        mergedText,
        endMs,
        pendingTranslation,
        clearTranslation = false,
      ) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  segments: s.segments.map((seg) =>
                    seg.id === segmentId
                      ? {
                          ...seg,
                          text: mergedText,
                          endMs: Math.max(seg.endMs, endMs),
                          pendingTranslation,
                          ...(pendingTranslation || clearTranslation ? { translation: undefined } : {}),
                        }
                      : seg,
                  ),
                }
              : s,
          ),
        })),
      updateSegmentText: (sessionId, segmentId, text, translation) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  segments: s.segments.map((seg) =>
                    seg.id === segmentId
                      ? {
                          ...seg,
                          text,
                          ...(translation !== undefined ? { translation } : {}),
                        }
                      : seg,
                  ),
                }
              : s,
          ),
        })),
      updateSegmentTranslation: (sessionId, segmentId, translation) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  segments: s.segments.map((seg) =>
                    seg.id === segmentId ? { ...seg, translation, pendingTranslation: false } : seg,
                  ),
                }
              : s,
          ),
        })),
      clearSegmentPendingTranslation: (sessionId, segmentId) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  segments: s.segments.map((seg) =>
                    seg.id === segmentId ? { ...seg, pendingTranslation: false } : seg,
                  ),
                }
              : s,
          ),
        })),
      updateSessionSummary: (sessionId, summaryMarkdown, templateId, mode, targetLanguage, extra) =>
        set((state) => ({
          sessions: state.sessions.map((s) => {
            if (s.id !== sessionId) return s;
            const autoTitle = extra?.autoTitle?.trim();
            const canApplyAutoTitle =
              Boolean(autoTitle) && (isDefaultRecordingTitle(s.title) || s.titleAutoGenerated === true);
            const fallbackTplName =
              extra?.templateName ??
              state.templates.find((t) => t.id === templateId)?.name ??
              s.summaryTemplateName;
            return {
              ...s,
              ...(canApplyAutoTitle ? { title: autoTitle, titleAutoGenerated: true } : {}),
              summaryMarkdown,
              summaryTemplateId: templateId,
              summaryTemplateName: fallbackTplName,
              summaryMode: mode,
              summaryTargetLanguage: targetLanguage ?? s.summaryTargetLanguage,
              summaryUpdatedAt: Date.now(),
              summaryWebSearchUsed: Boolean(extra?.webSearchUsed),
              summaryWebSearchMode: extra?.webSearchUsed ? extra.webSearchMode : undefined,
              summaryCitations: extra?.webSearchUsed ? extra.citations : undefined,
            };
          }),
        })),
      renameSpeaker: (sessionId, speakerId, newName) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  speakerNames: { ...s.speakerNames, [speakerId]: newName },
                  segments: s.segments.map((seg) =>
                    seg.speakerId === speakerId ? { ...seg, speakerLabel: newName } : seg,
                  ),
                }
              : s,
          ),
        })),
      registerSpeakerName: (sessionId, speakerId, defaultLabel) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId && !s.speakerNames[speakerId]
              ? {
                  ...s,
                  speakerNames: { ...s.speakerNames, [speakerId]: defaultLabel },
                }
              : s,
          ),
        })),
      deleteSession: (sessionId) =>
        set((state) => ({
          sessions: state.sessions.filter((s) => s.id !== sessionId),
          activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId,
        })),
      clearSessions: (keepIds = []) =>
        set((state) => {
          const keepSet = new Set(keepIds);
          const remaining = state.sessions.filter((s) => keepSet.has(s.id));
          const nextActive =
            state.activeSessionId && keepSet.has(state.activeSessionId)
              ? state.activeSessionId
              : (remaining[0]?.id ?? null);
          return {
            sessions: remaining,
            activeSessionId: nextActive,
          };
        }),
    }),
    {
      name: 'voice-kitchen-storage-v1',
      version: 2,
      storage: createJSONStorage(() => safeLocalStorage),
      migrate: (persistedState: unknown) => {
        if (!persistedState || typeof persistedState !== 'object') {
          return {};
        }
        return persistedState as Partial<AppState>;
      },
      partialize: (state) => {
        const useSessionOnly = !isTauriEnvironment() && Boolean(state.settings.sessionOnlyKeys);
        if (useSessionOnly) {
          writeSessionSecrets({
            sttConfigs: state.sttConfigs,
            customSttProviders: state.customSttProviders,
            aiConfigs: state.aiConfigs,
            customAiProviders: state.customAiProviders,
            searchConfigs: state.searchConfigs,
            customSearchProviders: state.customSearchProviders,
            webSearchApiKey: state.settings.webSearch?.apiKey ?? '',
          });
        } else if (typeof window !== 'undefined' && window.sessionStorage) {
          try {
            window.sessionStorage.removeItem(SESSION_SECRETS_KEY);
          } catch {
            // ignore
          }
        }
        const sanitizedStt = stripSttCachedModels(state.sttConfigs);
        const sanitizedCustomStt = stripCustomSttCachedModels(state.customSttProviders);
        const sanitizedAi = stripCachedModels(state.aiConfigs);
        const sanitizedCustomAi = stripCustomAiCachedModels(state.customAiProviders);
        return {
          sttEnabled: state.sttEnabled,
          activeSttId: state.activeSttId,
          sttConfigs: useSessionOnly ? redactSttConfigs(sanitizedStt) : sanitizedStt,
          customSttProviders: useSessionOnly
            ? sanitizedCustomStt.map((c) => ({ ...c, config: { ...c.config, apiKey: '', apiSecret: '' } }))
            : sanitizedCustomStt,
          sttFailoverChain: state.sttFailoverChain,
          aiEnabled: state.aiEnabled,
          activeAiId: state.activeAiId,
          aiConfigs: useSessionOnly ? redactAiConfigs(sanitizedAi) : sanitizedAi,
          customAiProviders: useSessionOnly
            ? sanitizedCustomAi.map((c) => ({ ...c, config: { ...c.config, apiKey: '' } }))
            : sanitizedCustomAi,
          aiFailoverChain: state.aiFailoverChain,
          searchConfigs: useSessionOnly ? redactSearchConfigs(state.searchConfigs) : state.searchConfigs,
          customSearchProviders: useSessionOnly
            ? state.customSearchProviders.map((c) => ({ ...c, config: { ...c.config, apiKey: '' } }))
            : state.customSearchProviders,
          searchFailoverChain: state.searchFailoverChain,
          settings: useSessionOnly
            ? {
                ...state.settings,
                webSearch: {
                  ...state.settings.webSearch,
                  apiKey: '',
                },
              }
            : state.settings,
          templates: state.templates,
          templatesCustomized: state.templatesCustomized,
          deletedBuiltinTemplateIds: state.deletedBuiltinTemplateIds,
          selectedTemplateId: state.selectedTemplateId,
        };
      },
      merge: (persistedState, currentState) => {
        const persisted = (persistedState as Partial<AppState>) ?? {};
        const templatesCustomized = Boolean(persisted.templatesCustomized);
        const deletedBuiltinTemplateIds = Array.isArray(persisted.deletedBuiltinTemplateIds)
          ? persisted.deletedBuiltinTemplateIds
          : [];
        const mergedTemplates = mergePersistedTemplates(
          persisted.templates,
          templatesCustomized,
          deletedBuiltinTemplateIds,
        );
        const validSelected = mergedTemplates.some((t) => t.id === persisted.selectedTemplateId)
          ? persisted.selectedTemplateId!
          : (mergedTemplates[0]?.id ?? '');

        const mergedSettings: SystemSettings = {
          ...currentState.settings,
          ...(persisted.settings ?? {}),
          sourceLanguage: normalizeSourceLanguageCode(persisted.settings?.sourceLanguage, 'auto'),
          targetLanguage: normalizeLanguageCode(persisted.settings?.targetLanguage, 'zh-CN'),
          summaryTargetLanguage: normalizeLanguageCode(
            persisted.settings?.summaryTargetLanguage,
            'zh-CN',
          ),
          webSearch: {
            ...DEFAULT_WEB_SEARCH_SETTINGS,
            ...(persisted.settings?.webSearch ?? {}),
          },
        };

        const mergedSttConfigs = { ...currentState.sttConfigs };
        for (const p of STT_PROVIDERS) {
          if (persisted.sttConfigs?.[p.id]) {
            mergedSttConfigs[p.id] = { ...mergedSttConfigs[p.id], ...persisted.sttConfigs[p.id] };
          }
        }
        if (mergedSttConfigs['azure-china']?.endpoint === 'https://chinaeast2.stt.speech.azure.cn') {
          mergedSttConfigs['azure-china'] = { ...mergedSttConfigs['azure-china'], endpoint: '' };
        }
        if (mergedSttConfigs['azure-global']?.endpoint === 'https://eastus.stt.speech.microsoft.com') {
          mergedSttConfigs['azure-global'] = { ...mergedSttConfigs['azure-global'], endpoint: '' };
        }
        if (mergedSttConfigs['custom-api']?.endpoint === 'https://your-stt-endpoint/v1/audio/transcriptions') {
          mergedSttConfigs['custom-api'] = { ...mergedSttConfigs['custom-api'], endpoint: '' };
        }

        const mergedAiConfigs = { ...currentState.aiConfigs };
        for (const p of AI_PROVIDERS) {
          if (persisted.aiConfigs?.[p.id]) {
            mergedAiConfigs[p.id] = { ...mergedAiConfigs[p.id], ...persisted.aiConfigs[p.id] };
          }
        }
        // Ollama 本地配置未选择模型时保留端点置空，避免预填默认地址造成误判
        if (
          mergedAiConfigs.ollama?.endpoint === 'http://127.0.0.1:11434/v1/chat/completions' &&
          !mergedAiConfigs.ollama?.model?.trim()
        ) {
          mergedAiConfigs.ollama = { ...mergedAiConfigs.ollama, endpoint: '' };
        }

        const mergedSearchConfigs = { ...currentState.searchConfigs };
        for (const p of EXTERNAL_SEARCH_PROVIDERS) {
          if (persisted.searchConfigs?.[p.id]) {
            mergedSearchConfigs[p.id] = { ...mergedSearchConfigs[p.id], ...persisted.searchConfigs[p.id] };
          }
        }
        // 从旧版单一 settings.webSearch 迁移到独立的 searchConfigs
        if (!persisted.searchConfigs && mergedSettings.webSearch) {
          const legacyId = mergedSettings.webSearch.externalProvider ?? 'tavily';
          if (mergedSearchConfigs[legacyId]) {
            mergedSearchConfigs[legacyId] = {
              ...mergedSearchConfigs[legacyId],
              apiKey: mergedSettings.webSearch.apiKey || mergedSearchConfigs[legacyId].apiKey,
              endpoint: mergedSettings.webSearch.endpoint || mergedSearchConfigs[legacyId].endpoint,
              maxResults: mergedSettings.webSearch.maxResults || mergedSearchConfigs[legacyId].maxResults,
            };
          }
        }

        const mergedCustomStt = Array.isArray(persisted.customSttProviders)
          ? persisted.customSttProviders.map((c) => ({ ...c, config: { ...c.config } }))
          : [];
        const mergedCustomAi = Array.isArray(persisted.customAiProviders)
          ? persisted.customAiProviders.map((c) => ({ ...c, config: { ...c.config } }))
          : [];
        const mergedCustomSearch = Array.isArray(persisted.customSearchProviders)
          ? persisted.customSearchProviders.map((c) => ({ ...c, config: { ...c.config } }))
          : [];

        if (!isTauriEnvironment() && mergedSettings.sessionOnlyKeys) {
          const secrets = readSessionSecrets();
          for (const [k, s] of Object.entries(secrets.stt ?? {})) {
            const id = k as SttProviderId;
            if (mergedSttConfigs[id]) {
              mergedSttConfigs[id] = {
                ...mergedSttConfigs[id],
                apiKey: s.apiKey ?? mergedSttConfigs[id].apiKey,
                apiSecret: s.apiSecret ?? mergedSttConfigs[id].apiSecret,
              };
            }
          }
          for (const entry of mergedCustomStt) {
            const s = secrets.customStt?.[entry.id];
            if (s) {
              entry.config = {
                ...entry.config,
                apiKey: s.apiKey ?? entry.config.apiKey,
                apiSecret: s.apiSecret ?? entry.config.apiSecret,
              };
            }
          }
          for (const [k, a] of Object.entries(secrets.ai ?? {})) {
            const id = k as AiProviderId;
            if (mergedAiConfigs[id]) {
              mergedAiConfigs[id] = {
                ...mergedAiConfigs[id],
                apiKey: a.apiKey ?? mergedAiConfigs[id].apiKey,
              };
            }
          }
          for (const entry of mergedCustomAi) {
            const a = secrets.customAi?.[entry.id];
            if (a) {
              entry.config = {
                ...entry.config,
                apiKey: a.apiKey ?? entry.config.apiKey,
              };
            }
          }
          for (const [k, sr] of Object.entries(secrets.search ?? {})) {
            const id = k as ExternalSearchProviderId;
            if (mergedSearchConfigs[id]) {
              mergedSearchConfigs[id] = {
                ...mergedSearchConfigs[id],
                apiKey: sr.apiKey ?? mergedSearchConfigs[id].apiKey,
              };
            }
          }
          for (const entry of mergedCustomSearch) {
            const sr = secrets.customSearch?.[entry.id];
            if (sr) {
              entry.config = {
                ...entry.config,
                apiKey: sr.apiKey ?? entry.config.apiKey,
              };
            }
          }
          if (secrets.webSearchApiKey) {
            mergedSettings.webSearch = {
              ...mergedSettings.webSearch,
              apiKey: secrets.webSearchApiKey,
            };
          }
        }

        let mergedSttChain = Array.isArray(persisted.sttFailoverChain)
          ? [...persisted.sttFailoverChain]
          : [];
        let mergedAiChain = Array.isArray(persisted.aiFailoverChain)
          ? [...persisted.aiFailoverChain]
          : [];

        // 自动把旧版内置 custom-api / custom-openai / custom-claude 配置迁移到动态自定义列表中
        const legacyCustomSttCfg = mergedSttConfigs['custom-api'];
        const hasLegacyCustomStt = Boolean(
          legacyCustomSttCfg &&
            (legacyCustomSttCfg.endpoint.trim() ||
              legacyCustomSttCfg.apiKey.trim() ||
              legacyCustomSttCfg.model.trim()),
        );
        const migratedCustomSttId = 'migrated-custom-stt-legacy';
        if (
          hasLegacyCustomStt &&
          !mergedCustomStt.some((c) => c.id === migratedCustomSttId)
        ) {
          mergedCustomStt.push({
            id: migratedCustomSttId,
            name: '自定义 STT',
            config: { ...legacyCustomSttCfg },
          });
          mergedSttChain = mergedSttChain.map((k) =>
            k === 'custom-api' ? migratedCustomSttId : k,
          );
          mergedSttConfigs['custom-api'] = {
            ...currentState.sttConfigs['custom-api'],
            endpoint: '',
          };
        }

        for (const legacyAiId of ['custom-openai', 'custom-claude'] as const) {
          const legacyCfg = mergedAiConfigs[legacyAiId];
          const hasLegacyAi = Boolean(
            legacyCfg &&
              (legacyCfg.endpoint.trim() || legacyCfg.apiKey.trim() || legacyCfg.model.trim()),
          );
          const migratedId = `migrated-${legacyAiId}`;
          if (hasLegacyAi && !mergedCustomAi.some((c) => c.id === migratedId)) {
            const inferredFormat = legacyCfg.endpoint.trim()
              ? inferCustomAiFormat(legacyCfg.endpoint)
              : legacyAiId === 'custom-claude'
                ? 'claude'
                : 'openai';
            mergedCustomAi.push({
              id: migratedId,
              name: legacyAiId === 'custom-claude' ? '自定义大模型 (Claude)' : '自定义大模型',
              format: inferredFormat,
              config: { ...legacyCfg, customFormat: inferredFormat },
            });
            mergedAiChain = mergedAiChain.map((k) => (k === legacyAiId ? migratedId : k));
            mergedAiConfigs[legacyAiId] = {
              ...currentState.aiConfigs[legacyAiId],
              endpoint: '',
              apiKey: '',
              model: '',
            };
          }
        }

        const isDesktopEnv = isTauriEnvironment();
        const activeSttId =
          STT_PROVIDERS.some((p) => p.id === persisted.activeSttId && p.id !== 'custom-api')
            ? (persisted.activeSttId as SttProviderId)
            : currentState.activeSttId;
        const activeAiId =
          AI_PROVIDERS.some(
            (p) => p.id === persisted.activeAiId && p.id !== 'custom-openai' && p.id !== 'custom-claude',
          )
            ? (persisted.activeAiId as AiProviderId)
            : currentState.activeAiId;

        if (!Array.isArray(persisted.sttFailoverChain)) {
          if (persisted.activeSttId === 'custom-api' && hasLegacyCustomStt) {
            mergedSttChain = [migratedCustomSttId];
          } else if (isSttConfigComplete(activeSttId, mergedSttConfigs[activeSttId], isDesktopEnv)) {
            mergedSttChain = [activeSttId];
          } else if (isDesktopEnv) {
            mergedSttChain = ['local-whisper'];
          }
        }

        if (!Array.isArray(persisted.aiFailoverChain)) {
          if (persisted.activeAiId === 'custom-openai' || persisted.activeAiId === 'custom-claude') {
            const migratedId = `migrated-${persisted.activeAiId}`;
            if (mergedCustomAi.some((c) => c.id === migratedId)) {
              mergedAiChain = [migratedId];
            }
          } else if (isAiConfigComplete(activeAiId, mergedAiConfigs[activeAiId], isDesktopEnv)) {
            mergedAiChain = [activeAiId];
          }
        }

        let mergedSearchChain = Array.isArray(persisted.searchFailoverChain)
          ? persisted.searchFailoverChain
          : [];
        if (!Array.isArray(persisted.searchFailoverChain)) {
          const legacyId = mergedSettings.webSearch.externalProvider ?? 'tavily';
          const legacyMode = mergedSettings.webSearch.mode ?? 'auto';
          const externalReady = isSearchConfigComplete(legacyId, mergedSearchConfigs[legacyId]);
          const nativeSupported = supportsNativeWebSearch(
            activeAiId,
            mergedAiConfigs[activeAiId]?.model,
          ).supported;

          if (legacyMode === 'native-only') {
            mergedSearchChain = [LLM_NATIVE_SEARCH_ID];
          } else if (legacyMode === 'external-only') {
            mergedSearchChain = externalReady ? [legacyId] : [];
          } else {
            mergedSearchChain = [
              ...(nativeSupported ? [LLM_NATIVE_SEARCH_ID] : []),
              ...(externalReady ? [legacyId] : []),
            ];
          }
        }

        return {
          ...currentState,
          ...persisted,
          activeSttId,
          activeAiId,
          settings: mergedSettings,
          sttConfigs: mergedSttConfigs,
          customSttProviders: mergedCustomStt,
          sttFailoverChain: mergedSttChain,
          aiConfigs: mergedAiConfigs,
          customAiProviders: mergedCustomAi,
          aiFailoverChain: mergedAiChain,
          searchConfigs: mergedSearchConfigs,
          customSearchProviders: mergedCustomSearch,
          searchFailoverChain: mergedSearchChain,
          templates: mergedTemplates,
          templatesCustomized,
          deletedBuiltinTemplateIds,
          selectedTemplateId: validSelected,
          // 会话与逐字稿改由磁盘 / IndexedDB 独立管理，不从 localStorage 膨胀读取
          sessions: currentState.sessions,
        };
      },
    },
  ),
);
