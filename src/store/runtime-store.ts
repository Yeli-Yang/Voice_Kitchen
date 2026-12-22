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
  resetRuntime: () =>
    set({
      recordingStatus: 'idle',
      recordingSessionId: null,
      recordingDurationMs: 0,
      micLevel: 0,
      sysLevel: 0,
      interimSegments: {},
      finalizingSessionIds: [],
      importingAudio: false,
      pipelineMessage: null,
    }),
}));
