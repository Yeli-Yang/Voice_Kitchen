// @vitest-environment jsdom
import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StudioView, AUTO_RETURN_LATEST_MS } from '../src/components/StudioView';
import {
  detectIndependentStereoChannels,
  extractSessionTitleFromFilename,
  isSupportedImportAudioFilename,
} from '../src/services/recording/import-audio';
import { updateRecordingCaptureChannels } from '../src/services/recording-controller';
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
});
