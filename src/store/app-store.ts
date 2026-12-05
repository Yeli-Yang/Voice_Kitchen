import type {
  AiProviderConfig,
  AiProviderId,
  RecordingSession,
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
import { AI_PROVIDERS, DEFAULT_AI_PROVIDER, getAiProviderMeta, resolveAiAudioMultimodal } from '../config/ai-providers';
import { BUILTIN_TEMPLATES } from '../config/templates';
import { normalizeLanguageCode } from '../config/languages';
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

const SESSION_SECRETS_KEY = 'voice-kitchen-session-secrets-v1';

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  mode: 'auto',
  externalProvider: 'tavily',
  apiKey: '',
  endpoint: '',
  maxResults: 5,
};

function readSessionSecrets(): {
  stt?: Record<string, { apiKey?: string; apiSecret?: string }>;
  ai?: Record<string, { apiKey?: string }>;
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

function writeSessionSecrets(
  sttConfigs: Record<SttProviderId, SttProviderConfig>,
  aiConfigs: Record<AiProviderId, AiProviderConfig>,
  webSearchApiKey: string,
): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    const stt: Record<string, { apiKey: string; apiSecret: string }> = {};
    for (const [k, v] of Object.entries(sttConfigs)) {
      if (v.apiKey || v.apiSecret) {
        stt[k] = { apiKey: v.apiKey, apiSecret: v.apiSecret };
      }
    }
    const ai: Record<string, { apiKey: string }> = {};
    for (const [k, v] of Object.entries(aiConfigs)) {
      if (v.apiKey) {
        ai[k] = { apiKey: v.apiKey };
      }
    }
    window.sessionStorage.setItem(
      SESSION_SECRETS_KEY,
      JSON.stringify({ stt, ai, webSearchApiKey }),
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

function createInitialSttConfigs(): Record<SttProviderId, SttProviderConfig> {
  const result = {} as Record<SttProviderId, SttProviderConfig>;
  for (const provider of STT_PROVIDERS) {
    result[provider.id] = {
      enabled: provider.id === DEFAULT_STT_PROVIDER,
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
      endpoint: provider.defaultEndpoint ?? '',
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

export type ActiveNavTab = 'studio' | 'summary' | 'templates' | 'history' | 'settings' | 'mcp';
export type SettingsSubTab = 'stt' | 'ai' | 'system';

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

  aiEnabled: boolean;
  setAiEnabled: (enabled: boolean) => void;
  activeAiId: AiProviderId;
  setActiveAiId: (id: AiProviderId) => void;
  aiConfigs: Record<AiProviderId, AiProviderConfig>;
  updateAiConfig: (id: AiProviderId, patch: Partial<AiProviderConfig>) => void;

  settings: SystemSettings;
  updateSettings: (patch: Partial<SystemSettings>) => void;

  templates: SummaryTemplate[];
  templatesCustomized: boolean;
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
      activeSttId: DEFAULT_STT_PROVIDER,
      setActiveSttId: (activeSttId) => set({ activeSttId }),
      sttConfigs: createInitialSttConfigs(),
      updateSttConfig: (id, patch) =>
        set((state) => ({
          sttConfigs: {
            ...state.sttConfigs,
            [id]: { ...state.sttConfigs[id], ...patch },
          },
        })),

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
        sourceLanguage: 'zh-CN',
        targetLanguage: 'zh-CN',
        summaryTargetLanguage: 'zh-CN',
        exportDirectory: '',
        sessionOnlyKeys: false,
        onboardingDismissed: false,
        usingHeadphones: false,
        webSearch: DEFAULT_WEB_SEARCH_SETTINGS,
      },
      updateSettings: (patch) =>
        set((state) => ({
          settings: { ...state.settings, ...patch },
        })),

      templates: BUILTIN_TEMPLATES,
      templatesCustomized: false,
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
          return {
            templates: remaining,
            templatesCustomized: true,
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
          return {
            templates: remaining,
            templatesCustomized: true,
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
              sourceLanguage: normalizeLanguageCode(s.sourceLanguage, 'zh-CN'),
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
          writeSessionSecrets(
            state.sttConfigs,
            state.aiConfigs,
            state.settings.webSearch?.apiKey ?? '',
          );
        } else if (typeof window !== 'undefined' && window.sessionStorage) {
          try {
            window.sessionStorage.removeItem(SESSION_SECRETS_KEY);
          } catch {
            // ignore
          }
        }
        const sanitizedStt = stripSttCachedModels(state.sttConfigs);
        const sanitizedAi = stripCachedModels(state.aiConfigs);
        return {
          sttEnabled: state.sttEnabled,
          activeSttId: state.activeSttId,
          sttConfigs: useSessionOnly ? redactSttConfigs(sanitizedStt) : sanitizedStt,
          aiEnabled: state.aiEnabled,
          activeAiId: state.activeAiId,
          aiConfigs: useSessionOnly ? redactAiConfigs(sanitizedAi) : sanitizedAi,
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
          selectedTemplateId: state.selectedTemplateId,
        };
      },
      merge: (persistedState, currentState) => {
        const persisted = (persistedState as Partial<AppState>) ?? {};
        const templatesCustomized = Boolean(persisted.templatesCustomized);
        let mergedTemplates: SummaryTemplate[];
        if (templatesCustomized && Array.isArray(persisted.templates)) {
          mergedTemplates = persisted.templates;
        } else {
          const customTemplates = (persisted.templates ?? []).filter((t) => !t.isBuiltin);
          mergedTemplates = [...BUILTIN_TEMPLATES, ...customTemplates];
        }
        const validSelected = mergedTemplates.some((t) => t.id === persisted.selectedTemplateId)
          ? persisted.selectedTemplateId!
          : (mergedTemplates[0]?.id ?? '');

        const mergedSettings: SystemSettings = {
          ...currentState.settings,
          ...(persisted.settings ?? {}),
          sourceLanguage: normalizeLanguageCode(persisted.settings?.sourceLanguage, 'zh-CN'),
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
          for (const [k, a] of Object.entries(secrets.ai ?? {})) {
            const id = k as AiProviderId;
            if (mergedAiConfigs[id]) {
              mergedAiConfigs[id] = {
                ...mergedAiConfigs[id],
                apiKey: a.apiKey ?? mergedAiConfigs[id].apiKey,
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

        return {
          ...currentState,
          ...persisted,
          settings: mergedSettings,
          sttConfigs: mergedSttConfigs,
          aiConfigs: mergedAiConfigs,
          templates: mergedTemplates,
          templatesCustomized,
          selectedTemplateId: validSelected,
          // 会话与逐字稿改由磁盘 / IndexedDB 独立管理，不从 localStorage 膨胀读取
          sessions: currentState.sessions,
        };
      },
    },
  ),
);
