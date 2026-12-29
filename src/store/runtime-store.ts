import { create } from 'zustand';
import type { SupportedLanguageCode } from '../types/domain';
import type { UpdateInfo, UpdateProgress } from '../services/updater';

export type RecordingStatus = 'idle' | 'starting' | 'recording' | 'paused';

export interface InterimSegment {
  channel: 'mic' | 'sys';
  speakerId: string;
  speakerLabel: string;
  speakerRole: 'me' | 'remote';
  startMs: number;
  text: string;
  translation?: string;
  updatedAt: number;
}

export interface ScreenAssistantState {
  visible: boolean;
  collapsed: boolean;
  status: 'idle' | 'capturing' | 'analyzing' | 'done' | 'error';
  keyframeId: string | null;
  keyframeIndex: number;
  sessionId: string | null;
  timestampMs: number;
  imagePreviewUrl: string | null;
  transcriptSnippet: string;
  analysisText: string;
  caption: string;
  error: string | null;
}

export const INITIAL_SCREEN_ASSISTANT_STATE: ScreenAssistantState = {
  visible: false,
  collapsed: false,
  status: 'idle',
  keyframeId: null,
  keyframeIndex: 0,
  sessionId: null,
  timestampMs: 0,
  imagePreviewUrl: null,
  transcriptSnippet: '',
  analysisText: '',
  caption: '',
  error: null,
};

export interface WebSnipRequest {
  screenshotDataUrl: string;
  width: number;
  height: number;
  resolve: (rect: { x: number; y: number; width: number; height: number } | null) => void;
}

interface RuntimeState {
  recordingStatus: RecordingStatus;
  setRecordingStatus: (status: RecordingStatus) => void;
  recordingSessionId: string | null;
  setRecordingSessionId: (sessionId: string | null) => void;
  recordingDurationMs: number;
  setRecordingDurationMs: (ms: number) => void;
  micLevel: number;
  sysLevel: number;
  setAudioLevels: (micLevel: number, sysLevel: number) => void;
  interimSegments: Partial<Record<'mic' | 'sys', InterimSegment>>;
  setInterimSegment: (channel: 'mic' | 'sys', item: InterimSegment | null) => void;
  clearAllInterimSegments: () => void;
  /** 流式翻译草稿缓存（key = `${sessionId}:${segmentId}`），避免 50Hz 高频复制长会话 segments 数组 */
  streamingTranslations: Record<string, string>;
  setStreamingTranslation: (sessionId: string, segmentId: string, translation: string) => void;
  clearStreamingTranslation: (sessionId: string, segmentId: string) => void;
  clearSessionStreamingTranslations: (sessionId: string) => void;
  pipelineMessage: string | null;
  pipelineError: string | null;
  setPipelineStatus: (message: string | null, error?: string | null) => void;
  retranscribingSessionId: string | null;
  setRetranscribingSessionId: (sessionId: string | null) => void;
  finalizingSessionIds: string[];
  addFinalizingSession: (sessionId: string) => void;
  removeFinalizingSession: (sessionId: string) => void;
  importingAudio: boolean;
  setImportingAudio: (importing: boolean) => void;
  summarizingSessionId: string | null;
  summarizingTemplateId: string | null;
  summarizingTargetLanguage: SupportedLanguageCode | null;
  summarizingWebSearch: boolean;
  summarizingError: string | null;
  setSummarizingState: (patch: {
    sessionId: string | null;
    templateId?: string | null;
    targetLanguage?: SupportedLanguageCode | null;
    webSearch?: boolean;
    error?: string | null;
  }) => void;
  updateInfo: UpdateInfo | null;
  updateChecking: boolean;
  updateLastCheckedAt: number | null;
  updateError: string | null;
  updateApplying: boolean;
  updateProgress: UpdateProgress | null;
  setUpdateState: (patch: {
    updateInfo?: UpdateInfo | null;
    updateChecking?: boolean;
    updateLastCheckedAt?: number | null;
    updateError?: string | null;
    updateApplying?: boolean;
    updateProgress?: UpdateProgress | null;
  }) => void;
  screenAssistant: ScreenAssistantState;
  screenToast: string | null;
  overlayExpanded: boolean;
  setOverlayExpanded: (expanded: boolean) => void;
  setScreenAssistant: (patch: Partial<ScreenAssistantState>) => void;
  dismissScreenAssistant: () => void;
  toggleScreenAssistantCollapsed: () => void;
  setScreenToast: (message: string | null) => void;
  webSnipCapturing: boolean;
  setWebSnipCapturing: (capturing: boolean) => void;
  webPipActive: boolean;
  setWebPipActive: (active: boolean) => void;
  webSnipRequest: WebSnipRequest | null;
  setWebSnipRequest: (req: WebSnipRequest | null) => void;
  resetRuntime: () => void;
}

/**
 * 非持久化高频运行时状态 Store：承载 20fps 波形电平、正在录制的会话 ID、正在执行总结的会话与流水线提示，避免触发持久化序列化。
 */
export const useRuntimeStore = create<RuntimeState>()((set) => ({
  recordingStatus: 'idle',
  setRecordingStatus: (recordingStatus) => set({ recordingStatus }),
  recordingSessionId: null,
  setRecordingSessionId: (recordingSessionId) => set({ recordingSessionId }),
  recordingDurationMs: 0,
  setRecordingDurationMs: (recordingDurationMs) => set({ recordingDurationMs }),
  micLevel: 0,
  sysLevel: 0,
  setAudioLevels: (micLevel, sysLevel) => set({ micLevel, sysLevel }),
  interimSegments: {},
  setInterimSegment: (channel, item) =>
    set((state) => {
      const next = { ...state.interimSegments };
      if (!item || !item.text.trim()) {
        delete next[channel];
      } else {
        next[channel] = item;
      }
      return { interimSegments: next };
    }),
  clearAllInterimSegments: () => set({ interimSegments: {} }),
  streamingTranslations: {},
  setStreamingTranslation: (sessionId, segmentId, translation) =>
    set((state) => {
      const key = `${sessionId}:${segmentId}`;
      if (state.streamingTranslations[key] === translation) return state;
      return {
        streamingTranslations: {
          ...state.streamingTranslations,
          [key]: translation,
        },
      };
    }),
  clearStreamingTranslation: (sessionId, segmentId) =>
    set((state) => {
      const key = `${sessionId}:${segmentId}`;
      if (!(key in state.streamingTranslations)) return state;
      const next = { ...state.streamingTranslations };
      delete next[key];
      return { streamingTranslations: next };
    }),
  clearSessionStreamingTranslations: (sessionId) =>
    set((state) => {
      const prefix = `${sessionId}:`;
      let changed = false;
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(state.streamingTranslations)) {
        if (k.startsWith(prefix)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? { streamingTranslations: next } : state;
    }),
  pipelineMessage: null,
  pipelineError: null,
  setPipelineStatus: (pipelineMessage, pipelineError) =>
    set((state) => ({
      pipelineMessage,
      pipelineError: pipelineError === undefined ? state.pipelineError : pipelineError,
    })),
  retranscribingSessionId: null,
  setRetranscribingSessionId: (retranscribingSessionId) => set({ retranscribingSessionId }),
  finalizingSessionIds: [],
  addFinalizingSession: (sessionId) =>
    set((state) => ({
      finalizingSessionIds: state.finalizingSessionIds.includes(sessionId)
        ? state.finalizingSessionIds
        : [...state.finalizingSessionIds, sessionId],
    })),
  removeFinalizingSession: (sessionId) =>
    set((state) => ({
      finalizingSessionIds: state.finalizingSessionIds.filter((id) => id !== sessionId),
    })),
  importingAudio: false,
  setImportingAudio: (importingAudio) => set({ importingAudio }),
  summarizingSessionId: null,
  summarizingTemplateId: null,
  summarizingTargetLanguage: null,
  summarizingWebSearch: false,
  summarizingError: null,
  setSummarizingState: (patch) =>
    set((state) => ({
      summarizingSessionId: patch.sessionId,
      summarizingTemplateId:
        patch.templateId === undefined
          ? patch.sessionId === null
            ? null
            : state.summarizingTemplateId
          : patch.templateId,
      summarizingTargetLanguage:
        patch.targetLanguage === undefined
          ? patch.sessionId === null
            ? null
            : state.summarizingTargetLanguage
          : patch.targetLanguage,
      summarizingWebSearch:
        patch.webSearch === undefined
          ? patch.sessionId === null
            ? false
            : state.summarizingWebSearch
          : patch.webSearch,
      summarizingError: patch.error === undefined ? state.summarizingError : patch.error,
    })),
  updateInfo: null,
  updateChecking: false,
  updateLastCheckedAt: null,
  updateError: null,
  updateApplying: false,
  updateProgress: null,
  setUpdateState: (patch) => set((state) => ({ ...state, ...patch })),
  screenAssistant: { ...INITIAL_SCREEN_ASSISTANT_STATE },
  screenToast: null,
  overlayExpanded: false,
  setOverlayExpanded: (overlayExpanded) => set({ overlayExpanded }),
  setScreenAssistant: (patch) =>
    set((state) => ({
      screenAssistant: { ...state.screenAssistant, ...patch },
    })),
  dismissScreenAssistant: () =>
    set({
      screenAssistant: { ...INITIAL_SCREEN_ASSISTANT_STATE },
    }),
  toggleScreenAssistantCollapsed: () =>
    set((state) => ({
      screenAssistant: {
        ...state.screenAssistant,
        collapsed: !state.screenAssistant.collapsed,
      },
    })),
  setScreenToast: (screenToast) => set({ screenToast }),
  webSnipCapturing: false,
  setWebSnipCapturing: (webSnipCapturing) => set({ webSnipCapturing }),
  webPipActive: false,
  setWebPipActive: (webPipActive) => set({ webPipActive }),
  webSnipRequest: null,
  setWebSnipRequest: (webSnipRequest) => set({ webSnipRequest }),
  resetRuntime: () =>
    set({
      recordingStatus: 'idle',
      recordingSessionId: null,
      recordingDurationMs: 0,
      micLevel: 0,
      sysLevel: 0,
      interimSegments: {},
      streamingTranslations: {},
      finalizingSessionIds: [],
      importingAudio: false,
      pipelineMessage: null,
      screenAssistant: { ...INITIAL_SCREEN_ASSISTANT_STATE },
      screenToast: null,
      webSnipCapturing: false,
      webSnipRequest: null,
    }),
}));
