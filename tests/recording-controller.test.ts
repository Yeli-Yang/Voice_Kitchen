import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../src/store/app-store';
import { useRuntimeStore } from '../src/store/runtime-store';

const mocks = vi.hoisted(() => ({
  bridge: {
    isDesktop: true,
    saveSessionData: vi.fn().mockResolvedValue(undefined),
    deleteSessionData: vi.fn().mockResolvedValue(undefined),
    setOverlayVisible: vi.fn().mockResolvedValue(undefined),
    minimizeMainWindow: vi.fn().mockResolvedValue(undefined),
    startCapture: vi.fn().mockResolvedValue(undefined),
    pauseCapture: vi.fn().mockResolvedValue(undefined),
    resumeCapture: vi.fn().mockResolvedValue(undefined),
    stopCapture: vi.fn().mockResolvedValue({ durationMs: 4200, wavSizeBytes: 1024 }),
    readSessionLiveQueue: vi.fn().mockResolvedValue([]),
    readSessionSummary: vi.fn().mockResolvedValue(null),
  },
  flushLiveRefinement: vi.fn().mockResolvedValue(undefined),
  clearLiveRefinement: vi.fn(),
  translateTextStreamWithAi: vi.fn(),
}));

vi.mock('../src/services/platform', () => ({
  getPlatformBridge: () => mocks.bridge,
}));

vi.mock('../src/services/recording/live-refiner', () => ({
  clearLiveRefinement: mocks.clearLiveRefinement,
  flushLiveRefinement: mocks.flushLiveRefinement,
  hasAudioMultimodalRefiner: () => false,
  scheduleLiveRefinement: vi.fn(),
}));

vi.mock('../src/services/ai/ai-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/ai/ai-client')>();
  return {
    ...actual,
    translateTextStreamWithAi: mocks.translateTextStreamWithAi,
  };
});

import {
  pauseRecordingSession,
  retranslateEditedSegment,
  resumeRecordingSession,
  startRecordingSession,
  stopRecordingSession,
  waitForSessionFinalization,
} from '../src/services/recording-controller';

describe('recording-controller lifecycle & retranslation regression guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.bridge.pauseCapture.mockResolvedValue(undefined);
    mocks.bridge.resumeCapture.mockResolvedValue(undefined);
    mocks.bridge.stopCapture.mockResolvedValue({ durationMs: 4200, wavSizeBytes: 1024 });
    mocks.bridge.startCapture.mockResolvedValue(undefined);
    mocks.flushLiveRefinement.mockResolvedValue(undefined);

    const state = useAppStore.getState();
    useAppStore.setState({
      sessions: [],
      activeSessionId: null,
      aiEnabled: true,
      aiFailoverChain: ['deepseek'],
      aiConfigs: {
        ...state.aiConfigs,
        deepseek: {
          ...state.aiConfigs.deepseek,
          apiKey: 'test-key',
          model: 'deepseek-chat',
        },
      },
      settings: {
        ...state.settings,
        liveSttEnabled: false,
        liveTranslateEnabled: true,
        showFloatingPill: false,
        sourceLanguage: 'en-US',
        targetLanguage: 'zh-CN',
      },
    });
    useRuntimeStore.setState({
      recordingStatus: 'idle',
      recordingSessionId: null,
      recordingDurationMs: 0,
      micLevel: 0,
      sysLevel: 0,
      pipelineMessage: null,
      pipelineError: null,
    });
  });

  afterEach(async () => {
    if (useRuntimeStore.getState().recordingStatus !== 'idle') {
      await stopRecordingSession();
    }
    await waitForSessionFinalization();
  });

  it('[P1-8] propagates pauseCapture error without moving status to paused', async () => {
    await startRecordingSession();
    expect(useRuntimeStore.getState().recordingStatus).toBe('recording');

    mocks.bridge.pauseCapture.mockRejectedValueOnce(new Error('device busy'));
    await expect(pauseRecordingSession()).rejects.toThrow('device busy');

    expect(useRuntimeStore.getState().recordingStatus).toBe('recording');
    expect(mocks.flushLiveRefinement).not.toHaveBeenCalled();
  });

  it('[P1-8] serializes concurrent pause calls and prevents stale pause from overwriting idle on stop', async () => {
    await startRecordingSession();

    let resolvePause!: () => void;
    mocks.bridge.pauseCapture.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePause = resolve;
        }),
    );

    const p1 = pauseRecordingSession();
    const p2 = pauseRecordingSession();
    expect(mocks.bridge.pauseCapture).toHaveBeenCalledTimes(1);

    await stopRecordingSession();
    expect(useRuntimeStore.getState().recordingStatus).toBe('idle');

    resolvePause();
    await Promise.all([p1, p2]);

    expect(useRuntimeStore.getState().recordingStatus).toBe('idle');
  });

  it('[P1-8] prevents stale resume from overwriting idle when stop finishes concurrently', async () => {
    await startRecordingSession();
    await pauseRecordingSession();
    expect(useRuntimeStore.getState().recordingStatus).toBe('paused');

    let resolveResume!: () => void;
    mocks.bridge.resumeCapture.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveResume = resolve;
        }),
    );

    const r1 = resumeRecordingSession();
    const r2 = resumeRecordingSession();
    expect(mocks.bridge.resumeCapture).toHaveBeenCalledTimes(1);

    await stopRecordingSession();
    expect(useRuntimeStore.getState().recordingStatus).toBe('idle');

    resolveResume();
    await Promise.all([r1, r2]);

    expect(useRuntimeStore.getState().recordingStatus).toBe('idle');
  });

  it('[P1-7 & P1-5] drains tail retranslation jobs enqueued during flushLiveRefinement and clears echoed translation', async () => {
    await startRecordingSession();
    const sessionId = useRuntimeStore.getState().recordingSessionId!;

    useAppStore.getState().appendSegment(sessionId, {
      id: 'tail-1',
      speakerId: 'remote',
      speakerLabel: '对方',
      speakerRole: 'remote',
      startMs: 1000,
      endMs: 2000,
      text: 'Hello world',
      translation: '旧译文',
      pendingTranslation: false,
    });
    useAppStore.getState().appendSegment(sessionId, {
      id: 'tail-echo',
      speakerId: 'remote',
      speakerLabel: '对方',
      speakerRole: 'remote',
      startMs: 2500,
      endMs: 3500,
      text: 'Same text echo',
      translation: 'Same text echo',
      pendingTranslation: false,
    });

    let retranslateFinished = false;
    mocks.translateTextStreamWithAi.mockImplementation(
      async (
        _ctx: unknown,
        text: string,
        _src: unknown,
        _tgt: unknown,
        _recent: unknown,
        _glossary: unknown,
        onPartial?: (p: string) => void,
      ) => {
        await new Promise((r) => setTimeout(r, 30));
        if (text === 'Same text echo') {
          onPartial?.('Same text');
          return 'Same text echo';
        }
        onPartial?.('你好世界');
        retranslateFinished = true;
        return '你好世界';
      },
    );

    mocks.flushLiveRefinement.mockImplementationOnce(async (sid: string, _onPersist, onRetranslate) => {
      onRetranslate?.(sid, [
        { segmentId: 'tail-1', text: 'Hello world', startMs: 1000 },
        { segmentId: 'tail-echo', text: 'Same text echo', startMs: 2500 },
      ]);
    });

    await stopRecordingSession();

    // 停录后立刻切换为 idle，不阻塞按钮等待后台精修与翻译
    expect(useRuntimeStore.getState().recordingStatus).toBe('idle');
    await waitForSessionFinalization(sessionId);

    expect(retranslateFinished).toBe(true);
    expect(useRuntimeStore.getState().finalizingSessionIds).not.toContain(sessionId);
    const finalSegs = useAppStore.getState().sessions.find((s) => s.id === sessionId)!.segments;
    expect(finalSegs.find((s) => s.id === 'tail-1')?.translation).toBe('你好世界');
    expect(finalSegs.find((s) => s.id === 'tail-echo')?.translation).toBeUndefined();
    expect(finalSegs.find((s) => s.id === 'tail-echo')?.pendingTranslation).toBe(false);
  });

  it('re-translates a manually edited segment after recording stops', async () => {
    await startRecordingSession();
    const sessionId = useRuntimeStore.getState().recordingSessionId!;
    useAppStore.getState().appendSegment(sessionId, {
      id: 'edit-1',
      speakerId: 'remote',
      speakerLabel: '对方',
      speakerRole: 'remote',
      startMs: 1000,
      endMs: 2000,
      text: 'Wrong transcript',
      translation: '错误译文',
      pendingTranslation: false,
    });
    await stopRecordingSession();
    await waitForSessionFinalization(sessionId);

    mocks.translateTextStreamWithAi.mockImplementationOnce(async () => '更新后的正确译文');
    useAppStore.getState().updateSegmentText(sessionId, 'edit-1', 'Updated transcript', '错误译文');
    const queued = retranslateEditedSegment(sessionId, 'edit-1', { hadPreviousTranslation: true });
    expect(queued).toBe(true);

    await vi.waitFor(() => {
      const seg = useAppStore
        .getState()
        .sessions.find((s) => s.id === sessionId)
        ?.segments.find((item) => item.id === 'edit-1');
      expect(seg?.translation).toBe('更新后的正确译文');
      expect(seg?.pendingTranslation).toBe(false);
    });
  });

  it('dismisses previous recording screenshot assistant card and toast when starting a new recording', async () => {
    const curSettings = useAppStore.getState().settings;
    useAppStore.setState({
      settings: {
        ...curSettings,
        showFloatingPill: true,
      },
    });
    useRuntimeStore.getState().setScreenAssistant({
      visible: true,
      collapsed: false,
      status: 'done',
      keyframeId: 'kf-old-1',
      keyframeIndex: 1,
      sessionId: 'rec-previous-session',
      timestampMs: 12_000,
      imagePreviewUrl: 'data:image/jpeg;base64,/9j/old==',
      analysisText: '上次录音的截图分析',
      caption: '旧截图',
      error: null,
    });
    useRuntimeStore.getState().setScreenToast('旧提示');

    await startRecordingSession();

    const rt = useRuntimeStore.getState();
    expect(rt.screenAssistant.visible).toBe(false);
    expect(rt.screenAssistant.keyframeId).toBeNull();
    expect(rt.screenAssistant.imagePreviewUrl).toBeNull();
    expect(rt.screenToast).toBeNull();
    expect(mocks.bridge.setOverlayVisible).toHaveBeenCalledWith(true, false, 96);
  });
});
