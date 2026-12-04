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
import { AI_PROVIDERS, DEFAULT_AI_PROVIDER, getAiProviderMeta } from '../config/ai-providers';
import { BUILTIN_TEMPLATES } from '../config/templates';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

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
      sttReady = Boolean(params.sttConfig.endpoint.trim());
    } else if (sttMeta.id === 'iflytek' || sttMeta.id === 'tencent') {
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

  const aiMultimodal = aiMeta.allowMultimodalToggle
    ? Boolean(params.aiConfig.supportsAudioMultimodalOverride)
    : aiMeta.supportsAudioMultimodal;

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
  upsertSession: (session: RecordingSession) => void;
  appendSegment: (sessionId: string, segment: TranscriptSegment) => void;
  updateSegmentTranslation: (sessionId: string, segmentId: string, translation: string) => void;
  updateSessionSummary: (sessionId: string, summaryMarkdown: string, templateId: string, mode: RecordingSession['summaryMode']) => void;
  renameSpeaker: (sessionId: string, speakerId: string, newName: string) => void;
  deleteSession: (sessionId: string) => void;

  recordingStatus: 'idle' | 'recording' | 'paused';
  setRecordingStatus: (status: 'idle' | 'recording' | 'paused') => void;
  recordingDurationMs: number;
  setRecordingDurationMs: (ms: number) => void;
  micLevel: number;
  sysLevel: number;
  setAudioLevels: (mic: number, sys: number) => void;
  pipelineMessage: string | null;
  pipelineError: string | null;
  setPipelineStatus: (message: string | null, error?: string | null) => void;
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
      upsertSession: (session) =>
        set((state) => {
          const exists = state.sessions.some((s) => s.id === session.id);
          return {
            sessions: exists
              ? state.sessions.map((s) => (s.id === session.id ? session : s))
              : [session, ...state.sessions],
          };
        }),
      appendSegment: (sessionId, segment) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId ? { ...s, segments: [...s.segments, segment] } : s,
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

      recordingStatus: 'idle',
      setRecordingStatus: (recordingStatus) => set({ recordingStatus }),
      recordingDurationMs: 0,
      setRecordingDurationMs: (recordingDurationMs) => set({ recordingDurationMs }),
      micLevel: 0,
      sysLevel: 0,
      setAudioLevels: (micLevel, sysLevel) => set({ micLevel, sysLevel }),
      pipelineMessage: null,
      pipelineError: null,
      setPipelineStatus: (pipelineMessage, pipelineError) =>
        set((state) => ({
          pipelineMessage,
          pipelineError: pipelineError === undefined ? state.pipelineError : pipelineError,
        })),
    }),
    {
      name: 'voice-kitchen-storage-v1',
      partialize: (state) => ({
        sttEnabled: state.sttEnabled,
        activeSttId: state.activeSttId,
        sttConfigs: state.sttConfigs,
        aiEnabled: state.aiEnabled,
        activeAiId: state.activeAiId,
        aiConfigs: state.aiConfigs,
        settings: state.settings,
        templates: state.templates,
        selectedTemplateId: state.selectedTemplateId,
        sessions: state.sessions,
      }),
      merge: (persistedState, currentState) => {
        const persisted = (persistedState as Partial<AppState>) ?? {};
        const customTemplates = (persisted.templates ?? []).filter((t) => !t.isBuiltin);
        const mergedTemplates = [...BUILTIN_TEMPLATES, ...customTemplates];
        const validSelected = mergedTemplates.some((t) => t.id === persisted.selectedTemplateId)
          ? persisted.selectedTemplateId!
          : BUILTIN_TEMPLATES[0].id;

        const mergedSttConfigs = { ...currentState.sttConfigs, ...(persisted.sttConfigs ?? {}) };
        if (mergedSttConfigs['azure-china']?.endpoint === 'https://chinaeast2.stt.speech.azure.cn') {
          mergedSttConfigs['azure-china'] = { ...mergedSttConfigs['azure-china'], endpoint: '' };
        }
        if (mergedSttConfigs['azure-global']?.endpoint === 'https://eastus.stt.speech.microsoft.com') {
          mergedSttConfigs['azure-global'] = { ...mergedSttConfigs['azure-global'], endpoint: '' };
        }

        return {
          ...currentState,
          ...persisted,
          sttConfigs: mergedSttConfigs,
          templates: mergedTemplates,
          selectedTemplateId: validSelected,
        };
      },
    },
  ),
);
