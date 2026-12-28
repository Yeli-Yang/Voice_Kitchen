import type { PersistStorage, StateStorage, StorageValue } from 'zustand/middleware';
import { AI_PROVIDERS } from '../config/ai-providers';
import { DEFAULT_STT_PROVIDER, STT_PROVIDERS } from '../config/stt-providers';
import { EXTERNAL_SEARCH_PROVIDERS } from '../services/ai/web-search';
import { isTauriEnvironment } from '../services/platform/platform-bridge';
import type {
  AiProviderConfig,
  AiProviderId,
  CustomAiProviderEntry,
  CustomSearchProviderEntry,
  CustomSttProviderEntry,
  ExternalSearchProviderId,
  SearchProviderConfig,
  SttProviderConfig,
  SttProviderId,
  SummaryTemplate,
  SystemSettings,
  WebSearchSettings,
} from '../types/domain';

export const SESSION_SECRETS_KEY = 'voice-kitchen-session-secrets-v1';

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  mode: 'auto',
  externalProvider: 'tavily',
  apiKey: '',
  endpoint: '',
  maxResults: 5,
};

const lastPersistedValues = new Map<string, string>();
let cachedPartializeInput: PersistableAppSlice | null = null;
let cachedPartializeOutput: PersistableAppSlice | null = null;
let cachedPartializeIsDesktop: boolean | null = null;
let lastWrittenStateRef: unknown = null;
let lastWrittenVersion: number | undefined = undefined;

export function clearPersistedAppCache(): void {
  lastPersistedValues.clear();
  cachedPartializeInput = null;
  cachedPartializeOutput = null;
  cachedPartializeIsDesktop = null;
  lastWrittenStateRef = null;
  lastWrittenVersion = undefined;
}

export const safeLocalStorage: StateStorage = {
  getItem: (name) => {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    try {
      const val = window.localStorage.getItem(name);
      if (val !== null) lastPersistedValues.set(name, val);
      return val;
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (typeof window === 'undefined' || !window.localStorage) return;
    // 流式字幕/译文高频更新不改变持久化配置切片，内容未变时直接跳过同步 localStorage 写入
    if (lastPersistedValues.get(name) === value) return;
    try {
      window.localStorage.setItem(name, value);
      lastPersistedValues.set(name, value);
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

export function getDefaultSttProvider(isDesktop = isTauriEnvironment()): SttProviderId {
  return isDesktop ? 'local-whisper' : DEFAULT_STT_PROVIDER;
}

export function createInitialSttConfigs(
  _isDesktop = isTauriEnvironment(),
): Record<SttProviderId, SttProviderConfig> {
  const result = {} as Record<SttProviderId, SttProviderConfig>;
  for (const provider of STT_PROVIDERS) {
    result[provider.id] = {
      apiKey: '',
      appId: '',
      apiSecret: '',
      region:
        provider.id === 'azure-china'
          ? 'chinaeast2'
          : provider.id === 'azure-global'
            ? 'eastus'
            : '',
      endpoint: provider.defaultEndpoint ?? '',
      model: provider.id === 'local-whisper' ? (provider.defaultModel ?? 'ggml-base-q5_1') : '',
      command: '',
    };
  }
  return result;
}

export function createInitialAiConfigs(): Record<AiProviderId, AiProviderConfig> {
  const result = {} as Record<AiProviderId, AiProviderConfig>;
  for (const provider of AI_PROVIDERS) {
    result[provider.id] = {
      apiKey: '',
      endpoint: provider.id === 'ollama' ? '' : (provider.defaultEndpoint ?? ''),
      model: '',
      customFormat: provider.format === 'claude' ? 'claude' : 'openai',
      supportsAudioMultimodalOverride: provider.supportsAudioMultimodal,
    };
  }
  return result;
}

export function createInitialSearchConfigs(): Record<
  ExternalSearchProviderId,
  SearchProviderConfig
> {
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

export function stripCachedModels(
  aiConfigs: Record<AiProviderId, AiProviderConfig>,
): Record<AiProviderId, AiProviderConfig> {
  const out = {} as Record<AiProviderId, AiProviderConfig>;
  for (const [k, v] of Object.entries(aiConfigs) as Array<[AiProviderId, AiProviderConfig]>) {
    const { cachedModels: _omitted, ...rest } = v;
    out[k] = rest;
  }
  return out;
}

export function stripSttCachedModels(
  sttConfigs: Record<SttProviderId, SttProviderConfig>,
): Record<SttProviderId, SttProviderConfig> {
  const out = {} as Record<SttProviderId, SttProviderConfig>;
  for (const [k, v] of Object.entries(sttConfigs) as Array<[SttProviderId, SttProviderConfig]>) {
    const { cachedModels: _omitted, ...rest } = v;
    out[k] = rest;
  }
  return out;
}

export function stripCustomSttCachedModels(
  entries: CustomSttProviderEntry[],
): CustomSttProviderEntry[] {
  return entries.map((item) => {
    const { cachedModels: _omitted, ...rest } = item.config;
    return { ...item, config: rest };
  });
}

export function stripCustomAiCachedModels(
  entries: CustomAiProviderEntry[],
): CustomAiProviderEntry[] {
  return entries.map((item) => {
    const { cachedModels: _omitted, ...rest } = item.config;
    return { ...item, config: rest };
  });
}

export function readSessionSecrets(): {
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

export function writeSessionSecrets(params: {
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

export function redactSttConfigs(
  sttConfigs: Record<SttProviderId, SttProviderConfig>,
): Record<SttProviderId, SttProviderConfig> {
  const out = {} as Record<SttProviderId, SttProviderConfig>;
  for (const [k, v] of Object.entries(sttConfigs) as Array<[SttProviderId, SttProviderConfig]>) {
    out[k] = { ...v, apiKey: '', apiSecret: '' };
  }
  return out;
}

export function redactAiConfigs(
  aiConfigs: Record<AiProviderId, AiProviderConfig>,
): Record<AiProviderId, AiProviderConfig> {
  const out = {} as Record<AiProviderId, AiProviderConfig>;
  for (const [k, v] of Object.entries(aiConfigs) as Array<[AiProviderId, AiProviderConfig]>) {
    out[k] = { ...v, apiKey: '' };
  }
  return out;
}

export function redactSearchConfigs(
  searchConfigs: Record<ExternalSearchProviderId, SearchProviderConfig>,
): Record<ExternalSearchProviderId, SearchProviderConfig> {
  const out = {} as Record<ExternalSearchProviderId, SearchProviderConfig>;
  for (const [k, v] of Object.entries(searchConfigs) as Array<
    [ExternalSearchProviderId, SearchProviderConfig]
  >) {
    out[k] = { ...v, apiKey: '' };
  }
  return out;
}

export interface PersistableAppSlice {
  sttEnabled: boolean;
  activeSttId: SttProviderId;
  sttConfigs: Record<SttProviderId, SttProviderConfig>;
  customSttProviders: CustomSttProviderEntry[];
  sttFailoverChain: string[];
  aiEnabled: boolean;
  activeAiId: AiProviderId;
  aiConfigs: Record<AiProviderId, AiProviderConfig>;
  customAiProviders: CustomAiProviderEntry[];
  aiFailoverChain: string[];
  searchConfigs: Record<ExternalSearchProviderId, SearchProviderConfig>;
  customSearchProviders: CustomSearchProviderEntry[];
  searchFailoverChain: string[];
  settings: SystemSettings;
  templates: SummaryTemplate[];
  templatesCustomized: boolean;
  deletedBuiltinTemplateIds: string[];
  selectedTemplateId: string;
}

export function partializeAppState(state: PersistableAppSlice): PersistableAppSlice {
  const isDesktop = isTauriEnvironment();
  // O(1) 引用短路：高频 sessions / activeTab 变更不触碰持久化配置切片，直接返回同一引用，彻底跳过克隆与 sessionStorage 写入
  if (
    cachedPartializeInput &&
    cachedPartializeOutput &&
    cachedPartializeIsDesktop === isDesktop &&
    cachedPartializeInput.sttEnabled === state.sttEnabled &&
    cachedPartializeInput.activeSttId === state.activeSttId &&
    cachedPartializeInput.sttConfigs === state.sttConfigs &&
    cachedPartializeInput.customSttProviders === state.customSttProviders &&
    cachedPartializeInput.sttFailoverChain === state.sttFailoverChain &&
    cachedPartializeInput.aiEnabled === state.aiEnabled &&
    cachedPartializeInput.activeAiId === state.activeAiId &&
    cachedPartializeInput.aiConfigs === state.aiConfigs &&
    cachedPartializeInput.customAiProviders === state.customAiProviders &&
    cachedPartializeInput.aiFailoverChain === state.aiFailoverChain &&
    cachedPartializeInput.searchConfigs === state.searchConfigs &&
    cachedPartializeInput.customSearchProviders === state.customSearchProviders &&
    cachedPartializeInput.searchFailoverChain === state.searchFailoverChain &&
    cachedPartializeInput.settings === state.settings &&
    cachedPartializeInput.templates === state.templates &&
    cachedPartializeInput.templatesCustomized === state.templatesCustomized &&
    cachedPartializeInput.deletedBuiltinTemplateIds === state.deletedBuiltinTemplateIds &&
    cachedPartializeInput.selectedTemplateId === state.selectedTemplateId
  ) {
    return cachedPartializeOutput;
  }

  const useSessionOnly = !isDesktop && Boolean(state.settings.sessionOnlyKeys);
  if (useSessionOnly) {
    writeSessionSecrets({
      sttConfigs: state.sttConfigs,
      customSttProviders: state.customSttProviders,
      aiConfigs: state.aiConfigs,
      customAiProviders: state.customAiProviders,
      searchConfigs: state.searchConfigs,
      customSearchProviders: state.customSearchProviders,
      webSearchApiKey: '',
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
  const nextPartial: PersistableAppSlice = {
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
    settings: {
      ...state.settings,
      webSearch: DEFAULT_WEB_SEARCH_SETTINGS,
    },
    templates: state.templates,
    templatesCustomized: state.templatesCustomized,
    deletedBuiltinTemplateIds: state.deletedBuiltinTemplateIds,
    selectedTemplateId: state.selectedTemplateId,
  };
  cachedPartializeInput = {
    sttEnabled: state.sttEnabled,
    activeSttId: state.activeSttId,
    sttConfigs: state.sttConfigs,
    customSttProviders: state.customSttProviders,
    sttFailoverChain: state.sttFailoverChain,
    aiEnabled: state.aiEnabled,
    activeAiId: state.activeAiId,
    aiConfigs: state.aiConfigs,
    customAiProviders: state.customAiProviders,
    aiFailoverChain: state.aiFailoverChain,
    searchConfigs: state.searchConfigs,
    customSearchProviders: state.customSearchProviders,
    searchFailoverChain: state.searchFailoverChain,
    settings: state.settings,
    templates: state.templates,
    templatesCustomized: state.templatesCustomized,
    deletedBuiltinTemplateIds: state.deletedBuiltinTemplateIds,
    selectedTemplateId: state.selectedTemplateId,
  };
  cachedPartializeOutput = nextPartial;
  cachedPartializeIsDesktop = isDesktop;
  return nextPartial;
}

/**
 * 带引用短路的持久化存储适配器：当 partializeAppState 返回同一缓存引用时，直接跳过 JSON.stringify 与 localStorage.setItem。
 */
export const smartPersistStorage: PersistStorage<unknown> = {
  getItem: (name): StorageValue<unknown> | null => {
    const raw = safeLocalStorage.getItem(name);
    if (typeof raw !== 'string' || !raw) return null;
    try {
      return JSON.parse(raw) as StorageValue<unknown>;
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (value.state === lastWrittenStateRef && value.version === lastWrittenVersion) {
      return;
    }
    lastWrittenStateRef = value.state;
    lastWrittenVersion = value.version;
    safeLocalStorage.setItem(name, JSON.stringify(value));
  },
  removeItem: (name) => {
    lastWrittenStateRef = null;
    lastWrittenVersion = undefined;
    safeLocalStorage.removeItem(name);
  },
};
