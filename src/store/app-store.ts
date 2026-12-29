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
  SessionKeyframe,
  SttProviderConfig,
  SttProviderId,
  SummaryTemplate,
  SupportedLanguageCode,
  SystemCapabilities,
  SystemSettings,
  TranscriptSegment,
  WebSearchCitation,
} from '../types/domain';
import { STT_PROVIDERS } from '../config/stt-providers';
import { AI_PROVIDERS, DEFAULT_AI_PROVIDER, getAiProviderMeta } from '../config/ai-providers';
import { BUILTIN_TEMPLATES } from '../config/templates';
import { normalizeLanguageCode, normalizeSourceLanguageCode } from '../config/languages';
import {
  getEffectiveAiChain,
  getEffectiveSttChain,
  inferCustomAiFormat,
  detectKnownSearchBaseType,
  isAiConfigComplete,
  isSearchConfigComplete,
  isSttConfigComplete,
  type ProviderStoreSlice,
} from '../services/provider-registry';
import { isTauriEnvironment } from '../services/platform/platform-bridge';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  createInitialAiConfigs,
  createInitialSearchConfigs,
  createInitialSttConfigs,
  getDefaultSttProvider,
  partializeAppState,
  smartPersistStorage,
} from './persistence';
import { mergeHydratedAppState, mergePersistedTemplates } from './migrations';

export { DEFAULT_WEB_SEARCH_SETTINGS, getDefaultSttProvider, mergePersistedTemplates };

const DEFAULT_RECORDING_TITLE_RE = /^录音\s+\d{4}-\d{2}-\d{2}\s+\d{2}\.\d{2}$/;

export function isDefaultRecordingTitle(title: string): boolean {
  return DEFAULT_RECORDING_TITLE_RE.test(title.trim());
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

  let modeLabel = '纯录音模式（16kHz 双轨 WAV）';
  if (sttReady && aiReady) {
    modeLabel = aiMultimodal
      ? '全能模式（STT + 音频多模态 Model）'
      : '全能模式（STT + 文本 Model）';
  } else if (sttReady) {
    modeLabel = '仅 STT 模式（实时字幕 + Markdown 导出）';
  } else if (aiReady && aiMultimodal) {
    modeLabel = '音频多模态 Model 模式（支持实时音频直译；会后总结请搭配 STT）';
  } else if (claudeMcpEnabled) {
    modeLabel = 'MCP 协同模式（本地 Agent 联动）';
  } else if (aiReady) {
    modeLabel = isDesktop
      ? '仅 Model 模式（纯文本，建议配置本地 Whisper 或云端 STT）'
      : '仅 Model 模式（纯文本，建议配置 STT）';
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

export type ActiveNavTab = 'studio' | 'summary' | 'history' | 'templates' | 'settings' | 'system' | 'about';
export type TemplatesSubTab = 'templates' | 'glossary';
export type SettingsSubTab = 'stt' | 'ai' | 'search' | 'routing' | 'mcp';

interface AppState {
  activeTab: ActiveNavTab;
  setActiveTab: (tab: ActiveNavTab) => void;
  templatesSubTab: TemplatesSubTab;
  setTemplatesSubTab: (subTab: TemplatesSubTab) => void;
  settingsSubTab: SettingsSubTab;
  setSettingsSubTab: (subTab: SettingsSubTab) => void;

  sttEnabled: boolean;
  setSttEnabled: (enabled: boolean) => void;
  activeSttId: SttProviderId;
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
  applySegmentRefinement: (
    sessionId: string,
    operations: Array<{
      replaceIds: string[];
      text: string;
      translation?: string;
      markRefined: boolean;
    }>,
    expectedTexts?: Record<string, string>,
  ) => void;
  updateSegmentTranslation: (sessionId: string, segmentId: string, translation: string) => void;
  setSegmentPendingTranslation: (sessionId: string, segmentId: string, pending: boolean) => void;
  clearSegmentPendingTranslation: (
    sessionId: string,
    segmentId: string,
    options?: { clearTranslation?: boolean },
  ) => void;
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
  addSessionKeyframe: (sessionId: string, keyframe: SessionKeyframe) => void;
  updateSessionKeyframe: (
    sessionId: string,
    keyframeId: string,
    patch: Partial<Pick<SessionKeyframe, 'aiAnalysis' | 'caption'>>,
  ) => void;
  deleteSessionKeyframe: (sessionId: string, keyframeId: string) => void;
  deleteSession: (sessionId: string) => void;
  clearSessions: (keepIds?: string[]) => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      activeTab: 'studio',
      setActiveTab: (activeTab) => set({ activeTab }),
      templatesSubTab: 'templates',
      setTemplatesSubTab: (templatesSubTab) => set({ templatesSubTab }),
      settingsSubTab: 'stt',
      setSettingsSubTab: (settingsSubTab) => set({ settingsSubTab }),

      sttEnabled: true,
      setSttEnabled: (sttEnabled) => set({ sttEnabled }),
      activeSttId: getDefaultSttProvider(),
      sttConfigs: createInitialSttConfigs(),
      updateSttConfig: (id, patch) =>
        set((state) => {
          const merged: SttProviderConfig = { ...state.sttConfigs[id], ...patch };
          const credTouched =
            patch.apiKey !== undefined ||
            patch.apiSecret !== undefined ||
            patch.appId !== undefined ||
            patch.region !== undefined ||
            patch.endpoint !== undefined ||
            patch.command !== undefined;
          const credsMissing =
            credTouched &&
            !isSttConfigComplete(
              id,
              { ...merged, model: merged.model || '__check__' },
              isTauriEnvironment(),
            );
          const nextConfig: SttProviderConfig = credsMissing
            ? {
                ...merged,
                cachedModels: undefined,
                verified: undefined,
                verifiedAt: undefined,
                lastCheckMessage: undefined,
                lastCheckError: undefined,
              }
            : merged;
          return {
            sttConfigs: {
              ...state.sttConfigs,
              [id]: nextConfig,
            },
            ...(credsMissing
              ? { sttFailoverChain: state.sttFailoverChain.filter((k) => k !== id) }
              : {}),
          };
        }),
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
        set((state) => {
          let credsMissing = false;
          const nextCustom = state.customSttProviders.map((item) => {
            if (item.id !== id) return item;
            if (!patch.config) {
              return patch.name !== undefined ? { ...item, name: patch.name } : item;
            }
            const merged: SttProviderConfig = { ...item.config, ...patch.config };
            const credTouched =
              patch.config.apiKey !== undefined ||
              patch.config.endpoint !== undefined;
            if (
              credTouched &&
              !isSttConfigComplete(
                'custom-api',
                { ...merged, model: merged.model || '__check__' },
                isTauriEnvironment(),
              )
            ) {
              credsMissing = true;
            }
            const nextConfig: SttProviderConfig = credsMissing
              ? {
                  ...merged,
                  cachedModels: undefined,
                  verified: undefined,
                  verifiedAt: undefined,
                  lastCheckMessage: undefined,
                  lastCheckError: undefined,
                }
              : merged;
            return {
              ...item,
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              config: nextConfig,
            };
          });
          return {
            customSttProviders: nextCustom,
            ...(credsMissing
              ? { sttFailoverChain: state.sttFailoverChain.filter((k) => k !== id) }
              : {}),
          };
        }),
      deleteCustomSttProvider: (id) =>
        set((state) => ({
          customSttProviders: state.customSttProviders.filter((item) => item.id !== id),
          sttFailoverChain: state.sttFailoverChain.filter((k) => k !== id),
        })),
      sttFailoverChain: [],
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
      aiConfigs: createInitialAiConfigs(),
      updateAiConfig: (id, patch) =>
        set((state) => {
          const merged: AiProviderConfig = { ...state.aiConfigs[id], ...patch };
          const credTouched = patch.apiKey !== undefined || patch.endpoint !== undefined;
          const credsMissing =
            credTouched &&
            !isAiConfigComplete(
              id,
              { ...merged, model: merged.model || '__check__' },
              isTauriEnvironment(),
            );
          const meta = getAiProviderMeta(id);
          const nextConfig: AiProviderConfig = credsMissing
            ? {
                ...merged,
                cachedModels: undefined,
                detectedAudioMultimodal: undefined,
                detectedAudioMultimodalModel: undefined,
                detectedAudioMultimodalSource: undefined,
                supportsAudioMultimodalOverride: meta.supportsAudioMultimodal,
                detectedVision: undefined,
                detectedVisionModel: undefined,
                detectedVisionSource: undefined,
                supportsVisionOverride: undefined,
                detectedNativeWebSearch: undefined,
                detectedNativeWebSearchModel: undefined,
                detectedNativeWebSearchSource: undefined,
                verified: undefined,
                verifiedAt: undefined,
                lastCheckMessage: undefined,
                lastCheckError: undefined,
              }
            : merged;
          return {
            aiConfigs: {
              ...state.aiConfigs,
              [id]: nextConfig,
            },
            ...(credsMissing
              ? {
                  aiFailoverChain: state.aiFailoverChain.filter((k) => k !== id),
                  ...(state.settings.translationAiProviderKey === id
                    ? { settings: { ...state.settings, translationAiProviderKey: '' } }
                    : {}),
                }
              : {}),
          };
        }),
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
              name: customName?.trim() || `自定义 Model ${state.customAiProviders.length + 1}`,
              format,
              config: {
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
        set((state) => {
          let credsMissing = false;
          const nextCustom = state.customAiProviders.map((item) => {
            if (item.id !== id) return item;
            const nextEndpoint = patch.config?.endpoint ?? item.config.endpoint;
            const nextFormat: CustomApiFormat =
              patch.format ??
              (patch.config?.endpoint !== undefined && nextEndpoint.trim()
                ? inferCustomAiFormat(nextEndpoint)
                : item.format);
            const merged: AiProviderConfig = {
              ...item.config,
              ...(patch.config ?? {}),
              customFormat: nextFormat,
            };
            const credTouched =
              patch.config?.apiKey !== undefined || patch.config?.endpoint !== undefined;
            const baseId: AiProviderId =
              nextFormat === 'claude' ? 'custom-claude' : 'custom-openai';
            if (
              credTouched &&
              !isAiConfigComplete(
                baseId,
                { ...merged, model: merged.model || '__check__' },
                isTauriEnvironment(),
              )
            ) {
              credsMissing = true;
            }
            const nextConfig: AiProviderConfig = credsMissing
              ? {
                  ...merged,
                  cachedModels: undefined,
                  detectedAudioMultimodal: undefined,
                  detectedAudioMultimodalModel: undefined,
                  detectedAudioMultimodalSource: undefined,
                  supportsAudioMultimodalOverride: false,
                  detectedVision: undefined,
                  detectedVisionModel: undefined,
                  detectedVisionSource: undefined,
                  supportsVisionOverride: undefined,
                  detectedNativeWebSearch: undefined,
                  detectedNativeWebSearchModel: undefined,
                  detectedNativeWebSearchSource: undefined,
                  verified: undefined,
                  verifiedAt: undefined,
                  lastCheckMessage: undefined,
                  lastCheckError: undefined,
                }
              : merged;
            return {
              ...item,
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              format: nextFormat,
              config: nextConfig,
            };
          });
          return {
            customAiProviders: nextCustom,
            ...(credsMissing
              ? {
                  aiFailoverChain: state.aiFailoverChain.filter((k) => k !== id),
                  ...(state.settings.translationAiProviderKey === id
                    ? { settings: { ...state.settings, translationAiProviderKey: '' } }
                    : {}),
                }
              : {}),
          };
        }),
      deleteCustomAiProvider: (id) =>
        set((state) => ({
          customAiProviders: state.customAiProviders.filter((item) => item.id !== id),
          aiFailoverChain: state.aiFailoverChain.filter((k) => k !== id),
          ...(state.settings.translationAiProviderKey === id
            ? { settings: { ...state.settings, translationAiProviderKey: '' } }
            : {}),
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
          const merged: SearchProviderConfig = { ...state.searchConfigs[id], ...patch };
          const credTouched = patch.apiKey !== undefined || patch.endpoint !== undefined;
          const credsMissing = credTouched && !isSearchConfigComplete(id, merged);
          const nextConfig: SearchProviderConfig = credsMissing
            ? {
                ...merged,
                verified: undefined,
                verifiedAt: undefined,
                lastCheckMessage: undefined,
                lastCheckError: undefined,
              }
            : merged;
          return {
            searchConfigs: {
              ...state.searchConfigs,
              [id]: nextConfig,
            },
            ...(credsMissing
              ? { searchFailoverChain: state.searchFailoverChain.filter((k) => k !== id) }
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
        set((state) => {
          let credsMissing = false;
          const nextCustom = state.customSearchProviders.map((item) => {
            if (item.id !== id) return item;
            const nextEndpoint = patch.config?.endpoint ?? item.config.endpoint;
            const detectedBase =
              patch.config?.endpoint !== undefined && nextEndpoint.trim()
                ? detectKnownSearchBaseType(nextEndpoint)
                : null;
            const nextBaseType: ExternalSearchProviderId =
              patch.baseType ?? detectedBase ?? item.baseType;
            const merged: SearchProviderConfig = patch.config
              ? { ...item.config, ...patch.config }
              : item.config;
            const credTouched =
              patch.config?.apiKey !== undefined || patch.config?.endpoint !== undefined;
            if (credTouched && !isSearchConfigComplete(nextBaseType, merged)) {
              credsMissing = true;
            }
            const nextConfig: SearchProviderConfig = credsMissing
              ? {
                  ...merged,
                  verified: undefined,
                  verifiedAt: undefined,
                  lastCheckMessage: undefined,
                  lastCheckError: undefined,
                }
              : merged;
            return {
              ...item,
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              baseType: nextBaseType,
              config: nextConfig,
            };
          });
          return {
            customSearchProviders: nextCustom,
            ...(credsMissing
              ? { searchFailoverChain: state.searchFailoverChain.filter((k) => k !== id) }
              : {}),
          };
        }),
      deleteCustomSearchProvider: (id) =>
        set((state) => ({
          customSearchProviders: state.customSearchProviders.filter((item) => item.id !== id),
          searchFailoverChain: state.searchFailoverChain.filter((k) => k !== id),
        })),
      searchFailoverChain: [],
      setSearchFailoverChain: (chain) =>
        set(() => ({
          searchFailoverChain: Array.from(new Set(chain)),
        })),

      settings: {
        theme: 'system',
        autoStart: false,
        minimizeToTray: true,
        globalShortcut: 'CommandOrControl+Shift+R',
        screenCaptureShortcut: 'Alt+A',
        showFloatingPill: true,
        minimizeMainOnRecord: true,
        captureSystemAudio: true,
        captureMicAudio: true,
        liveSttEnabled: true,
        liveStreamingSttEnabled: true,
        filterFillerWords: true,
        liveRefinementEnabled: true,
        liveRefinementAudioEnabled: true,
        liveTranslateEnabled: false,
        sourceLanguage: 'auto',
        targetLanguage: 'zh-CN',
        summaryTargetLanguage: 'zh-CN',
        exportDirectory: '',
        sessionOnlyKeys: false,
        onboardingDismissed: false,
        updateCheckIntervalHours: 12,
        translationAiProviderKey: '',
        visionAiProviderKey: '',
        summaryThinkingEnabled: false,
        glossaryGroups: [],
        enabledGlossaryPresets: [],
        customGlossaryText: '',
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
          sessions: state.sessions.map((s) => {
            if (s.id !== sessionId) return s;
            const prev = s.segments;
            const last = prev[prev.length - 1];
            const nextSegments =
              !last || last.startMs <= segment.startMs
                ? [...prev, segment]
                : [...prev, segment].sort((a, b) => a.startMs - b.startMs);
            return {
              ...s,
              segments: nextSegments,
            };
          }),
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
                          userEdited: true,
                          ...(translation !== undefined ? { translation } : {}),
                        }
                      : seg,
                  ),
                }
              : s,
          ),
        })),
      applySegmentRefinement: (sessionId, operations, expectedTexts) =>
        set((state) => ({
          sessions: state.sessions.map((s) => {
            if (s.id !== sessionId || operations.length === 0) return s;
            let nextSegments = [...s.segments];
            for (const op of operations) {
              if (op.replaceIds.length === 0 || !op.text.trim()) continue;
              const idSet = new Set(op.replaceIds);
              const matchedIndices: number[] = [];
              let hasUserEdited = false;
              for (let i = 0; i < nextSegments.length; i++) {
                if (idSet.has(nextSegments[i].id)) {
                  if (nextSegments[i].userEdited) {
                    hasUserEdited = true;
                    break;
                  }
                  matchedIndices.push(i);
                }
              }
              if (hasUserEdited || matchedIndices.length !== op.replaceIds.length) {
                continue;
              }
              // 仅允许物理相邻切片合并，杜绝跨过中间插话导致说话顺序错乱
              const isContiguous = matchedIndices.every(
                (idx, pos) => pos === 0 || idx === matchedIndices[pos - 1] + 1,
              );
              if (!isContiguous) {
                continue;
              }
              const firstIdx = matchedIndices[0];
              const matched = matchedIndices.map((idx) => nextSegments[idx]);
              if (
                expectedTexts &&
                matched.some(
                  (m) =>
                    Object.prototype.hasOwnProperty.call(expectedTexts, m.id) &&
                    m.text !== expectedTexts[m.id],
                )
              ) {
                continue;
              }
              const anchor = matched[0];
              // 严禁跨说话人合并，若异常跨角色则跳过该条操作
              if (
                matched.some(
                  (m) => m.speakerId !== anchor.speakerId || m.speakerRole !== anchor.speakerRole,
                )
              ) {
                continue;
              }
              const maxEndMs = matched.reduce((acc, m) => Math.max(acc, m.endMs), anchor.endMs);
              const isMerge = matched.length > 1;
              const trimmedOpTranslation = op.translation?.trim();
              const mergedSeg: TranscriptSegment = {
                ...anchor,
                endMs: maxEndMs,
                text: op.text.trim(),
                ...(op.translation !== undefined
                  ? {
                      translation: trimmedOpTranslation || undefined,
                      pendingTranslation: false,
                    }
                  : isMerge
                    ? { translation: undefined }
                    : {}),
                refined: op.markRefined,
              };
              nextSegments = nextSegments.filter((seg, idx) => idx === firstIdx || !idSet.has(seg.id));
              const insertPos = nextSegments.findIndex((seg) => seg.id === anchor.id);
              if (insertPos !== -1) {
                nextSegments[insertPos] = mergedSeg;
              }
            }
            return { ...s, segments: nextSegments };
          }),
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
      setSegmentPendingTranslation: (sessionId, segmentId, pending) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  segments: s.segments.map((seg) =>
                    seg.id === segmentId ? { ...seg, pendingTranslation: pending } : seg,
                  ),
                }
              : s,
          ),
        })),
      clearSegmentPendingTranslation: (sessionId, segmentId, options) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  segments: s.segments.map((seg) =>
                    seg.id === segmentId
                      ? {
                          ...seg,
                          pendingTranslation: false,
                          ...(options?.clearTranslation ? { translation: undefined } : {}),
                        }
                      : seg,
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
      addSessionKeyframe: (sessionId, keyframe) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? { ...s, keyframes: [...(s.keyframes ?? []), keyframe] }
              : s,
          ),
        })),
      updateSessionKeyframe: (sessionId, keyframeId, patch) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  keyframes: (s.keyframes ?? []).map((kf) =>
                    kf.id === keyframeId ? { ...kf, ...patch } : kf,
                  ),
                }
              : s,
          ),
        })),
      deleteSessionKeyframe: (sessionId, keyframeId) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  keyframes: (s.keyframes ?? []).filter((kf) => kf.id !== keyframeId),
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
      storage: smartPersistStorage,
      migrate: (persistedState: unknown) => {
        if (!persistedState || typeof persistedState !== 'object') {
          return {};
        }
        return persistedState as Partial<AppState>;
      },
      partialize: (state) => partializeAppState(state),
      merge: (persistedState, currentState) => mergeHydratedAppState(persistedState, currentState),
    },
  ),
);
