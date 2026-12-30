import { afterEach, describe, expect, it } from 'vitest';
import {
  clearRefinementPcmBuffer,
  pushRefinementPcmFrame,
  sliceRefinementMonoPcm,
  sliceRefinementMp3,
} from '../src/services/recording/pcm-ring-buffer';
import {
  getRefinementAiChain,
  selectRefinementAudioTrack,
  selectRefinementWindow,
} from '../src/services/recording/live-refiner';
import {
  buildRefinementPrompts,
  parseRefinementResponse,
  refineTranscriptWindow,
} from '../src/services/ai/transcript-refiner';
import type { PlatformBridge } from '../src/services/platform/platform-bridge';
import { useAppStore } from '../src/store/app-store';
import type { TranscriptSegment } from '../src/types/domain';

function makeSine(len: number, freq: number, amp = 0.4): Float32Array {
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Math.sin((2 * Math.PI * freq * i) / 16000) * amp;
  }
  return out;
}

describe('Slow-Track Audio-Grounded Live Refinement', () => {
  const sessionId = 'test-audio-refine-session';

  afterEach(() => {
    clearRefinementPcmBuffer(sessionId);
  });

  it('slices isolated mic / sys / mixed PCM tracks and encodes compact MP3', async () => {
    const micChunk = makeSine(16000, 440, 0.5);
    const sysChunk = new Float32Array(16000); // silence on sys
    pushRefinementPcmFrame(sessionId, micChunk, sysChunk, 1000);
    pushRefinementPcmFrame(sessionId, micChunk, sysChunk, 2000);

    const micPcm = sliceRefinementMonoPcm(sessionId, 200, 1800, 'mic');
    const sysPcm = sliceRefinementMonoPcm(sessionId, 200, 1800, 'sys');
    expect(micPcm).not.toBeNull();
    expect(sysPcm).not.toBeNull();

    // Mic has energy while sys is pure silence (zero cross-talk)
    const micPeak = micPcm!.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const sysPeak = sysPcm!.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(micPeak).toBeGreaterThan(5000);
    expect(sysPeak).toBe(0);

    const mp3 = await sliceRefinementMp3(sessionId, 200, 1800, 'mic');
    expect(mp3).not.toBeNull();
    expect(mp3!.bytes.byteLength).toBeGreaterThan(200);
    expect(mp3!.track).toBe('mic');
  });

  it('prunes PCM blocks older than 75s retention window', () => {
    const chunk = makeSine(16000, 300, 0.3);
    pushRefinementPcmFrame(sessionId, chunk, chunk, 1_000);
    pushRefinementPcmFrame(sessionId, chunk, chunk, 80_000);

    // 0-1000ms was pruned when timestamp reached 80_000ms
    expect(sliceRefinementMonoPcm(sessionId, 0, 1000, 'mic')).toBeNull();
    expect(sliceRefinementMonoPcm(sessionId, 79_000, 80_000, 'mic')).not.toBeNull();
  });

  it('selects single-channel track for single-speaker windows and mixed for multi-speaker', () => {
    const baseSeg: Omit<TranscriptSegment, 'id' | 'speakerRole' | 'speakerId'> = {
      speakerLabel: 'Test',
      startMs: 0,
      endMs: 1000,
      text: 'hello',
    };

    expect(
      selectRefinementAudioTrack([
        { ...baseSeg, id: '1', speakerId: 'me', speakerRole: 'me' },
        { ...baseSeg, id: '2', speakerId: 'me', speakerRole: 'me' },
      ]).track,
    ).toBe('mic');

    expect(
      selectRefinementAudioTrack([
        { ...baseSeg, id: '1', speakerId: 'remote', speakerRole: 'remote' },
      ]).track,
    ).toBe('sys');

    expect(
      selectRefinementAudioTrack([
        { ...baseSeg, id: '1', speakerId: 'me', speakerRole: 'me' },
        { ...baseSeg, id: '2', speakerId: 'remote', speakerRole: 'remote' },
      ]).track,
    ).toBe('mixed');
  });

  it('injects audio-grounding rule into prompt only when audio is attached', () => {
    const seg: TranscriptSegment = {
      id: 's1',
      speakerId: 'remote',
      speakerLabel: '对方',
      speakerRole: 'remote',
      startMs: 0,
      endMs: 2000,
      text: '我们检查一下死盖了配置',
    };
    const textOnly = buildRefinementPrompts({ contextSegments: [], targetSegments: [seg] });
    expect(textOnly.systemPrompt).not.toContain('【原声校准】');

    const withAudio = buildRefinementPrompts({
      contextSegments: [],
      targetSegments: [seg],
      audio: { bytes: new Uint8Array([1, 2, 3]), format: 'mp3', trackLabel: '对方系统音独立声道' },
    });
    expect(withAudio.systemPrompt).toContain('【原声校准】');
    expect(withAudio.userPrompt).toContain('对方系统音独立声道');
  });

  it('prefers audio-multimodal primary over text-only translation model when liveRefinementAudioEnabled is true', () => {
    const snapshot = useAppStore.getState();
    const state = {
      ...snapshot,
      aiEnabled: true,
      aiFailoverChain: ['gemini', 'deepseek'],
      aiConfigs: {
        ...snapshot.aiConfigs,
        gemini: {
          ...snapshot.aiConfigs.gemini,
          enabled: true,
          apiKey: 'test-key-gemini',
          model: 'gemini-2.5-flash',
        },
        deepseek: {
          ...snapshot.aiConfigs.deepseek,
          enabled: true,
          apiKey: 'test-key-deepseek',
          model: 'deepseek-chat',
        },
      },
      settings: {
        ...snapshot.settings,
        liveRefinementEnabled: true,
        liveRefinementAudioEnabled: true,
        translationAiProviderKey: 'deepseek',
      },
    };

    const chainAudio = getRefinementAiChain(state, true);
    expect(chainAudio[0]?.key).toBe('gemini');
    expect(chainAudio[0]?.aiMultimodal).toBe(true);

    const chainTextOnly = getRefinementAiChain(
      { ...state, settings: { ...state.settings, liveRefinementAudioEnabled: false } },
      true,
    );
    expect(chainTextOnly[0]?.key).toBe('deepseek');
  });

  it('blocks non-contiguous same-speaker merges across an interleaved speaker turn', () => {
    const segs: TranscriptSegment[] = [
      { id: 'r1', speakerId: 'remote', speakerLabel: '对方', speakerRole: 'remote', startMs: 0, endMs: 2000, text: '我觉得这个方案' },
      { id: 'm1', speakerId: 'me', speakerLabel: '我方', speakerRole: 'me', startMs: 2100, endMs: 3000, text: '等一下' },
      { id: 'r2', speakerId: 'remote', speakerLabel: '对方', speakerRole: 'remote', startMs: 3100, endMs: 5000, text: '可能要加个 WAF' },
    ];
    const parsed = parseRefinementResponse(
      JSON.stringify({
        items: [
          { sourceIds: ['r1', 'r2'], text: '我觉得这个方案可能要加个 WAF' },
          { sourceIds: ['m1'], text: '等一下。' },
        ],
      }),
      segs,
    );
    // r1 + r2 is rejected because m1 sits between them; m1 is still accepted cleanly
    expect(parsed.map((item) => item.sourceIds)).toEqual([['m1']]);
  });

  it('skips poisoned segments in skippedIds and fast-forwards stale backlog beyond 20 segments', () => {
    const makeSeg = (i: number, refined = false): TranscriptSegment => ({
      id: `seg-${i}`,
      speakerId: 'remote',
      speakerLabel: '对方',
      speakerRole: 'remote',
      startMs: i * 3000,
      endMs: i * 3000 + 2500,
      text: `第 ${i} 句话内容`,
      refined,
    });

    // seg-2 was left unrefined and marked skipped -> window must advance to seg-3..seg-5
    const segsWithPoison = [makeSeg(1, true), makeSeg(2, false), makeSeg(3), makeSeg(4), makeSeg(5)];
    const winSkipped = selectRefinementWindow(segsWithPoison, new Set(['seg-2']));
    expect(winSkipped.targetSegments.map((s) => s.id)).toEqual(['seg-3', 'seg-4', 'seg-5']);

    // 25 unrefined backlog segments -> fast-forwards to latest 18 (seg-8..seg-25), taking first 6 (seg-8..seg-13)
    const hugeBacklog = Array.from({ length: 25 }, (_, i) => makeSeg(i + 1, false));
    const winCatchup = selectRefinementWindow(hugeBacklog);
    expect(winCatchup.targetSegments[0]?.id).toBe('seg-8');
    expect(winCatchup.targetSegments).toHaveLength(6);
  });

  it('parses bare JSON array and scalar ids cleanly in parseRefinementResponse', () => {
    const segs: TranscriptSegment[] = [
      { id: 's1', speakerId: 'remote', speakerLabel: '对方', speakerRole: 'remote', startMs: 0, endMs: 1000, text: '第一句' },
      { id: 's2', speakerId: 'remote', speakerLabel: '对方', speakerRole: 'remote', startMs: 1100, endMs: 2000, text: '第二句' },
    ];
    const parsedBareArray = parseRefinementResponse(
      JSON.stringify([
        { ids: 1, text: '第一句精修。' },
        { sourceIds: '2', text: '第二句精修。' },
      ]),
      segs,
    );
    expect(parsedBareArray.map((item) => item.sourceIds)).toEqual([['s1'], ['s2']]);
    expect(parsedBareArray.map((item) => item.text)).toEqual(['第一句精修。', '第二句精修。']);
  });

  it('refineTranscriptWindow treats empty audio response {"items":[]} as failure and falls back to text-only completion using translationModel', async () => {
    const requestedUrls: string[] = [];
    const requestedBodies: Array<Record<string, unknown>> = [];
    const fakeBridge = {
      isDesktop: true,
      proxyHttp: async (req: { url: string; bodyText?: string }) => {
        requestedUrls.push(req.url);
        requestedBodies.push(req.bodyText ? (JSON.parse(req.bodyText) as Record<string, unknown>) : {});
        // Call 1 (audio multimodal): return valid HTTP 200 with empty items []
        if (requestedUrls.length === 1) {
          return {
            ok: true,
            status: 200,
            bodyText: JSON.stringify({
              candidates: [{ content: { parts: [{ text: '{"items":[]}' }] } }],
            }),
          };
        }
        // Call 2 (text-only fallback): return valid refined item
        return {
          ok: true,
          status: 200,
          bodyText: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: '{"items":[{"ids":[1],"text":"我们检查一下 Azure WAF 配置。"}]}' }],
                },
              },
            ],
          }),
        };
      },
    } as unknown as PlatformBridge;

    const segs: TranscriptSegment[] = [
      {
        id: 's1',
        speakerId: 'remote',
        speakerLabel: '对方',
        speakerRole: 'remote',
        startMs: 0,
        endMs: 2000,
        text: '我们检查一下死盖了配置',
      },
    ];

    const res = await refineTranscriptWindow(
      {
        providerId: 'gemini',
        config: {
          apiKey: 'test-key',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-pro',
          translationModel: 'gemini-2.5-flash',
          customFormat: 'openai',
        },
        bridge: fakeBridge,
      },
      {
        contextSegments: [],
        targetSegments: segs,
        audio: {
          bytes: new Uint8Array([0xff, 0xfb, 0x90, 0x00]),
          format: 'mp3',
          trackLabel: '对方系统音独立声道',
        },
      },
    );

    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain('gemini-2.5-pro:generateContent');
    expect(requestedUrls[1]).toContain('gemini-2.5-flash:generateContent');
    // Call 1 included inlineData audio; Call 2 was pure text without inlineData
    expect(JSON.stringify(requestedBodies[0])).toContain('inlineData');
    expect(JSON.stringify(requestedBodies[1])).not.toContain('inlineData');
    expect(res).toEqual([
      {
        sourceIds: ['s1'],
        text: '我们检查一下 Azure WAF 配置。',
        translation: undefined,
        pendingTail: false,
      },
    ]);
  });
});
