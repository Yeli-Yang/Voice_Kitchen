import { create } from 'zustand';

export type RecordingStatus = 'idle' | 'recording' | 'paused';

interface RuntimeState {
  recordingStatus: RecordingStatus;
  setRecordingStatus: (status: RecordingStatus) => void;
  recordingDurationMs: number;
  setRecordingDurationMs: (ms: number) => void;
  micLevel: number;
  sysLevel: number;
  setAudioLevels: (micLevel: number, sysLevel: number) => void;
  pipelineMessage: string | null;
  pipelineError: string | null;
  setPipelineStatus: (message: string | null, error?: string | null) => void;
  resetRuntime: () => void;
}

/**
 * 非持久化高频运行时状态 Store：承载 20fps 波形电平、计时器与流水线提示，避免触发 localStorage 序列化。
 */
export const useRuntimeStore = create<RuntimeState>()((set) => ({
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
  resetRuntime: () =>
    set({
      recordingStatus: 'idle',
      recordingDurationMs: 0,
      micLevel: 0,
      sysLevel: 0,
      pipelineMessage: null,
    }),
}));
