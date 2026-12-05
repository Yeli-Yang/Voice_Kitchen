import {
  getAiProviderMeta,
  resolveAiAudioMultimodal,
  AI_PROVIDERS,
} from '../config/ai-providers';
import { getSttProviderMeta, STT_PROVIDERS } from '../config/stt-providers';
import { EXTERNAL_SEARCH_PROVIDERS, getExternalSearchProviderMeta } from './ai/web-search';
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
  SystemSettings,
  WebSearchSettings,
} from '../types/domain';

export interface ProviderStoreSlice {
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

  settings: Pick<SystemSettings, 'webSearch'>;
}

export interface ResolvedSttProvider {
  key: string;
  baseId: SttProviderId;
  name: string;
  isCustom: boolean;
  config: SttProviderConfig;
}

export interface ResolvedAiProvider {
  key: string;
  baseId: AiProviderId;
  name: string;
  isCustom: boolean;
  config: AiProviderConfig;
  aiMultimodal: boolean;
}

export interface ResolvedSearchProvider {
  key: string;
  baseType: ExternalSearchProviderId;
  name: string;
  isCustom: boolean;
  config: SearchProviderConfig;
}

export function isSttConfigComplete(
  baseId: SttProviderId,
  config: SttProviderConfig | undefined,
  isDesktop: boolean,
): boolean {
  if (!config) return false;
  const meta = getSttProviderMeta(baseId);
  const hasModel = Boolean(config.model.trim());
  if (baseId === 'local-whisper') {
    return isDesktop;
  }
  if (baseId === 'faster-whisper') {
    return isDesktop || Boolean(config.endpoint.trim() && hasModel);
  }
  if (baseId === 'local-command') {
    return isDesktop && Boolean(config.command.trim());
  }
  if (baseId === 'custom-api') {
    const ep = config.endpoint.trim();
    return (
      Boolean(ep) &&
      ep !== 'https://your-stt-endpoint/v1/audio/transcriptions' &&
      (!meta.requiresModel || hasModel)
    );
  }
  if (baseId === 'iflytek') {
    return Boolean(config.appId.trim() && config.apiKey.trim() && config.apiSecret.trim());
  }
  if (baseId === 'tencent') {
    return Boolean(config.appId.trim() && config.apiSecret.trim());
  }
  if (baseId === 'doubao') {
    return Boolean(config.appId.trim() && config.apiKey.trim());
  }
  return Boolean(config.apiKey.trim()) && (!meta.requiresModel || hasModel);
}

export function isAiConfigComplete(
  baseId: AiProviderId,
  config: AiProviderConfig | undefined,
  isDesktop: boolean,
): boolean {
  if (!config) return false;
  if (baseId === 'claude-code-mcp') {
    return isDesktop;
  }
  const hasModel = Boolean(config.model.trim());
  if (baseId === 'ollama') {
    return hasModel;
  }
  if (baseId === 'custom-openai' || baseId === 'custom-claude') {
    return Boolean(config.endpoint.trim() && config.apiKey.trim() && hasModel);
  }
  return Boolean(config.apiKey.trim() && hasModel);
}

export function isSearchConfigComplete(
  baseType: ExternalSearchProviderId,
  config: Partial<SearchProviderConfig> | undefined,
): boolean {
  if (!config) return false;
  if (baseType === 'searxng') {
    return Boolean(config.endpoint?.trim());
  }
  return Boolean(config.apiKey?.trim());
}

export function isSttEntryFailoverEligible(
  entry: ResolvedSttProvider,
  isDesktop: boolean,
): boolean {
  if (!isSttConfigComplete(entry.baseId, entry.config, isDesktop)) return false;
  if (entry.config.verified === false) return false;
  return true;
}

export function isAiEntryFailoverEligible(
  entry: ResolvedAiProvider,
  isDesktop: boolean,
): boolean {
  if (!isAiConfigComplete(entry.baseId, entry.config, isDesktop)) return false;
  if (entry.config.verified === false) return false;
  return true;
}

export function isSearchEntryFailoverEligible(entry: ResolvedSearchProvider): boolean {
  if (!isSearchConfigComplete(entry.baseType, entry.config)) return false;
  if (entry.config.verified === false) return false;
  return true;
}

export function resolveSttProvider(
  state: ProviderStoreSlice,
  key: string,
): ResolvedSttProvider | null {
  const custom = state.customSttProviders.find((c) => c.id === key);
  if (custom) {
    return {
      key: custom.id,
      baseId: 'custom-api',
      name: custom.name.trim() || '自定义 STT',
      isCustom: true,
      config: custom.config,
    };
  }
  const builtin = STT_PROVIDERS.find((p) => p.id === key);
  if (!builtin) return null;
  const cfg = state.sttConfigs[builtin.id];
  if (!cfg) return null;
  return {
    key: builtin.id,
    baseId: builtin.id,
    name: builtin.name,
    isCustom: false,
    config: cfg,
  };
}

export function resolveAiProvider(
  state: ProviderStoreSlice,
  key: string,
): ResolvedAiProvider | null {
  const custom = state.customAiProviders.find((c) => c.id === key);
  if (custom) {
    const baseId: AiProviderId = custom.format === 'claude' ? 'custom-claude' : 'custom-openai';
    return {
      key: custom.id,
      baseId,
      name: custom.name.trim() || (custom.format === 'claude' ? '自定义 Claude' : '自定义 OpenAI'),
      isCustom: true,
      config: { ...custom.config, customFormat: custom.format },
      aiMultimodal: resolveAiAudioMultimodal(baseId, custom.config),
    };
  }
  const builtin = AI_PROVIDERS.find((p) => p.id === key);
  if (!builtin) return null;
  const cfg = state.aiConfigs[builtin.id];
  if (!cfg) return null;
  return {
    key: builtin.id,
    baseId: builtin.id,
    name: builtin.name,
    isCustom: false,
    config: cfg,
    aiMultimodal: resolveAiAudioMultimodal(builtin.id, cfg),
  };
}

export function resolveSearchProvider(
  state: ProviderStoreSlice,
  key: string,
): ResolvedSearchProvider | null {
  const custom = state.customSearchProviders.find((c) => c.id === key);
  if (custom) {
    return {
      key: custom.id,
      baseType: custom.baseType,
      name: custom.name.trim() || `${getExternalSearchProviderMeta(custom.baseType).name} (自定义)`,
      isCustom: true,
      config: custom.config,
    };
  }
  const builtin = EXTERNAL_SEARCH_PROVIDERS.find((p) => p.id === key);
  if (!builtin) return null;
  const cfg = state.searchConfigs[builtin.id];
  if (!cfg) return null;
  return {
    key: builtin.id,
    baseType: builtin.id,
    name: builtin.name,
    isCustom: false,
    config: cfg,
  };
}

export function listAllSttProviders(
  state: ProviderStoreSlice,
  isDesktop: boolean,
): ResolvedSttProvider[] {
  const builtins = STT_PROVIDERS.filter(
    (p) => isDesktop || (p.id !== 'local-whisper' && p.id !== 'local-command'),
  ).map((p) => ({
    key: p.id,
    baseId: p.id,
    name: p.name,
    isCustom: false,
    config: state.sttConfigs[p.id],
  }));
  const customs = state.customSttProviders.map((c) => ({
    key: c.id,
    baseId: 'custom-api' as const,
    name: c.name.trim() || '自定义 STT',
    isCustom: true,
    config: c.config,
  }));
  return [...builtins, ...customs];
}

export function listAllAiProviders(
  state: ProviderStoreSlice,
  isDesktop: boolean,
): ResolvedAiProvider[] {
  const builtins = AI_PROVIDERS.filter(
    (p) => isDesktop || p.id !== 'claude-code-mcp',
  ).map((p) => {
    const cfg = state.aiConfigs[p.id];
    return {
      key: p.id,
      baseId: p.id,
      name: p.name,
      isCustom: false,
      config: cfg,
      aiMultimodal: resolveAiAudioMultimodal(p.id, cfg),
    };
  });
  const customs = state.customAiProviders.map((c) => {
    const baseId: AiProviderId = c.format === 'claude' ? 'custom-claude' : 'custom-openai';
    return {
      key: c.id,
      baseId,
      name: c.name.trim() || (c.format === 'claude' ? '自定义 Claude' : '自定义 OpenAI'),
      isCustom: true,
      config: { ...c.config, customFormat: c.format },
      aiMultimodal: resolveAiAudioMultimodal(baseId, c.config),
    };
  });
  return [...builtins, ...customs];
}

export function listAllSearchProviders(state: ProviderStoreSlice): ResolvedSearchProvider[] {
  const builtins = EXTERNAL_SEARCH_PROVIDERS.map((p) => ({
    key: p.id,
    baseType: p.id,
    name: p.name,
    isCustom: false,
    config: state.searchConfigs[p.id],
  }));
  const customs = state.customSearchProviders.map((c) => ({
    key: c.id,
    baseType: c.baseType,
    name: c.name.trim() || `${getExternalSearchProviderMeta(c.baseType).name} (自定义)`,
    isCustom: true,
    config: c.config,
  }));
  return [...builtins, ...customs];
}

export function getEffectiveSttChain(
  state: ProviderStoreSlice,
  isDesktop: boolean,
): ResolvedSttProvider[] {
  if (!state.sttEnabled) return [];
  const seen = new Set<string>();
  const resolved: ResolvedSttProvider[] = [];
  for (const key of state.sttFailoverChain) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = resolveSttProvider(state, key);
    if (entry && isSttConfigComplete(entry.baseId, entry.config, isDesktop)) {
      resolved.push(entry);
    }
  }
  if (resolved.length > 0) return resolved;

  const fallback = resolveSttProvider(state, state.activeSttId);
  if (fallback && isSttConfigComplete(fallback.baseId, fallback.config, isDesktop)) {
    return [fallback];
  }
  return [];
}

export function getEffectiveAiChain(
  state: ProviderStoreSlice,
  isDesktop: boolean,
): ResolvedAiProvider[] {
  if (!state.aiEnabled) return [];
  const seen = new Set<string>();
  const resolved: ResolvedAiProvider[] = [];
  for (const key of state.aiFailoverChain) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = resolveAiProvider(state, key);
    if (entry && isAiConfigComplete(entry.baseId, entry.config, isDesktop)) {
      resolved.push(entry);
    }
  }
  if (resolved.length > 0) return resolved;

  const fallback = resolveAiProvider(state, state.activeAiId);
  if (fallback && isAiConfigComplete(fallback.baseId, fallback.config, isDesktop)) {
    return [fallback];
  }
  return [];
}

export function getEffectiveSearchChain(state: ProviderStoreSlice): ResolvedSearchProvider[] {
  const seen = new Set<string>();
  const resolved: ResolvedSearchProvider[] = [];
  for (const key of state.searchFailoverChain) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = resolveSearchProvider(state, key);
    if (entry && isSearchConfigComplete(entry.baseType, entry.config)) {
      resolved.push(entry);
    }
  }
  if (resolved.length > 0) return resolved;

  const legacy = state.settings.webSearch;
  if (legacy && isSearchConfigComplete(legacy.externalProvider, legacy)) {
    const meta = getExternalSearchProviderMeta(legacy.externalProvider);
    return [
      {
        key: legacy.externalProvider,
        baseType: legacy.externalProvider,
        name: meta.name,
        isCustom: false,
        config: {
          apiKey: legacy.apiKey,
          endpoint: legacy.endpoint,
          maxResults: legacy.maxResults,
        },
      },
    ];
  }
  return [];
}

export function toWebSearchSettings(
  entry: ResolvedSearchProvider,
  mode: WebSearchSettings['mode'] = 'auto',
): WebSearchSettings {
  return {
    mode,
    externalProvider: entry.baseType,
    apiKey: entry.config.apiKey,
    endpoint: entry.config.endpoint,
    maxResults: entry.config.maxResults || 5,
  };
}

export function resolvePrimarySttDisplay(
  state: ProviderStoreSlice,
  isDesktop: boolean,
): {
  name: string;
  isFree: boolean;
  backupCount: number;
  baseId: SttProviderId;
} {
  const chain = getEffectiveSttChain(state, isDesktop);
  if (chain.length > 0) {
    const head = chain[0];
    const meta = getSttProviderMeta(head.baseId);
    return {
      name: head.name,
      isFree: !head.isCustom && meta.isFree,
      backupCount: Math.max(0, chain.length - 1),
      baseId: head.baseId,
    };
  }
  const fallback = resolveSttProvider(state, state.activeSttId);
  const baseId = fallback?.baseId ?? state.activeSttId;
  const meta = getSttProviderMeta(baseId);
  return {
    name: fallback?.name ?? meta.name,
    isFree: meta.isFree,
    backupCount: 0,
    baseId,
  };
}

export function resolvePrimaryAiDisplay(
  state: ProviderStoreSlice,
  isDesktop: boolean,
): {
  name: string;
  isFree: boolean;
  aiMultimodal: boolean;
  backupCount: number;
  baseId: AiProviderId;
} {
  const chain = getEffectiveAiChain(state, isDesktop);
  if (chain.length > 0) {
    const head = chain[0];
    const meta = getAiProviderMeta(head.baseId);
    return {
      name: head.name,
      isFree: !head.isCustom && meta.isFree,
      aiMultimodal: head.aiMultimodal,
      backupCount: Math.max(0, chain.length - 1),
      baseId: head.baseId,
    };
  }
  const fallback = resolveAiProvider(state, state.activeAiId);
  const baseId = fallback?.baseId ?? state.activeAiId;
  const meta = getAiProviderMeta(baseId);
  return {
    name: fallback?.name ?? meta.name,
    isFree: meta.isFree,
    aiMultimodal: fallback?.aiMultimodal ?? false,
    backupCount: 0,
    baseId,
  };
}
