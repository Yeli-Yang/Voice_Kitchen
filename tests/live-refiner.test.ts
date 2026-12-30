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
  AUDIO_REFINE_STEP_TIMEOUT_MS,
  TEXT_REFINEMENT_PROFILE,
  TEXT_REFINE_STEP_TIMEOUT_MS,
  clearLiveRefinement,
  flushLiveRefinement,
  scheduleLiveRefinement,
  selectRefinementWindow,
  shouldTriggerRefinementNow,
} from '../src/services/recording/live-refiner';
import { pushRefinementPcmFrame } from '../src/services/recording/pcm-ring-buffer';
import {
  buildRefinementPrompts,
  parseRefinementResponse,
} from '../src/services/ai/transcript-refiner';
import { resetFailoverCooldowns } from '../src/services/failover';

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
    resetFailoverCooldowns();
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

  it('executes Layer 1 fallback (audio -> text using translationModel) and Layer 2 fallback (Model #1 -> Model #2) cleanly on errors, empty results, and per-step timeouts', async () => {
    const calls: Array<{ providerId: string; model: string; hasAudio: boolean }> = [];
    mocks.refineTranscriptWindow.mockImplementation(
      async (
        opts: { providerId: string; config: { model: string } },
        req: { targetSegments: TranscriptSegment[]; audio?: unknown },
      ) => {
        calls.push({
          providerId: opts.providerId,
          model: opts.config.model,
          hasAudio: Boolean(req.audio),
        });
        // Model #1 (gemini) audio returns empty [] -> MUST trigger Layer 1 text fallback on gemini
        if (opts.providerId === 'gemini' && req.audio) {
          return [];
        }
        // Model #1 (gemini) text fails with HTTP 500 -> MUST trigger Layer 2 failover to Model #2 (deepseek)
        if (opts.providerId === 'gemini' && !req.audio) {
          throw new Error('Gemini HTTP 500 internal error');
        }
        // Model #2 (deepseek) text succeeds and refines all segments
        return req.targetSegments.map((s) => ({
          sourceIds: [s.id],
          text: `${s.text}（二号模型精修）`,
          pendingTail: false,
        }));
      },
    );

    const state = useAppStore.getState();
    const segs = [
      makeSegment('a1', '我们检查一下应用网关的规则', { startMs: 0, endMs: 1500 }),
      makeSegment('a2', '还有证书链的过期时间', { startMs: 1600, endMs: 3000 }),
      makeSegment('a3', '以及后端健康探测的状态', { startMs: 3100, endMs: 4500 }),
      makeSegment('a4', '确认没有异常报错。', { startMs: 4600, endMs: 6000 }),
    ];
    useAppStore.setState({
      aiEnabled: true,
      aiFailoverChain: ['gemini', 'deepseek'],
      aiConfigs: {
        ...state.aiConfigs,
        gemini: {
          ...state.aiConfigs.gemini,
          apiKey: 'gemini-key',
          model: 'gemini-2.5-pro',
          translationModel: 'gemini-2.5-flash',
        },
        deepseek: {
          ...state.aiConfigs.deepseek,
          apiKey: 'deepseek-key',
          model: 'deepseek-reasoner',
          translationModel: 'deepseek-chat',
        },
      },
      settings: {
        ...state.settings,
        liveRefinementEnabled: true,
        liveRefinementAudioEnabled: true,
        liveTranslateEnabled: false,
        translationAiProviderKey: '',
      },
      sessions: [
        {
          id: sessionId,
          title: 'Two-Layer Fallback Session',
          createdAt: Date.now(),
          durationMs: 7000,
          sourceLanguage: 'zh-CN',
          targetLanguage: 'zh-CN',
          sampleRate: 16000,
          channels: 2,
          hasSystemAudio: true,
          hasMicAudio: true,
          segments: segs,
          speakerNames: { me: '我方', remote: '对方' },
        },
      ],
      activeSessionId: sessionId,
    });

    // Seed PCM audio so MP3 slicing produces real audio bytes for Stage 1A
    const pcm = new Float32Array(16000).fill(0.2);
    for (let sec = 1; sec <= 6; sec++) {
      pushRefinementPcmFrame(sessionId, pcm, pcm, sec * 1000);
    }

    await flushLiveRefinement(sessionId, undefined, undefined, { finalClose: false });

    expect(calls).toEqual([
      { providerId: 'gemini', model: 'gemini-2.5-pro', hasAudio: true },
      { providerId: 'gemini', model: 'gemini-2.5-flash', hasAudio: false },
      { providerId: 'deepseek', model: 'deepseek-chat', hasAudio: false },
    ]);
    const refinedSegs = useAppStore.getState().sessions.find((s) => s.id === sessionId)!.segments;
    expect(refinedSegs.every((s) => s.refined && s.text.endsWith('（二号模型精修）'))).toBe(true);
  });

  it('prevents a hanging audio step from starving Layer 1 text fallback or Layer 2 model failover, and trips session audio circuit-breaker on HTTP 400 unsupported audio', async () => {
    vi.useFakeTimers();
    const calls: Array<{ providerId: string; model: string; hasAudio: boolean }> = [];
    let batchNo = 1;
    let notifyCall1!: () => void;
    let notifyCall2!: () => void;
    const call1Started = new Promise<void>((r) => {
      notifyCall1 = r;
    });
    const call2Started = new Promise<void>((r) => {
      notifyCall2 = r;
    });

    mocks.refineTranscriptWindow.mockImplementation(
      (
        opts: { providerId: string; config: { model: string } },
        req: { targetSegments: TranscriptSegment[]; audio?: unknown },
      ) => {
        calls.push({
          providerId: opts.providerId,
          model: opts.config.model,
          hasAudio: Boolean(req.audio),
        });
        // First batch: gemini audio hangs forever -> should time out independently at AUDIO_REFINE_STEP_TIMEOUT_MS
        if (batchNo === 1 && opts.providerId === 'gemini' && req.audio) {
          notifyCall1();
          return new Promise(() => {});
        }
        // First batch: gemini text also hangs forever -> should time out independently at TEXT_REFINE_STEP_TIMEOUT_MS
        if (batchNo === 1 && opts.providerId === 'gemini' && !req.audio) {
          notifyCall2();
          return new Promise(() => {});
        }
        // Second batch: gemini audio immediately rejects with HTTP 400 input_audio unsupported
        if (batchNo === 2 && opts.providerId === 'gemini' && req.audio) {
          return Promise.reject(new Error('Gemini HTTP 400: input_audio is not supported'));
        }
        // Layer 1 text fallback (or Model #2 deepseek) succeeds
        return Promise.resolve(
          req.targetSegments.map((s) => ({
            sourceIds: [s.id],
            text: `${s.text}（已救回）`,
            pendingTail: false,
          })),
        );
      },
    );

    const state = useAppStore.getState();
    const batch1 = [
      makeSegment('t1', '第一条测试音频超时的句子', { startMs: 0, endMs: 1500 }),
      makeSegment('t2', '第二条测试音频超时的句子', { startMs: 1600, endMs: 3000 }),
      makeSegment('t3', '第三条测试音频超时的句子', { startMs: 3100, endMs: 4500 }),
      makeSegment('t4', '第四条测试音频超时的句子。', { startMs: 4600, endMs: 6000 }),
    ];
    useAppStore.setState({
      aiEnabled: true,
      aiFailoverChain: ['gemini', 'deepseek'],
      aiConfigs: {
        ...state.aiConfigs,
        gemini: {
          ...state.aiConfigs.gemini,
          apiKey: 'gemini-key',
          model: 'gemini-2.5-flash',
          translationModel: '',
        },
        deepseek: {
          ...state.aiConfigs.deepseek,
          apiKey: 'deepseek-key',
          model: 'deepseek-chat',
          translationModel: '',
        },
      },
      settings: {
        ...state.settings,
        liveRefinementEnabled: true,
        liveRefinementAudioEnabled: true,
        liveTranslateEnabled: false,
        translationAiProviderKey: '',
      },
      sessions: [
        {
          id: sessionId,
          title: 'Timeout & Circuit Breaker Session',
          createdAt: Date.now(),
          durationMs: 12000,
          sourceLanguage: 'zh-CN',
          targetLanguage: 'zh-CN',
          sampleRate: 16000,
          channels: 2,
          hasSystemAudio: true,
          hasMicAudio: true,
          segments: batch1,
          speakerNames: { me: '我方', remote: '对方' },
        },
      ],
      activeSessionId: sessionId,
    });

    const pcm = new Float32Array(16000).fill(0.2);
    for (let sec = 1; sec <= 12; sec++) {
      pushRefinementPcmFrame(sessionId, pcm, pcm, sec * 1000);
    }

    const flush1 = flushLiveRefinement(sessionId, undefined, undefined, { finalClose: false });
    // Step 1: wait for MP3 encoding & Stage 1A (gemini audio) to start and register its 18s step timer
    await call1Started;
    // Step 2: expire Stage 1A audio timeout -> Layer 1 text fallback (gemini text) must start
    await vi.advanceTimersByTimeAsync(AUDIO_REFINE_STEP_TIMEOUT_MS + 50);
    await call2Started;
    // Step 3: expire Stage 1B text timeout -> Layer 2 failover (deepseek text) must start with a fresh timeout and succeed
    await vi.advanceTimersByTimeAsync(TEXT_REFINE_STEP_TIMEOUT_MS + 50);
    await flush1;

    expect(calls).toEqual([
      { providerId: 'gemini', model: 'gemini-2.5-flash', hasAudio: true },
      { providerId: 'gemini', model: 'gemini-2.5-flash', hasAudio: false },
      { providerId: 'deepseek', model: 'deepseek-chat', hasAudio: false },
    ]);
    expect(
      useAppStore.getState().sessions.find((s) => s.id === sessionId)!.segments.every((s) => s.refined),
    ).toBe(true);

    // Append batch 2: gemini audio throws deterministic HTTP 400 -> immediately falls back to gemini text AND degrades gemini audio for the rest of session
    vi.useRealTimers();
    batchNo = 2;
    calls.length = 0;
    useAppStore.getState().appendSegment(
      sessionId,
      makeSegment('t5', '第五条触发确定性不支持音频报错的句子', { startMs: 6500, endMs: 8000 }),
    );
    useAppStore.getState().appendSegment(
      sessionId,
      makeSegment('t6', '第六条紧接着被同模型纯文本精修救回。', { startMs: 8100, endMs: 9500 }),
    );
    await flushLiveRefinement(sessionId, undefined, undefined, { finalClose: false });
    expect(calls).toEqual([
      { providerId: 'gemini', model: 'gemini-2.5-flash', hasAudio: true },
      { providerId: 'gemini', model: 'gemini-2.5-flash', hasAudio: false },
    ]);

    // Append batch 3: gemini audio is now circuit-broken for this session -> skips audio completely and goes straight to text!
    batchNo = 3;
    calls.length = 0;
    useAppStore.getState().appendSegment(
      sessionId,
      makeSegment('t7', '第七条应该直接走纯文本不再试音频', { startMs: 9600, endMs: 11000 }),
    );
    useAppStore.getState().appendSegment(
      sessionId,
      makeSegment('t8', '第八条直接走纯文本精修完成。', { startMs: 11100, endMs: 12000 }),
    );
    await flushLiveRefinement(sessionId, undefined, undefined, { finalClose: true });
    expect(calls).toEqual([{ providerId: 'gemini', model: 'gemini-2.5-flash', hasAudio: false }]);
    expect(
      useAppStore.getState().sessions.find((s) => s.id === sessionId)!.segments.every((s) => s.refined),
    ).toBe(true);
  });
});
