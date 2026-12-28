import { AI_PROVIDERS, supportsNativeWebSearch } from '../config/ai-providers';
import { normalizeGlossaryGroups } from '../config/glossaries';
import { normalizeLanguageCode, normalizeSourceLanguageCode } from '../config/languages';
import { STT_PROVIDERS } from '../config/stt-providers';
import { BUILTIN_TEMPLATES, normalizeSummaryTemplate } from '../config/templates';
import { EXTERNAL_SEARCH_PROVIDERS, LLM_NATIVE_SEARCH_ID } from '../services/ai/web-search';
import { isTauriEnvironment } from '../services/platform/platform-bridge';
import {
  inferCustomAiFormat,
  isAiConfigComplete,
  isSearchConfigComplete,
  isSttConfigComplete,
} from '../services/provider-registry';
import type {
  AiProviderId,
  ExternalSearchProviderId,
  RecordingSession,
  SttProviderId,
  SummaryTemplate,
  SystemSettings,
} from '../types/domain';
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  readSessionSecrets,
  type PersistableAppSlice,
} from './persistence';

/**
 * 增量合并持久化模板：
 * - 始终保留用户修改过的内置模板与自定义模板，绝不覆盖
 * - 版本更新引入的新增内置模板（不在 persisted 且未被显式删除）自动追加到列表
 */
export function mergePersistedTemplates(
  persistedTemplates: unknown[] | undefined,
  templatesCustomized: boolean,
  deletedBuiltinIds: string[] = [],
): SummaryTemplate[] {
  const deletedSet = new Set(deletedBuiltinIds);
  const incoming = Array.isArray(persistedTemplates)
    ? persistedTemplates
        .map((item) => normalizeSummaryTemplate(item))
        .filter((item): item is SummaryTemplate => item !== null)
    : [];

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

export function mergeHydratedAppState<
  T extends PersistableAppSlice & { sessions: RecordingSession[] },
>(persistedState: unknown, currentState: T): T {
  const persisted = (persistedState as Partial<T>) ?? {};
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
    glossaryGroups: normalizeGlossaryGroups(
      persisted.settings?.glossaryGroups,
      persisted.settings?.customGlossaryText,
    ),
    enabledGlossaryPresets: [],
    customGlossaryText: '',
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
      mergedSearchConfigs[p.id] = {
        ...mergedSearchConfigs[p.id],
        ...persisted.searchConfigs[p.id],
      };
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
        maxResults:
          mergedSettings.webSearch.maxResults || mergedSearchConfigs[legacyId].maxResults,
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
    if (secrets.webSearchApiKey && !persisted.searchConfigs) {
      const legacyId = mergedSettings.webSearch.externalProvider ?? 'tavily';
      if (mergedSearchConfigs[legacyId] && !mergedSearchConfigs[legacyId].apiKey) {
        mergedSearchConfigs[legacyId] = {
          ...mergedSearchConfigs[legacyId],
          apiKey: secrets.webSearchApiKey,
        };
      }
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
  if (hasLegacyCustomStt && !mergedCustomStt.some((c) => c.id === migratedCustomSttId)) {
    mergedCustomStt.push({
      id: migratedCustomSttId,
      name: '自定义 STT',
      config: { ...legacyCustomSttCfg },
    });
    mergedSttChain = mergedSttChain.map((k) => (k === 'custom-api' ? migratedCustomSttId : k));
    mergedSttConfigs['custom-api'] = {
      ...currentState.sttConfigs['custom-api'],
      endpoint: '',
    };
  }

  const isPlaceholderCustomAiEndpoint = (ep: string): boolean => {
    const trimmed = ep.trim();
    return (
      !trimmed ||
      trimmed === 'https://your-gateway/v1/chat/completions' ||
      trimmed === 'https://your-claude-gateway/v1/messages'
    );
  };

  // 清理早期版本因占位端点被误迁移出的幽灵「自定义大模型」条目
  const cleanedCustomAi = mergedCustomAi.filter((c) => {
    if (c.id !== 'migrated-custom-openai' && c.id !== 'migrated-custom-claude') return true;
    const hasRealEndpoint = !isPlaceholderCustomAiEndpoint(c.config.endpoint);
    const hasRealKey = Boolean(c.config.apiKey.trim());
    return hasRealEndpoint || hasRealKey;
  });
  mergedCustomAi.length = 0;
  mergedCustomAi.push(...cleanedCustomAi);
  const validCustomAiIds = new Set(mergedCustomAi.map((c) => c.id));
  mergedAiChain = mergedAiChain.filter(
    (k) =>
      (k !== 'migrated-custom-openai' && k !== 'migrated-custom-claude') || validCustomAiIds.has(k),
  );

  for (const legacyAiId of ['custom-openai', 'custom-claude'] as const) {
    const legacyCfg = mergedAiConfigs[legacyAiId];
    const hasLegacyAi = Boolean(
      legacyCfg &&
        (!isPlaceholderCustomAiEndpoint(legacyCfg.endpoint) ||
          legacyCfg.apiKey.trim() ||
          legacyCfg.model.trim()),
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
        name: legacyAiId === 'custom-claude' ? '自定义 Model (Claude)' : '自定义 Model',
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
  const activeSttId = STT_PROVIDERS.some(
    (p) => p.id === persisted.activeSttId && p.id !== 'custom-api',
  )
    ? (persisted.activeSttId as SttProviderId)
    : currentState.activeSttId;
  const activeAiId = AI_PROVIDERS.some(
    (p) => p.id === persisted.activeAiId && p.id !== 'custom-openai' && p.id !== 'custom-claude',
  )
    ? (persisted.activeAiId as AiProviderId)
    : currentState.activeAiId;

  if (!Array.isArray(persisted.sttFailoverChain)) {
    if (persisted.activeSttId === 'custom-api' && hasLegacyCustomStt) {
      mergedSttChain = [migratedCustomSttId];
    } else if (isSttConfigComplete(activeSttId, mergedSttConfigs[activeSttId], isDesktopEnv)) {
      mergedSttChain = [activeSttId];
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

  // settings.webSearch 已降级为只读迁移源：完成旧版迁移后统一清零，杜绝已删搜索密钥残留
  mergedSettings.webSearch = { ...DEFAULT_WEB_SEARCH_SETTINGS };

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
    sessions: currentState.sessions,
  };
}
