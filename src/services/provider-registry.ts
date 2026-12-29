import {
  resolveAiAudioMultimodal,
  resolveAiNativeWebSearchDetail,
  resolveAiVision,
  AI_PROVIDERS,
} from '../config/ai-providers';
import { getSttProviderMeta, STT_PROVIDERS } from '../config/stt-providers';
import {
  EXTERNAL_SEARCH_PROVIDERS,
  getExternalSearchProviderMeta,
  LLM_NATIVE_SEARCH_ID,
  type BuiltinSearchProviderId,
} from './ai/web-search';
import type {
  AiProviderConfig,
  AiProviderId,
  CustomAiProviderEntry,
  CustomApiFormat,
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
  rawName?: string;
  isCustom: boolean;
  config: SttProviderConfig;
}

export interface ResolvedAiProvider {
  key: string;
  baseId: AiProviderId;
  name: string;
  rawName?: string;
  isCustom: boolean;
  config: AiProviderConfig;
  aiMultimodal: boolean;
  aiVision: boolean;
  aiNativeWebSearch: boolean;
}

export interface ResolvedSearchProvider {
  key: string;
  baseType: BuiltinSearchProviderId;
  name: string;
  rawName?: string;
  isCustom: boolean;
  isNative?: boolean;
  config: SearchProviderConfig;
}

export function inferCustomAiFormat(endpoint: string): CustomApiFormat {
  const lower = endpoint.trim().toLowerCase();
  if (/\/messages(?:$|\?|\/)/.test(lower) || lower.includes('anthropic.com')) {
    return 'claude';
  }
  return 'openai';
}

export function detectKnownSearchBaseType(endpoint: string): ExternalSearchProviderId | null {
  const lower = endpoint.trim().toLowerCase();
  if (lower.includes('bocha') || /\/web-search(?:$|\?|\/)/.test(lower)) {
    return 'bocha';
  }
  if (lower.includes('brave') || lower.includes('/res/v1/web/search')) {
    return 'brave';
  }
  if (lower.includes('tavily')) {
    return 'tavily';
  }
  if (lower.includes('querit') || /\/v\d+\/search(?:$|\?|\/)/.test(lower)) {
    return 'querit';
  }
  return null;
}

export function inferCustomSearchBaseType(endpoint: string): ExternalSearchProviderId {
  return detectKnownSearchBaseType(endpoint) ?? 'searxng';
}

export function isLocalSttProvider(baseId: SttProviderId): boolean {
  return baseId === 'local-whisper' || baseId === 'faster-whisper' || baseId === 'local-command';
}

export function isLocalAiProvider(baseId: AiProviderId): boolean {
  return baseId === 'ollama' || baseId === 'claude-code-mcp';
}

export function isLocalSearchProvider(baseType: BuiltinSearchProviderId): boolean {
  return baseType === 'searxng';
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
    return (
      isDesktop &&
      (config.verified === true || Boolean(config.cachedModels && config.cachedModels.length > 0))
    );
  }
  if (baseId === 'faster-whisper') {
    return Boolean(config.endpoint.trim() && hasModel);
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
  if (baseId === 'qwen3-asr') {
    const ep = config.endpoint.trim();
    const isCustomSelfHosted =
      Boolean(ep) && !ep.includes('dashscope.aliyuncs.com');
    return (isCustomSelfHosted || Boolean(config.apiKey.trim())) && hasModel;
  }
  return Boolean(config.apiKey.trim()) && (!meta.requiresModel || hasModel);
}

function isPrivateOrLocalEndpoint(endpoint: string): boolean {
  const raw = endpoint.trim();
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.local') ||
      host.endsWith('.lan') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(host)
    );
  } catch {
    return false;
  }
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
    return Boolean(config.endpoint.trim() && hasModel);
  }
  if (baseId === 'custom-openai' || baseId === 'custom-claude') {
    const ep = config.endpoint.trim();
    const allowNoKey = isPrivateOrLocalEndpoint(ep);
    return Boolean(ep && (allowNoKey || config.apiKey.trim()) && hasModel);
  }
  return Boolean(config.apiKey.trim() && hasModel);
}

export function hasAnyNativeSearchCapableAi(
  state: ProviderStoreSlice,
  isDesktop: boolean,
): boolean {
  const chain = getEffectiveAiChain(state, isDesktop);
  return chain.some((ai) => resolveAiNativeWebSearchDetail(ai.baseId, ai.config).supported);
}

export function isSearchConfigComplete(
  baseType: BuiltinSearchProviderId,
  config: Partial<SearchProviderConfig> | undefined,
  state?: ProviderStoreSlice,
  isDesktop = false,
): boolean {
  if (baseType === LLM_NATIVE_SEARCH_ID) {
    return state ? hasAnyNativeSearchCapableAi(state, isDesktop) : true;
  }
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

export function isSearchEntryFailoverEligible(
  entry: ResolvedSearchProvider,
  state?: ProviderStoreSlice,
  isDesktop = false,
): boolean {
  if (entry.baseType === LLM_NATIVE_SEARCH_ID) {
    return isSearchConfigComplete(entry.baseType, entry.config, state, isDesktop);
  }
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
      rawName: custom.name,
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
    const effectiveFormat = custom.config.endpoint.trim()
      ? inferCustomAiFormat(custom.config.endpoint)
      : custom.format;
    const baseId: AiProviderId = effectiveFormat === 'claude' ? 'custom-claude' : 'custom-openai';
    return {
      key: custom.id,
      baseId,
      name: custom.name.trim() || '自定义 Model',
      rawName: custom.name,
      isCustom: true,
      config: { ...custom.config, customFormat: effectiveFormat },
      aiMultimodal: resolveAiAudioMultimodal(baseId, custom.config),
      aiVision: resolveAiVision(baseId, custom.config),
      aiNativeWebSearch: resolveAiNativeWebSearchDetail(baseId, custom.config).supported,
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
    aiVision: resolveAiVision(builtin.id, cfg),
    aiNativeWebSearch: resolveAiNativeWebSearchDetail(builtin.id, cfg).supported,
  };
}

export function resolveSearchProvider(
  state: ProviderStoreSlice,
  key: string,
  isDesktop = false,
): ResolvedSearchProvider | null {
  if (key === LLM_NATIVE_SEARCH_ID) {
    const nativeReady = hasAnyNativeSearchCapableAi(state, isDesktop);
    return {
      key: LLM_NATIVE_SEARCH_ID,
      baseType: LLM_NATIVE_SEARCH_ID,
      name: 'Model 原生联网',
      isCustom: false,
      isNative: true,
      config: {
        apiKey: '',
        endpoint: '',
        maxResults: 5,
        verified: nativeReady ? true : undefined,
        lastCheckMessage: nativeReady
          ? '当前 Model 链路中已有模型支持原生联网搜索'
          : undefined,
      },
    };
  }
  const custom = state.customSearchProviders.find((c) => c.id === key);
  if (custom) {
    return {
      key: custom.id,
      baseType: custom.baseType,
      name: custom.name.trim() || `${getExternalSearchProviderMeta(custom.baseType).name} (自定义)`,
      rawName: custom.name,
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
    (p) =>
      p.id !== 'custom-api' &&
      (isDesktop || (p.id !== 'local-whisper' && p.id !== 'local-command')),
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
    rawName: c.name,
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
    (p) =>
      p.id !== 'custom-openai' &&
      p.id !== 'custom-claude' &&
      (isDesktop || p.id !== 'claude-code-mcp'),
  ).map((p) => {
    const cfg = state.aiConfigs[p.id];
    return {
      key: p.id,
      baseId: p.id,
      name: p.name,
      isCustom: false,
      config: cfg,
      aiMultimodal: resolveAiAudioMultimodal(p.id, cfg),
      aiVision: resolveAiVision(p.id, cfg),
      aiNativeWebSearch: resolveAiNativeWebSearchDetail(p.id, cfg).supported,
    };
  });
  const customs = state.customAiProviders.map((c) => {
    const effectiveFormat = c.config.endpoint.trim()
      ? inferCustomAiFormat(c.config.endpoint)
      : c.format;
    const baseId: AiProviderId = effectiveFormat === 'claude' ? 'custom-claude' : 'custom-openai';
    return {
      key: c.id,
      baseId,
      name: c.name.trim() || '自定义 Model',
      rawName: c.name,
      isCustom: true,
      config: { ...c.config, customFormat: effectiveFormat },
      aiMultimodal: resolveAiAudioMultimodal(baseId, c.config),
      aiVision: resolveAiVision(baseId, c.config),
      aiNativeWebSearch: resolveAiNativeWebSearchDetail(baseId, c.config).supported,
    };
  });
  return [...builtins, ...customs];
}

export function listAllSearchProviders(
  state: ProviderStoreSlice,
  isDesktop = false,
): ResolvedSearchProvider[] {
  const nativeItem = resolveSearchProvider(state, LLM_NATIVE_SEARCH_ID, isDesktop)!;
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
    name: c.name.trim() || '自定义搜索',
    rawName: c.name,
    isCustom: true,
    config: c.config,
  }));
  return [nativeItem, ...builtins, ...customs];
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
    if (
      entry &&
      (isDesktop || (entry.baseId !== 'local-whisper' && entry.baseId !== 'local-command')) &&
      isSttEntryFailoverEligible(entry, isDesktop)
    ) {
      resolved.push(entry);
    }
  }
  return resolved;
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
    if (
      entry &&
      (isDesktop || entry.baseId !== 'claude-code-mcp') &&
      isAiEntryFailoverEligible(entry, isDesktop)
    ) {
      resolved.push(entry);
    }
  }
  return resolved;
}

export function getEffectiveSearchChain(
  state: ProviderStoreSlice,
  isDesktop = false,
): ResolvedSearchProvider[] {
  const seen = new Set<string>();
  const resolved: ResolvedSearchProvider[] = [];
  for (const key of state.searchFailoverChain) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = resolveSearchProvider(state, key, isDesktop);
    if (entry && isSearchEntryFailoverEligible(entry, state, isDesktop)) {
      resolved.push(entry);
    }
  }
  return resolved;
}

export function toWebSearchSettings(
  entry: ResolvedSearchProvider,
  mode: WebSearchSettings['mode'] = 'auto',
): WebSearchSettings {
  if (entry.baseType === LLM_NATIVE_SEARCH_ID) {
    return {
      mode: 'native-only',
      externalProvider: 'tavily',
      apiKey: '',
      endpoint: '',
      maxResults: 5,
    };
  }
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
  status: 'ready' | 'disabled' | 'unconfigured';
  ready: boolean;
  name: string;
  isLocal: boolean;
  backupCount: number;
  baseId: SttProviderId;
} {
  if (!state.sttEnabled) {
    return {
      status: 'disabled',
      ready: false,
      name: '已停用',
      isLocal: false,
      backupCount: 0,
      baseId: state.activeSttId,
    };
  }
  const chain = getEffectiveSttChain(state, isDesktop);
  if (chain.length > 0) {
    const head = chain[0];
    const isLocal = !head.isCustom && isLocalSttProvider(head.baseId);
    return {
      status: 'ready',
      ready: true,
      name: head.name,
      isLocal,
      backupCount: Math.max(0, chain.length - 1),
      baseId: head.baseId,
    };
  }
  return {
    status: 'unconfigured',
    ready: false,
    name: '未配置',
    isLocal: false,
    backupCount: 0,
    baseId: state.activeSttId,
  };
}

export function resolvePrimaryAiDisplay(
  state: ProviderStoreSlice,
  isDesktop: boolean,
): {
  status: 'ready' | 'disabled' | 'unconfigured';
  ready: boolean;
  name: string;
  isLocal: boolean;
  aiMultimodal: boolean;
  backupCount: number;
  baseId: AiProviderId;
} {
  if (!state.aiEnabled) {
    return {
      status: 'disabled',
      ready: false,
      name: '已停用',
      isLocal: false,
      aiMultimodal: false,
      backupCount: 0,
      baseId: state.activeAiId,
    };
  }
  const chain = getEffectiveAiChain(state, isDesktop);
  if (chain.length > 0) {
    const head = chain[0];
    const isLocal = !head.isCustom && isLocalAiProvider(head.baseId);
    return {
      status: 'ready',
      ready: true,
      name: head.name,
      isLocal,
      aiMultimodal: head.aiMultimodal,
      backupCount: Math.max(0, chain.length - 1),
      baseId: head.baseId,
    };
  }
  return {
    status: 'unconfigured',
    ready: false,
    name: '未配置',
    isLocal: false,
    aiMultimodal: false,
    backupCount: 0,
    baseId: state.activeAiId,
  };
}
