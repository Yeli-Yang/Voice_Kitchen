import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecordingSession, TranscriptSegment } from '../src/types/domain';
import { useAppStore } from '../src/store/app-store';

const mocks = vi.hoisted(() => ({
  refineTranscriptWindow: vi.fn(),
  getPlatformBridge: vi.fn(),
}));

vi.mock('../src/services/ai/transcript-refiner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/ai/transcript-refiner')>();
  return {
    ...actual,
    refineTranscriptWindow: mocks.refineTranscriptWindow,
  };
});

vi.mock('../src/services/platform', () => ({
  getPlatformBridge: mocks.getPlatformBridge,
}));

import {
  clearLiveRefinement,
  flushLiveRefinement,
  scheduleLiveRefinement,
} from '../src/services/recording/live-refiner';

function makeSegment(id: string, text: string, overrides?: Partial<TranscriptSegment>): TranscriptSegment {
  return {
    id,
    speakerId: 'remote',
    speakerLabel: '对方',
    speakerRole: 'remote',
    startMs: 0,
    endMs: 1000,
    text,
    ...overrides,
  };
}

function seedSession(sessionId: string, segments: TranscriptSegment[]): void {
  const state = useAppStore.getState();
  const session: RecordingSession = {
    id: sessionId,
    title: 'Test Session',
    createdAt: Date.now(),
    durationMs: 10_000,
    sourceLanguage: 'auto',
    targetLanguage: 'zh-CN',
    sampleRate: 16000,
    channels: 2,
    hasSystemAudio: true,
    hasMicAudio: true,
    segments,
    speakerNames: { me: '我方', remote: '对方' },
  };
  useAppStore.setState({
    aiEnabled: true,
    aiFailoverChain: ['deepseek'],
    aiConfigs: {
      ...state.aiConfigs,
      deepseek: {
        ...state.aiConfigs.deepseek,
        enabled: true,
        apiKey: 'test-key',
        model: 'deepseek-chat',
      },
    },
    settings: {
      ...state.settings,
      liveRefinementEnabled: true,
      liveRefinementAudioEnabled: false,
      liveTranslateEnabled: true,
      sourceLanguage: 'en-US',
      targetLanguage: 'zh-CN',
    },
    sessions: [session],
    activeSessionId: sessionId,
  });
}

describe('live-refiner & app-store regression guards', () => {
  const sessionId = 'rec-live-refiner-regression';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPlatformBridge.mockReturnValue({ isDesktop: true });
    clearLiveRefinement(sessionId);
  });

  afterEach(() => {
    clearLiveRefinement(sessionId);
    vi.useRealTimers();
  });

  it('[P1-5] clears stale translation on merge without new translation and respects clearTranslation option', () => {
    seedSession(sessionId, [
      makeSegment('s1', 'We should', { translation: '我们应该' }),
      makeSegment('s2', 'ship it tomorrow', { startMs: 1100, endMs: 2000, translation: '明天发布' }),
      makeSegment('s3', 'Exact echo', { startMs: 2100, endMs: 3000, translation: 'Exact echo', pendingTranslation: true }),
      makeSegment('s4', 'Keep me', { startMs: 3100, endMs: 4000, translation: '保留我', pendingTranslation: true }),
    ]);

    useAppStore.getState().applySegmentRefinement(sessionId, [
      {
        replaceIds: ['s1', 's2'],
        text: 'We should ship it tomorrow.',
        markRefined: true,
      },
    ]);

    const afterMerge = useAppStore.getState().sessions.find((s) => s.id === sessionId)!.segments;
    const merged = afterMerge.find((s) => s.id === 's1');
    expect(merged?.text).toBe('We should ship it tomorrow.');
    expect(merged?.translation).toBeUndefined();

    useAppStore
      .getState()
      .clearSegmentPendingTranslation(sessionId, 's3', { clearTranslation: true });
    useAppStore.getState().clearSegmentPendingTranslation(sessionId, 's4');

    const afterClear = useAppStore.getState().sessions.find((s) => s.id === sessionId)!.segments;
    expect(afterClear.find((s) => s.id === 's3')?.translation).toBeUndefined();
    expect(afterClear.find((s) => s.id === 's3')?.pendingTranslation).toBe(false);
    expect(afterClear.find((s) => s.id === 's4')?.translation).toBe('保留我');
    expect(afterClear.find((s) => s.id === 's4')?.pendingTranslation).toBe(false);
  });

  it('[P1-6] skips refinement ops whose target text changed after request snapshot', () => {
    seedSession(sessionId, [
      makeSegment('s1', 'Hello world new tail'),
      makeSegment('s2', 'Second sentence', { startMs: 1200, endMs: 2200 }),
    ]);

    useAppStore.getState().applySegmentRefinement(
      sessionId,
      [
        { replaceIds: ['s1'], text: 'Hello world.', markRefined: true },
        { replaceIds: ['s2'], text: 'Second sentence.', markRefined: true },
      ],
      {
        s1: 'Hello world',
        s2: 'Second sentence',
      },
    );

    const segs = useAppStore.getState().sessions.find((s) => s.id === sessionId)!.segments;
    expect(segs.find((s) => s.id === 's1')?.text).toBe('Hello world new tail');
    expect(segs.find((s) => s.id === 's1')?.refined).toBeUndefined();
    expect(segs.find((s) => s.id === 's2')?.text).toBe('Second sentence.');
    expect(segs.find((s) => s.id === 's2')?.refined).toBe(true);
  });

  it('[P1-6] passes expectedTexts snapshot from runRefinementPass and skips retranslate when op is rejected', async () => {
    let resolvePass!: (val: Array<{ sourceIds: string[]; text: string; pendingTail: boolean }>) => void;
    mocks.refineTranscriptWindow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePass = resolve;
        }),
    );

    seedSession(sessionId, [
      makeSegment('s1', '第一句', { startMs: 0, endMs: 1000 }),
      makeSegment('s2', '第二句', { startMs: 1100, endMs: 2000 }),
      makeSegment('s3', '第三句', { startMs: 2100, endMs: 3000 }),
      makeSegment('s4', '第四句', { startMs: 3100, endMs: 4000 }),
      makeSegment('s5', '第五句', { startMs: 4100, endMs: 5000 }),
      makeSegment('s6', '第六句。', { startMs: 5100, endMs: 6000 }),
    ]);

    const onRetranslate = vi.fn();
    scheduleLiveRefinement(sessionId, undefined, onRetranslate);

    // Wait until mock is invoked
    await vi.waitFor(() => {
      expect(mocks.refineTranscriptWindow).toHaveBeenCalledTimes(1);
    });

    // Simulate live STT stitching extra text onto s6 while slow-track request is in flight
    useAppStore
      .getState()
      .mergeLastSegment(sessionId, 's6', '第六句。后面刚拼进来的字', 6500, false);

    resolvePass([
      { sourceIds: ['s6'], text: '第六句修正。', pendingTail: false },
    ]);

    await flushLiveRefinement(sessionId, undefined, onRetranslate);

    const seg6 = useAppStore
      .getState()
      .sessions.find((s) => s.id === sessionId)!
      .segments.find((s) => s.id === 's6');
    expect(seg6?.text).toBe('第六句。后面刚拼进来的字');
    expect(onRetranslate).not.toHaveBeenCalledWith(
      sessionId,
      expect.arrayContaining([expect.objectContaining({ segmentId: 's6', text: '第六句修正。' })]),
    );
  });

  it('[P1-7] flushLiveRefinement awaits in-flight pass, swallows its error, runs final flushAll, and never reschedules orphan timer', async () => {
    vi.useFakeTimers();

    let rejectFirst!: (err: Error) => void;
    const order: string[] = [];

    mocks.refineTranscriptWindow
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            order.push('first:start');
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(async (_provider, req: { flushAll?: boolean; targetSegments: TranscriptSegment[] }) => {
        order.push(`flush:${Boolean(req.flushAll)}`);
        return req.targetSegments.map((s) => ({
          sourceIds: [s.id],
          text: `${s.text}（终稿）`,
          pendingTail: false,
        }));
      });

    // 7 segments so first pass would normally set rerunRequested = true
    seedSession(
      sessionId,
      Array.from({ length: 7 }, (_, i) =>
        makeSegment(`s${i + 1}`, `句${i + 1}`, { startMs: i * 1000, endMs: i * 1000 + 800 }),
      ),
    );

    scheduleLiveRefinement(sessionId);
    expect(order).toEqual(['first:start']);

    const flushPromise = flushLiveRefinement(sessionId);

    // Finish first in-flight pass with an error while flush is awaiting it
    rejectFirst(new Error('network blip'));
    await flushPromise;

    expect(order).toEqual(['first:start', 'flush:true']);

    // Advance timers well beyond 15s and ensure no orphan timer fires
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.refineTranscriptWindow).toHaveBeenCalledTimes(2);
  });
});
