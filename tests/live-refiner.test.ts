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
  TEXT_REFINEMENT_PROFILE,
  clearLiveRefinement,
  flushLiveRefinement,
  scheduleLiveRefinement,
  selectRefinementWindow,
  shouldTriggerRefinementNow,
} from '../src/services/recording/live-refiner';
import {
  buildRefinementPrompts,
  parseRefinementResponse,
} from '../src/services/ai/transcript-refiner';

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

  it('scans forward to refine unrefined middle gaps instead of permanently orphaning them behind refined or edited segments', () => {
    const segments = [
      makeSegment('s1', '第一句未精修', { startMs: 0, endMs: 1000 }),
      makeSegment('s2', '第二句未精修', { startMs: 1100, endMs: 2000 }),
      makeSegment('s3', '第三句已精修', { startMs: 2100, endMs: 3000, refined: true }),
      makeSegment('s4', '第四句用户改过', { startMs: 3100, endMs: 4000, userEdited: true }),
      makeSegment('s5', '第五句未精修', { startMs: 4100, endMs: 5000 }),
    ];

    const win1 = selectRefinementWindow(segments, undefined, TEXT_REFINEMENT_PROFILE);
    expect(win1.targetSegments.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(win1.boundedByBarrier).toBe(true);
    expect(win1.totalEligibleCount).toBe(3);
    // Middle closed gap triggers immediately without waiting for slow-speaker timeout
    expect(
      shouldTriggerRefinementNow(win1.targetSegments, Date.now(), Date.now(), {
        profile: TEXT_REFINEMENT_PROFILE,
        boundedByBarrier: win1.boundedByBarrier,
        totalEligibleCount: win1.totalEligibleCount,
      }),
    ).toBe(true);

    // Once s1 & s2 are refined, next forward scan cleanly advances to s5 without touching s4
    const afterFirst = segments.map((s) => (s.id === 's1' || s.id === 's2' ? { ...s, refined: true } : s));
    const win2 = selectRefinementWindow(afterFirst, undefined, TEXT_REFINEMENT_PROFILE);
    expect(win2.targetSegments.map((s) => s.id)).toEqual(['s5']);
    expect(win2.boundedByBarrier).toBe(false);
    expect(win2.contextSegments.map((s) => s.id)).toEqual(['s2', 's3', 's4']);
  });

  it('uses compact numeric indices in refinement prompt and resolves both numeric ids and legacy sourceIds safely', () => {
    const segs = [
      makeSegment('seg-1766999000111-a1b2', '我们要看一下', { speakerId: 'remote', speakerRole: 'remote' }),
      makeSegment('seg-1766999001222-c3d4', '那个配置的问题。', { speakerId: 'remote', speakerRole: 'remote' }),
      makeSegment('seg-1766999002333-e5f6', '好的我查一下', { speakerId: 'me', speakerRole: 'me', speakerLabel: '我方' }),
    ];

    const { systemPrompt, userPrompt } = buildRefinementPrompts({
      contextSegments: [],
      targetSegments: segs,
    });
    expect(systemPrompt).toContain('严禁漏掉任何编号');
    expect(userPrompt).toContain('"i":1');
    expect(userPrompt).not.toContain('seg-1766999000111-a1b2');

    const parsedCompact = parseRefinementResponse(
      JSON.stringify({
        items: [
          { ids: [1, 2], text: '我们要看一下那个配置的问题。' },
          { ids: [3], text: '好的，我查一下。' },
        ],
      }),
      segs,
    );
    expect(parsedCompact.map((i) => i.sourceIds)).toEqual([
      ['seg-1766999000111-a1b2', 'seg-1766999001222-c3d4'],
      ['seg-1766999002333-e5f6'],
    ]);

    // Still rejects cross-speaker merges when using compact numeric indices
    const parsedCross = parseRefinementResponse(
      JSON.stringify({
        items: [{ ids: [2, 3], text: '非法跨人合并' }],
      }),
      segs,
    );
    expect(parsedCross).toEqual([]);
  });

  it('triggers text-only refinement quickly (2 punctuated sentences), prefers translationModel, drains remaining segments, and flushes multi-batch backlogs on stop', async () => {
    const usedModels: string[] = [];
    mocks.refineTranscriptWindow.mockImplementation(
      async (
        opts: { config: { model: string } },
        req: { targetSegments: TranscriptSegment[] },
      ) => {
        usedModels.push(opts.config.model);
        return req.targetSegments.map((s) => ({
          sourceIds: [s.id],
          text: `${s.text}✓`,
          pendingTail: false,
        }));
      },
    );

    seedSession(sessionId, [
      makeSegment('s1', '我们先看第一个问题', { startMs: 0, endMs: 1000 }),
      makeSegment('s2', '这里有报错。', { startMs: 1100, endMs: 2000 }),
    ]);
    // Configure a faster translationModel alongside a heavier summary model
    const cur = useAppStore.getState();
    useAppStore.setState({
      aiConfigs: {
        ...cur.aiConfigs,
        deepseek: {
          ...cur.aiConfigs.deepseek,
          model: 'deepseek-reasoner',
          translationModel: 'deepseek-chat',
        },
      },
    });

    // Only 2 punctuated segments should trigger immediately in text-only mode (previously waited for 4–6!)
    scheduleLiveRefinement(sessionId);
    await vi.waitFor(() => {
      expect(mocks.refineTranscriptWindow).toHaveBeenCalledTimes(1);
    });
    expect(usedModels[0]).toBe('deepseek-chat');

    // Now seed 14 unrefined segments and verify flushLiveRefinement drains ALL batches (8 + 6)
    mocks.refineTranscriptWindow.mockClear();
    seedSession(
      sessionId,
      Array.from({ length: 14 }, (_, i) =>
        makeSegment(`b${i + 1}`, `第${i + 1}句`, { startMs: i * 1000, endMs: i * 1000 + 800 }),
      ),
    );
    await flushLiveRefinement(sessionId);
    expect(mocks.refineTranscriptWindow).toHaveBeenCalledTimes(2);
    const finalSegs = useAppStore.getState().sessions.find((s) => s.id === sessionId)!.segments;
    expect(finalSegs.every((s) => s.refined)).toBe(true);
  });

  it('automatically schedules and refines leftover middle segments when an LLM pass returns partial coverage', async () => {
    vi.useFakeTimers();
    let callCount = 0;
    mocks.refineTranscriptWindow.mockImplementation(
      async (_opts: unknown, req: { targetSegments: TranscriptSegment[] }) => {
        callCount += 1;
        if (callCount === 1) {
          // Simulate model only returning s3 & s4 while omitting s1 & s2
          return req.targetSegments
            .filter((s) => s.id === 's3' || s.id === 's4')
            .map((s) => ({ sourceIds: [s.id], text: `${s.text}（已修）`, pendingTail: false }));
        }
        return req.targetSegments.map((s) => ({
          sourceIds: [s.id],
          text: `${s.text}（补修）`,
          pendingTail: false,
        }));
      },
    );

    seedSession(sessionId, [
      makeSegment('s1', '第一句', { startMs: 0, endMs: 1000 }),
      makeSegment('s2', '第二句', { startMs: 1100, endMs: 2000 }),
      makeSegment('s3', '第三句', { startMs: 2100, endMs: 3000 }),
      makeSegment('s4', '第四句。', { startMs: 3100, endMs: 4000 }),
    ]);

    scheduleLiveRefinement(sessionId);
    await vi.waitFor(() => {
      const segs = useAppStore.getState().sessions.find((s) => s.id === sessionId)!.segments;
      expect(segs.every((s) => s.refined)).toBe(true);
    });
    expect(callCount).toBe(2);
  });
});
