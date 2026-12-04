import type {
  AiProviderConfig,
  AiProviderId,
  RecordingSession,
  SttProviderConfig,
  SttProviderId,
  SummaryTemplate,
  SystemCapabilities,
  SystemSettings,
  TranscriptSegment,
} from '../types/domain';
import { DEFAULT_STT_PROVIDER, STT_PROVIDERS, getSttProviderMeta } from '../config/stt-providers';
import { AI_PROVIDERS, DEFAULT_AI_PROVIDER, getAiProviderMeta, resolveAiAudioMultimodal } from '../config/ai-providers';
import { BUILTIN_TEMPLATES } from '../config/templates';
import { isTauriEnvironment } from '../services/platform/platform-bridge';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

const SESSION_SECRETS_KEY = 'voice-kitchen-session-secrets-v1';

function readSessionSecrets(): {
  stt?: Record<string, { apiKey?: string; apiSecret?: string }>;
  ai?: Record<string, { apiKey?: string }>;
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
    window.sessionStorage.setItem(SESSION_SECRETS_KEY, JSON.stringify({ stt, ai }));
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
      model: provider.defaultModel ?? '',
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
      model: provider.defaultModel,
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
  if (params.sttEnabled) {
    if (sttMeta.id === 'local-whisper' || sttMeta.id === 'faster-whisper') {
      sttReady = params.isDesktop || Boolean(params.sttConfig.endpoint.trim());
    } else if (sttMeta.id === 'local-command') {
      sttReady = params.isDesktop && Boolean(params.sttConfig.command.trim());
    } else if (sttMeta.id === 'custom-api') {
      const ep = params.sttConfig.endpoint.trim();
      sttReady = Boolean(ep) && ep !== 'https://your-stt-endpoint/v1/audio/transcriptions';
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
      sttReady = Boolean(params.sttConfig.apiKey.trim());
    }
  }

  let aiReady = false;
  const claudeMcpEnabled = params.aiEnabled && params.activeAiId === 'claude-code-mcp';
  if (params.aiEnabled) {
    if (aiMeta.id === 'ollama' || aiMeta.id === 'claude-code-mcp') {
      aiReady = true;
    } else if (aiMeta.id === 'custom-openai' || aiMeta.id === 'custom-claude') {
      aiReady = Boolean(params.aiConfig.endpoint.trim() && params.aiConfig.apiKey.trim());
    } else {
      aiReady = Boolean(params.aiConfig.apiKey.trim());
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

export type ActiveNavTab = 'studio' | 'summary' | 'history' | 'settings' | 'mcp';

interface AppState {
  activeTab: ActiveNavTab;
  setActiveTab: (tab: ActiveNavTab) => void;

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
  selectedTemplateId: string;
  setSelectedTemplateId: (id: string) => void;
  addCustomTemplate: (tpl: Omit<SummaryTemplate, 'id' | 'isBuiltin'>) => void;
  updateCustomTemplate: (id: string, patch: Partial<SummaryTemplate>) => void;
  deleteCustomTemplate: (id: string) => void;

  sessions: RecordingSession[];
  activeSessionId: string | null;
  setActiveSessionId: (id: string | null) => void;
  setSessions: (sessions: RecordingSession[]) => void;
  upsertSession: (session: RecordingSession) => void;
  renameSession: (sessionId: string, title: string) => void;
  replaceSessionSegments: (sessionId: string, segments: TranscriptSegment[]) => void;
  appendSegment: (sessionId: string, segment: TranscriptSegment) => void;
  updateSegmentText: (sessionId: string, segmentId: string, text: string, translation?: string) => void;
  updateSegmentTranslation: (sessionId: string, segmentId: string, translation: string) => void;
  updateSessionSummary: (sessionId: string, summaryMarkdown: string, templateId: string, mode: RecordingSession['summaryMode']) => void;
  renameSpeaker: (sessionId: string, speakerId: string, newName: string) => void;
  deleteSession: (sessionId: string) => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      activeTab: 'studio',
      setActiveTab: (activeTab) => set({ activeTab }),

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
        liveTranslateEnabled: false,
        sourceLanguage: 'zh-CN',
        targetLanguage: 'en-US',
        exportDirectory: '',
        sessionOnlyKeys: false,
        onboardingDismissed: false,
      },
      updateSettings: (patch) =>
        set((state) => ({
          settings: { ...state.settings, ...patch },
        })),

      templates: BUILTIN_TEMPLATES,
      selectedTemplateId: BUILTIN_TEMPLATES[0].id,
      setSelectedTemplateId: (selectedTemplateId) => set({ selectedTemplateId }),
      addCustomTemplate: (tpl) =>
        set((state) => ({
          templates: [
            ...state.templates,
            {
              ...tpl,
              id: `custom-${Date.now()}`,
              isBuiltin: false,
            },
          ],
        })),
      updateCustomTemplate: (id, patch) =>
        set((state) => ({
          templates: state.templates.map((item) =>
            item.id === id && !item.isBuiltin ? { ...item, ...patch } : item,
          ),
        })),
      deleteCustomTemplate: (id) =>
        set((state) => ({
          templates: state.templates.filter((item) => item.id !== id || item.isBuiltin),
          selectedTemplateId: state.selectedTemplateId === id ? BUILTIN_TEMPLATES[0].id : state.selectedTemplateId,
        })),

      sessions: [],
      activeSessionId: null,
      setActiveSessionId: (activeSessionId) => set({ activeSessionId }),
      setSessions: (incoming) =>
        set((state) => {
          const map = new Map<string, RecordingSession>();
          for (const s of incoming) map.set(s.id, s);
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
            s.id === sessionId ? { ...s, title: title.trim() || s.title } : s,
          ),
        })),
      replaceSessionSegments: (sessionId, segments) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? { ...s, segments: [...segments].sort((a, b) => a.startMs - b.startMs) }
              : s,
          ),
        })),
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
      updateSessionSummary: (sessionId, summaryMarkdown, templateId, mode) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? { ...s, summaryMarkdown, summaryTemplateId: templateId, summaryMode: mode }
              : s,
          ),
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
      deleteSession: (sessionId) =>
        set((state) => ({
          sessions: state.sessions.filter((s) => s.id !== sessionId),
          activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId,
        })),
    }),
    {
      name: 'voice-kitchen-storage-v1',
      version: 2,
      partialize: (state) => {
        const useSessionOnly = !isTauriEnvironment() && Boolean(state.settings.sessionOnlyKeys);
        if (useSessionOnly) {
          writeSessionSecrets(state.sttConfigs, state.aiConfigs);
        } else if (typeof window !== 'undefined' && window.sessionStorage) {
          try {
            window.sessionStorage.removeItem(SESSION_SECRETS_KEY);
          } catch {
            // ignore
          }
        }
        return {
          sttEnabled: state.sttEnabled,
          activeSttId: state.activeSttId,
          sttConfigs: useSessionOnly ? redactSttConfigs(state.sttConfigs) : state.sttConfigs,
          aiEnabled: state.aiEnabled,
          activeAiId: state.activeAiId,
          aiConfigs: useSessionOnly ? redactAiConfigs(state.aiConfigs) : state.aiConfigs,
          settings: state.settings,
          templates: state.templates,
          selectedTemplateId: state.selectedTemplateId,
        };
      },
      merge: (persistedState, currentState) => {
        const persisted = (persistedState as Partial<AppState>) ?? {};
        const customTemplates = (persisted.templates ?? []).filter((t) => !t.isBuiltin);
        const mergedTemplates = [...BUILTIN_TEMPLATES, ...customTemplates];
        const validSelected = mergedTemplates.some((t) => t.id === persisted.selectedTemplateId)
          ? persisted.selectedTemplateId!
          : BUILTIN_TEMPLATES[0].id;

        const mergedSettings: SystemSettings = {
          ...currentState.settings,
          ...(persisted.settings ?? {}),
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
        }

        return {
          ...currentState,
          ...persisted,
          settings: mergedSettings,
          sttConfigs: mergedSttConfigs,
          aiConfigs: mergedAiConfigs,
          templates: mergedTemplates,
          selectedTemplateId: validSelected,
          // 会话与逐字稿改由磁盘 / IndexedDB 独立管理，不从 localStorage 膨胀读取
          sessions: currentState.sessions,
        };
      },
    },
  ),
);
