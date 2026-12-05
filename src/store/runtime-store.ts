import { create } from 'zustand';
import type { SupportedLanguageCode } from '../types/domain';

export type RecordingStatus = 'idle' | 'starting' | 'recording' | 'paused';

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
  pipelineMessage: string | null;
  pipelineError: string | null;
  setPipelineStatus: (message: string | null, error?: string | null) => void;
  retranscribingSessionId: string | null;
  setRetranscribingSessionId: (sessionId: string | null) => void;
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
  pipelineMessage: null,
  pipelineError: null,
  setPipelineStatus: (pipelineMessage, pipelineError) =>
    set((state) => ({
      pipelineMessage,
      pipelineError: pipelineError === undefined ? state.pipelineError : pipelineError,
    })),
  retranscribingSessionId: null,
  setRetranscribingSessionId: (retranscribingSessionId) => set({ retranscribingSessionId }),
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
  resetRuntime: () =>
    set({
      recordingStatus: 'idle',
      recordingSessionId: null,
      recordingDurationMs: 0,
      micLevel: 0,
      sysLevel: 0,
      pipelineMessage: null,
    }),
}));
