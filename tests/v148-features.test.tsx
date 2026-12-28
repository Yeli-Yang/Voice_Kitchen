// @vitest-environment jsdom
import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { StudioView, AUTO_RETURN_LATEST_MS } from '../src/components/StudioView';
import { RoutingFailoverPanel } from '../src/components/settings/RoutingFailoverPanel';
import { transcribeWithChineseCloud } from '../src/services/stt/chinese-cloud';
import { LLM_NATIVE_SEARCH_ID } from '../src/services/ai/web-search';
import { getEffectiveSearchChain } from '../src/services/provider-registry';
import {
  detectIndependentStereoChannels,
  extractSessionTitleFromFilename,
  isSupportedImportAudioFilename,
} from '../src/services/recording/import-audio';
import {
  coalescePendingAudioChunks,
  updateRecordingCaptureChannels,
} from '../src/services/recording-controller';
import { parseRefinementResponse } from '../src/services/ai/transcript-refiner';
import {
  selectRefinementWindow,
  shouldTriggerRefinementNow,
} from '../src/services/recording/live-refiner';
import * as platformModule from '../src/services/platform';
import type { PlatformBridge } from '../src/services/platform/platform-bridge';
import { useAppStore } from '../src/store/app-store';
import { useRuntimeStore } from '../src/store/runtime-store';

function makeMockBridge(overrides: Partial<PlatformBridge> = {}): PlatformBridge {
  return {
    isDesktop: false,
    platformName: 'web',
    startCapture: vi.fn(async () => {}),
    pauseCapture: vi.fn(async () => {}),
    resumeCapture: vi.fn(async () => {}),
    updateCaptureChannels: vi.fn(async () => {}),
    stopCapture: vi.fn(async () => ({ durationMs: 0 })),
    loadSessions: vi.fn(async () => []),
    saveSessionData: vi.fn(async () => undefined),
    readSessionLiveQueue: vi.fn(async () => []),
    readSessionSummary: vi.fn(async () => null),
    exportSessionWav: vi.fn(async () => true),
    getPlaybackAudioUrl: vi.fn(async () => null),
    readSessionWav16k: vi.fn(async () => null),
    readSessionWav16kStereo: vi.fn(async () => null),
    deleteSessionData: vi.fn(async () => {}),
    saveTemplatesToDisk: vi.fn(async () => {}),
    saveLocalSttCommand: vi.fn(async () => true),
    exportTextFile: vi.fn(async () => true),
    setAutoStart: vi.fn(async () => {}),
    setMinimizeToTray: vi.fn(async () => {}),
    updateGlobalShortcut: vi.fn(async () => {}),
    setOverlayVisible: vi.fn(async () => {}),
    openExternalUrl: vi.fn(async () => {}),
    getMcpInstallPaths: vi.fn(async () => ({ dataDir: '', defaultMcpEntry: '' })),
    runLocalStt: vi.fn(async () => ({ text: '' })),
    proxyHttp: vi.fn(async () => ({ ok: true, status: 200, bodyText: '{}' })),
    ...overrides,
  };
}

describe('v1.4.8 UX & audio features', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      roundRect: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      setTransform: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D);
    useRuntimeStore.getState().resetRuntime();
    useAppStore.setState({
      sessions: [
        {
          id: 'sess-1',
          title: '测试会话',
          createdAt: Date.now(),
          durationMs: 12000,
          sourceLanguage: 'auto',
          targetLanguage: 'zh-CN',
          sampleRate: 16000,
          channels: 2,
          hasSystemAudio: true,
          hasMicAudio: true,
          speakerNames: { me: '我方 (麦克风)', remote: '对方 (系统音)' },
          segments: [
            {
              id: 'seg-1',
              speakerId: 'me',
              speakerLabel: '我方 (麦克风)',
              speakerRole: 'me',
              startMs: 0,
              endMs: 3000,
              text: '第一条测试字幕',
            },
            {
              id: 'seg-2',
              speakerId: 'remote',
              speakerLabel: '对方 (系统音)',
              speakerRole: 'remote',
              startMs: 3500,
              endMs: 6500,
              text: '第二条测试字幕',
            },
          ],
        },
      ],
      activeSessionId: 'sess-1',
      settings: {
        ...useAppStore.getState().settings,
        captureMicAudio: true,
        captureSystemAudio: true,
        filterFillerWords: true,
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('pauses the back-to-latest countdown ring and timer while editing STT text and resumes after cancel', () => {
    const bridge = makeMockBridge();
    vi.spyOn(platformModule, 'getPlatformBridge').mockReturnValue(bridge);

    const { container } = render(<StudioView />);
    const scrollEl = container.querySelector('.vk-scroll-fade') as HTMLDivElement;
    expect(scrollEl).toBeTruthy();

    Object.defineProperty(scrollEl, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(scrollEl, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scrollEl, 'scrollTop', { value: 100, writable: true, configurable: true });

    fireEvent.scroll(scrollEl);
    const backBtn = screen.getByRole('button', { name: '回到最新字幕' });
    expect(backBtn).toBeTruthy();
    const ringBefore = container.querySelector('.vk-countdown-ring');
    expect(ringBefore?.classList.contains('vk-countdown-ring-paused')).toBe(false);

    // Click edit button on the first segment
    const editButtons = screen.getAllByRole('button', { name: /编辑/ });
    fireEvent.click(editButtons[0]);

    const ringWhileEditing = container.querySelector('.vk-countdown-ring');
    expect(ringWhileEditing?.classList.contains('vk-countdown-ring-paused')).toBe(true);

    // Advance well beyond AUTO_RETURN_LATEST_MS: button must NOT disappear while editing
    act(() => {
      vi.advanceTimersByTime(AUTO_RETURN_LATEST_MS * 3);
    });
    expect(screen.getByRole('button', { name: '回到最新字幕' })).toBeTruthy();

    // Cancel editing -> countdown ring unpauses and resumes auto-return
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    const ringAfterEdit = container.querySelector('.vk-countdown-ring');
    expect(ringAfterEdit?.classList.contains('vk-countdown-ring-paused')).toBe(false);

    act(() => {
      vi.advanceTimersByTime(AUTO_RETURN_LATEST_MS + 50);
    });
    expect(screen.queryByRole('button', { name: '回到最新字幕' })).toBeNull();
  });

  it('allows switching dual / mic-only / system-only during active recording and rolls back on failure', async () => {
    const updateCaptureChannels = vi.fn(async () => {});
    const bridge = makeMockBridge({ updateCaptureChannels });
    vi.spyOn(platformModule, 'getPlatformBridge').mockReturnValue(bridge);

    useRuntimeStore.getState().setRecordingStatus('recording');
    useRuntimeStore.getState().setRecordingSessionId('sess-1');

    render(<StudioView />);
    const micOnlyBtn = screen.getByRole('button', { name: '仅麦克风' }) as HTMLButtonElement;
    expect(micOnlyBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(micOnlyBtn);
    });
    expect(updateCaptureChannels).toHaveBeenCalledWith(true, false);
    expect(useAppStore.getState().settings.captureMicAudio).toBe(true);
    expect(useAppStore.getState().settings.captureSystemAudio).toBe(false);

    // Simulate failure when switching to system-only (e.g., user cancels browser share dialog)
    updateCaptureChannels.mockRejectedValueOnce(new Error('用户取消系统音频共享'));
    await expect(updateRecordingCaptureChannels(false, true)).rejects.toThrow(
      '用户取消系统音频共享',
    );
    // Settings must roll back cleanly to previous values
    expect(useAppStore.getState().settings.captureMicAudio).toBe(true);
    expect(useAppStore.getState().settings.captureSystemAudio).toBe(false);
  });

  it('validates WAV/MP3 filenames, extracts clean titles, and distinguishes correlated vs independent stereo', () => {
    expect(isSupportedImportAudioFilename('meeting.wav')).toBe(true);
    expect(isSupportedImportAudioFilename('podcast.MP3')).toBe(true);
    expect(isSupportedImportAudioFilename('notes.m4a')).toBe(false);
    expect(isSupportedImportAudioFilename('script.txt')).toBe(false);

    expect(extractSessionTitleFromFilename('C:\\Audio\\2026-周会复盘.mp3')).toBe('2026-周会复盘');
    expect(extractSessionTitleFromFilename('/tmp/demo.WAV')).toBe('demo');

    // Identical stereo channels -> correlated -> should NOT preserve dual track
    const n = 16000;
    const sameL = new Float32Array(n);
    const sameR = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = Math.sin((2 * Math.PI * 320 * i) / 16000) * 0.3;
      sameL[i] = s;
      sameR[i] = s;
    }
    expect(detectIndependentStereoChannels(sameL, sameR, 16000)).toBe(false);

    // Independent dual-track (L speaks first half, R speaks second half) -> preserve dual track
    const dualL = new Float32Array(n * 2);
    const dualR = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      dualL[i] = Math.sin((2 * Math.PI * 300 * i) / 16000) * 0.35;
      dualR[n + i] = Math.sin((2 * Math.PI * 520 * i) / 16000) * 0.35;
    }
    expect(detectIndependentStereoChannels(dualL, dualR, 16000)).toBe(true);
  });

  it('moves external search provider above native search in RoutingFailoverPanel and marks failed nodes', () => {
    const store = useAppStore.getState();
    store.updateSearchConfig('brave', {
      apiKey: 'BSA-test-key',
      endpoint: '',
      verified: true,
    });
    store.setSearchFailoverChain([LLM_NATIVE_SEARCH_ID, 'brave']);

    render(<RoutingFailoverPanel onNavigateTab={() => {}} />);

    // Click "上移优先级" on Brave Search (index 1 in search lane)
    const moveUpButtons = screen.getAllByRole('button', { name: '上移优先级' });
    const enabledMoveUp = moveUpButtons.filter((b) => !(b as HTMLButtonElement).disabled);
    expect(enabledMoveUp.length).toBeGreaterThan(0);
    fireEvent.click(enabledMoveUp[enabledMoveUp.length - 1]);

    const after = useAppStore.getState();
    expect(after.searchFailoverChain).toEqual(['brave', LLM_NATIVE_SEARCH_ID]);
    const effective = getEffectiveSearchChain(after, false);
    expect(effective[0]?.key).toBe('brave');

    // When Brave has verified: false, RoutingFailoverPanel surfaces an explicit skip badge
    act(() => {
      useAppStore.getState().updateSearchConfig('brave', { verified: false });
    });
    expect(screen.getByText('检测失败·运行时跳过')).toBeTruthy();
  });

  it('respects prefers-reduced-motion on countdown ring while keeping summary spinner intact', () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src/styles/apple-tokens.css'),
      'utf8',
    );
    expect(css).toContain('.vk-countdown-ring');
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*\.vk-countdown-ring/);

    const summaryTsx = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/SummaryView.tsx'),
      'utf8',
    );
    expect(summaryTsx).toContain('animate-spin');
    expect(summaryTsx).not.toContain('animate-spin motion-reduce:animate-none');
  });

  it('sends system glossary hotwords to Qwen3-ASR and enables native ITN on DashScope without extra local hacks', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockBridge = makeMockBridge({
      proxyHttp: vi.fn(async (req) => {
        capturedBodies.push(JSON.parse(req.bodyText || '{}') as Record<string, unknown>);
        return {
          ok: true,
          status: 200,
          bodyText: JSON.stringify({ choices: [{ message: { content: 'Azure WAF CVE-2026-14278' } }] }),
        };
      }),
    });

    // 1. DashScope endpoint -> system hotwords + asr_options.enable_itn
    await transcribeWithChineseCloud(
      {
        providerId: 'qwen3-asr',
        config: {
          apiKey: 'sk-test',
          endpoint: '',
          model: 'qwen3-asr-flash',
          region: '',
          appId: '',
          apiSecret: '',
          command: '',
        },
        language: 'auto',
        wav16kMono: new Uint8Array([1, 2, 3, 4]),
        glossaryHint: 'Azure, WAF, CVE, .NET Framework',
      },
      mockBridge,
    );
    expect(capturedBodies[0].asr_options).toEqual({ enable_itn: true });
    expect((capturedBodies[0].messages as Array<{ role: string; content: unknown }>)[0]).toEqual({
      role: 'system',
      content: 'Azure, WAF, CVE, .NET Framework',
    });

    // 2. Self-hosted vLLM Qwen3-ASR-1.7B -> system hotwords, no DashScope-only asr_options
    await transcribeWithChineseCloud(
      {
        providerId: 'qwen3-asr',
        config: {
          apiKey: '',
          endpoint: 'http://127.0.0.1:8000/v1/chat/completions',
          model: 'Qwen/Qwen3-ASR-1.7B',
          region: '',
          appId: '',
          apiSecret: '',
          command: '',
        },
        language: 'auto',
        wav16kMono: new Uint8Array([1, 2, 3, 4]),
        glossaryHint: 'Azure, WAF',
      },
      mockBridge,
    );
    expect(capturedBodies[1].asr_options).toBeUndefined();
    expect((capturedBodies[1].messages as Array<{ role: string; content: unknown }>)[0]).toEqual({
      role: 'system',
      content: 'Azure, WAF',
    });
  });

  it('coalesces adjacent same-channel pending audio chunks under load instead of dropping speech', () => {
    const queue = [
      {
        sessionId: 's1',
        channel: 'mic' as const,
        micSamples: new Float32Array([0.1, 0.2]),
        sysSamples: new Float32Array(0),
        sampleRate: 16000,
        startMs: 1000,
        endMs: 4000,
      },
      {
        sessionId: 's1',
        channel: 'sys' as const,
        micSamples: new Float32Array(0),
        sysSamples: new Float32Array([0.3, 0.4]),
        sampleRate: 16000,
        startMs: 2000,
        endMs: 5000,
      },
      {
        sessionId: 's1',
        channel: 'mic' as const,
        micSamples: new Float32Array([0.5, 0.6]),
        sysSamples: new Float32Array(0),
        sampleRate: 16000,
        startMs: 4500,
        endMs: 8000,
      },
    ];

    expect(coalescePendingAudioChunks(queue, 25_000)).toBe(true);
    expect(queue).toHaveLength(2);
    expect(queue[0].channel).toBe('mic');
    expect(Array.from(queue[0].micSamples)).toEqual([
      expect.closeTo(0.1),
      expect.closeTo(0.2),
      expect.closeTo(0.5),
      expect.closeTo(0.6),
    ]);
    expect(queue[0].startMs).toBe(1000);
    expect(queue[0].endMs).toBe(8000);
    expect(queue[1].channel).toBe('sys');
    // No remaining mergeable pair
    expect(coalescePendingAudioChunks(queue, 25_000)).toBe(false);
  });

  it('refines multi-segment window, blocks cross-speaker merge, preserves userEdited, and holds unfinished tail', () => {
    const sid = 'sess-refine-1';
    useAppStore.getState().upsertSession({
      id: sid,
      title: 'Refinement Test',
      createdAt: Date.now(),
      durationMs: 8000,
      sourceLanguage: 'auto',
      targetLanguage: 'en-US',
      sampleRate: 16000,
      channels: 2,
      hasSystemAudio: true,
      hasMicAudio: true,
      speakerNames: { me: '我方 (麦克风)', remote: '对方 (系统音)' },
      segments: [],
    });

    // Seed 5 segments: seg1 (userEdited), seg2+seg3 (remote fragments with fake period), seg4 (me), seg5 (me unfinished)
    const segs = [
      {
        id: 'seg-1',
        speakerId: 'me',
        speakerLabel: '我方 (麦克风)',
        speakerRole: 'me' as const,
        startMs: 0,
        endMs: 1000,
        text: '我手动改过的句子',
        userEdited: true,
      },
      {
        id: 'seg-2',
        speakerId: 'remote',
        speakerLabel: '对方 (系统音)',
        speakerRole: 'remote' as const,
        startMs: 1200,
        endMs: 3000,
        text: '我们部署了第。',
      },
      {
        id: 'seg-3',
        speakerId: 'remote',
        speakerLabel: '对方 (系统音)',
        speakerRole: 'remote' as const,
        startMs: 3100,
        endMs: 4800,
        text: '三方的沃服，编号二零二六杠幺四二七八。',
      },
      {
        id: 'seg-4',
        speakerId: 'me',
        speakerLabel: '我方 (麦克风)',
        speakerRole: 'me' as const,
        startMs: 5000,
        endMs: 6500,
        text: '收到。',
      },
      {
        id: 'seg-5',
        speakerId: 'me',
        speakerLabel: '我方 (麦克风)',
        speakerRole: 'me' as const,
        startMs: 6600,
        endMs: 7800,
        text: '然后我们呢就是希望',
      },
    ];
    for (const s of segs) {
      useAppStore.getState().appendSegment(sid, s);
    }

    // selectRefinementWindow stops at userEdited seg-1 and includes it as read-only context
    const win = selectRefinementWindow(useAppStore.getState().sessions.find((s) => s.id === sid)!.segments);
    expect(win.contextSegments.map((s) => s.id)).toEqual(['seg-1']);
    expect(win.targetSegments.map((s) => s.id)).toEqual(['seg-2', 'seg-3', 'seg-4', 'seg-5']);

    // Boundary-aware check: 4 segments ending mid-sentence (no punctuation, same speaker) waits unless timed out
    expect(shouldTriggerRefinementNow(win.targetSegments, Date.now(), Date.now())).toBe(false);
    expect(shouldTriggerRefinementNow(win.targetSegments, Date.now() - 23_000, Date.now())).toBe(true);

    // Parser rejects cross-speaker merge
    const crossRejected = parseRefinementResponse(
      JSON.stringify({
        items: [{ sourceIds: ['seg-3', 'seg-4'], text: 'BAD CROSS MERGE', pendingTail: false }],
      }),
      win.targetSegments,
    );
    expect(crossRejected).toHaveLength(0);

    // Parser merges same-speaker fragments and preserves pendingTail only on final item
    const parsed = parseRefinementResponse(
      JSON.stringify({
        items: [
          {
            sourceIds: ['seg-2', 'seg-3'],
            text: '我们部署了第三方的 WAF，编号 2026-14278。',
            translation: 'We deployed a third-party WAF, ID 2026-14278.',
            pendingTail: false,
          },
          {
            sourceIds: ['seg-5'],
            text: '然后我们呢就是希望',
            pendingTail: true,
          },
        ],
      }),
      win.targetSegments,
    );

    expect(parsed).toHaveLength(2);
    expect(parsed[0].sourceIds).toEqual(['seg-2', 'seg-3']);
    expect(parsed[1].pendingTail).toBe(true);

    // Apply refinement to store: seg-2+seg-3 merged & marked refined, seg-5 stays unrefined (pendingTail), seg-1 untouched
    useAppStore.getState().applySegmentRefinement(
      sid,
      parsed.map((item) => ({
        replaceIds: item.sourceIds,
        text: item.text,
        translation: item.translation,
        markRefined: !item.pendingTail,
      })),
    );

    const updated = useAppStore.getState().sessions.find((s) => s.id === sid)!.segments;
    expect(updated.map((s) => s.id)).toEqual(['seg-1', 'seg-2', 'seg-4', 'seg-5']);
    expect(updated[0].text).toBe('我手动改过的句子');
    expect(updated[1].text).toBe('我们部署了第三方的 WAF，编号 2026-14278。');
    expect(updated[1].translation).toBe('We deployed a third-party WAF, ID 2026-14278.');
    expect(updated[1].endMs).toBe(4800);
    expect(updated[1].refined).toBe(true);
    expect(updated[3].refined).toBe(false);
  });
});
