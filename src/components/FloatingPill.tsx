import { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  ArrowDown,
  Camera,
  ChevronDown,
  ChevronUp,
  Languages,
  Captions,
  Mic,
  Square,
  Pause,
  Play,
  X,
} from 'lucide-react';
import { useAppStore } from '../store/app-store';
import {
  INITIAL_SCREEN_ASSISTANT_STATE,
  useRuntimeStore,
  type InterimSegment,
  type ScreenAssistantState,
} from '../store/runtime-store';
import { formatTimestamp } from '../utils/time';
import {
  RECORDING_LIMIT_WARNING_MS,
  pauseRecordingSession,
  resumeRecordingSession,
  startRecordingSession,
  stopRecordingSession,
} from '../services/recording-controller';
import { triggerScreenCaptureAnalysis } from '../services/screen-assistant';
import { computeVisionOverlayHeight } from '../utils/overlay-layout';
import { getPlatformBridge } from '../services/platform';
import { isTauriEnvironment } from '../services/platform/platform-bridge';
import type { TranscriptSegment } from '../types/domain';
import { APPLE_SPRING_CRISP } from './SpringPrimitives';
import { ScreenAssistantCard } from './ScreenAssistantCard';
import { WaveformVisualizer } from './WaveformVisualizer';

interface FloatingPillProps {
  isStandaloneWindow?: boolean;
  isPipWindow?: boolean;
  defaultExpanded?: boolean;
}

const EMPTY_INTERIMS: Partial<Record<'mic' | 'sys', InterimSegment>> = {};
const EMPTY_STREAMING: Record<string, string> = {};

interface OverlaySyncedState {
  recordingStatus: 'idle' | 'starting' | 'recording' | 'paused';
  recordingDurationMs: number;
  micLevel: number;
  sysLevel: number;
  liveSttEnabled: boolean;
  liveTranslateEnabled: boolean;
  recentSegments: TranscriptSegment[];
  interimSegments?: InterimSegment[];
  pipelineError?: string | null;
  retranscribingSessionId?: string | null;
  importingAudio?: boolean;
  screenAssistant?: ScreenAssistantState;
  screenToast?: string | null;
  theme?: 'light' | 'dark';
}

function getSpeakerDotColor(role?: 'me' | 'remote' | 'unknown'): string {
  if (role === 'me') return 'var(--vk-accent)';
  if (role === 'unknown') return 'var(--vk-orange)';
  return 'var(--vk-indigo)';
}

/**
 * 置于桌面上层的灵动胶囊悬浮窗：
 * - 收起态：录音红点、时长、双轨微波形、展开/停止按钮
 * - 展开态：直接切换「实时 STT 字幕」与「实时翻译」开关，实时滚动显示发言人与双语译文
 */
export function FloatingPill({
  isStandaloneWindow = false,
  isPipWindow = false,
  defaultExpanded = false,
}: FloatingPillProps) {
  const [expanded, setExpanded] = useState(
    () => defaultExpanded || isPipWindow || (isStandaloneWindow && typeof window !== 'undefined' && window.innerHeight >= 180),
  );
  const [syncedState, setSyncedState] = useState<OverlaySyncedState | null>(null);
  const liveSttEnabledSetting = useAppStore((s) => s.settings.liveSttEnabled);
  const liveTranslateEnabledSetting = useAppStore((s) => s.settings.liveTranslateEnabled);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const isRemoteOverlay = isStandaloneWindow && isTauriEnvironment();
  const localRecentKey = useAppStore((s) => {
    if (isRemoteOverlay) return '';
    const active = s.sessions.find((item) => item.id === s.activeSessionId) ?? s.sessions[0];
    return (active?.segments.slice(-25) ?? [])
      .map((seg) => `${seg.id}:${seg.text}:${seg.translation ?? ''}`)
      .join('|');
  });
  const localRecentSegments = isRemoteOverlay
    ? []
    : ((
        useAppStore
          .getState()
          .sessions.find((s) => s.id === useAppStore.getState().activeSessionId) ??
        useAppStore.getState().sessions[0]
      )?.segments.slice(-25) ?? []);
  void localRecentKey;

  const pillListRef = useRef<HTMLDivElement | null>(null);
  const compactSubtitleRef = useRef<HTMLDivElement | null>(null);
  const compactStickBottomRef = useRef(true);
  const pillStickBottomRef = useRef(true);
  const pillProgrammaticScrollUntilRef = useRef(0);
  const pillAutoReturnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pillShowScrollBottom, setPillShowScrollBottom] = useState(false);

  const localStatus = useRuntimeStore((s) => (isRemoteOverlay ? 'idle' : s.recordingStatus));
  const localDurationMs = useRuntimeStore((s) =>
    isRemoteOverlay ? 0 : Math.floor(s.recordingDurationMs / 500) * 500,
  );
  const localPipelineError = useRuntimeStore((s) => (isRemoteOverlay ? null : s.pipelineError));
  const localRetranscribingId = useRuntimeStore((s) =>
    isRemoteOverlay ? null : s.retranscribingSessionId,
  );
  const localImportingAudio = useRuntimeStore((s) =>
    isRemoteOverlay ? false : s.importingAudio,
  );
  const localInterimsMap = useRuntimeStore((s) => (isRemoteOverlay ? EMPTY_INTERIMS : s.interimSegments));
  const localStreamingMap = useRuntimeStore((s) =>
    isRemoteOverlay ? EMPTY_STREAMING : s.streamingTranslations,
  );
  const localScreenAssistant = useRuntimeStore((s) =>
    isRemoteOverlay ? INITIAL_SCREEN_ASSISTANT_STATE : s.screenAssistant,
  );
  const localScreenToast = useRuntimeStore((s) => (isRemoteOverlay ? null : s.screenToast));
  const localRecordingSessionId = useRuntimeStore((s) =>
    isRemoteOverlay ? null : s.recordingSessionId,
  );
  const localActiveSessionId = useAppStore((s) =>
    isRemoteOverlay ? '' : (s.activeSessionId ?? s.sessions[0]?.id ?? ''),
  );
  const webSnipPending = useRuntimeStore((s) =>
    isPipWindow ? Boolean(s.webSnipRequest) : false,
  );

  useEffect(() => {
    if (!isRemoteOverlay) return;
    let cancelled = false;
    let unlistenState: (() => void) | undefined;
    let unlistenExpanded: (() => void) | undefined;
    void import('@tauri-apps/api/event').then(async ({ listen, emit }) => {
      const fnState = await listen<OverlaySyncedState>('vk-overlay-state', (ev) => {
        setSyncedState(ev.payload);
        if (ev.payload.theme) {
          document.documentElement.setAttribute('data-theme', ev.payload.theme);
        }
      });
      const fnExpanded = await listen<boolean>('vk-overlay-expanded', (ev) => {
        setExpanded(Boolean(ev.payload));
      });
      if (cancelled) {
        fnState();
        fnExpanded();
      } else {
        unlistenState = fnState;
        unlistenExpanded = fnExpanded;
        await emit('vk-overlay-ready');
      }
    });
    return () => {
      cancelled = true;
      unlistenState?.();
      unlistenExpanded?.();
    };
  }, [isRemoteOverlay]);

  const recordingStatus = isRemoteOverlay
    ? (syncedState?.recordingStatus ?? localStatus)
    : localStatus;
  const recordingDurationMs = isRemoteOverlay
    ? (syncedState?.recordingDurationMs ?? localDurationMs)
    : localDurationMs;
  const micLevel = isRemoteOverlay ? (syncedState?.micLevel ?? 0) : 0;
  const sysLevel = isRemoteOverlay ? (syncedState?.sysLevel ?? 0) : 0;
  const liveSttEnabled = isRemoteOverlay
    ? (syncedState?.liveSttEnabled ?? liveSttEnabledSetting)
    : liveSttEnabledSetting;
  const liveTranslateEnabled = isRemoteOverlay
    ? (syncedState?.liveTranslateEnabled ?? liveTranslateEnabledSetting)
    : liveTranslateEnabledSetting;
  const displayPipelineError = isRemoteOverlay
    ? (syncedState?.pipelineError ?? null)
    : localPipelineError;
  const isRetranscribing = Boolean(
    isRemoteOverlay ? syncedState?.retranscribingSessionId : localRetranscribingId,
  );
  const isImportingAudio = Boolean(
    isRemoteOverlay ? syncedState?.importingAudio : localImportingAudio,
  );
  const localScopedSessionId =
    localStatus !== 'idle' && localRecordingSessionId
      ? localRecordingSessionId
      : localActiveSessionId;
  const scopedLocalScreenAssistant: ScreenAssistantState =
    localScreenAssistant.visible &&
    (!localScreenAssistant.sessionId ||
      !localScopedSessionId ||
      localScreenAssistant.sessionId === localScopedSessionId)
      ? localScreenAssistant
      : INITIAL_SCREEN_ASSISTANT_STATE;
  const screenAssistant: ScreenAssistantState = isRemoteOverlay
    ? (syncedState?.screenAssistant ?? INITIAL_SCREEN_ASSISTANT_STATE)
    : scopedLocalScreenAssistant;
  const screenToast = isRemoteOverlay ? (syncedState?.screenToast ?? null) : localScreenToast;
  const bridge = getPlatformBridge();
  const canCaptureScreen = Boolean(bridge.startInteractiveSnip || bridge.captureScreenKeyframe);
  const isMac = bridge.platformName === 'macos';

  const recentSegments = isRemoteOverlay
    ? (syncedState?.recentSegments ?? [])
    : localRecentSegments.map((seg) => {
        const draft = localStreamingMap[`${localActiveSessionId}:${seg.id}`];
        return draft && !seg.translation ? { ...seg, translation: draft } : seg;
      });
  const interimSegments = isRemoteOverlay
    ? (syncedState?.interimSegments ?? [])
    : Object.values(localInterimsMap).filter((item): item is InterimSegment => Boolean(item && item.text.trim()));
  const recentSegmentsScrollKey = `${recentSegments
    .map((s) => `${s.id}:${s.text}:${s.translation ?? ''}`)
    .join('|')}|${interimSegments.map((i) => `${i.channel}:${i.text}`).join('|')}`;
  const nearLimit =
    recordingStatus !== 'idle' && recordingDurationMs >= RECORDING_LIMIT_WARNING_MS;

  const clearPillAutoReturn = () => {
    if (pillAutoReturnTimerRef.current) {
      clearTimeout(pillAutoReturnTimerRef.current);
      pillAutoReturnTimerRef.current = null;
    }
  };

  const pillScrollToBottom = () => {
    clearPillAutoReturn();
    pillProgrammaticScrollUntilRef.current = Date.now() + 300;
    const el = pillListRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    pillStickBottomRef.current = true;
    setPillShowScrollBottom(false);
  };

  const schedulePillAutoReturn = () => {
    clearPillAutoReturn();
    pillAutoReturnTimerRef.current = setTimeout(() => {
      pillScrollToBottom();
    }, 10_000);
  };

  const handlePillListScroll = () => {
    if (Date.now() < pillProgrammaticScrollUntilRef.current) return;
    const el = pillListRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (nearBottom) {
      clearPillAutoReturn();
      pillStickBottomRef.current = true;
      setPillShowScrollBottom(false);
    } else {
      pillStickBottomRef.current = false;
      setPillShowScrollBottom(recentSegments.length > 1);
      schedulePillAutoReturn();
    }
  };

  useEffect(() => {
    const el = pillListRef.current;
    if (!expanded || !el || !pillStickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [expanded, recentSegmentsScrollKey]);

  useEffect(() => {
    const el = compactSubtitleRef.current;
    if (expanded || !el) return;
    if (compactStickBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [expanded, recentSegmentsScrollKey]);

  useEffect(() => {
    return () => clearPillAutoReturn();
  }, []);

  const dispatchAction = async (
    action:
      | 'start'
      | 'pause'
      | 'resume'
      | 'stop'
      | 'toggle-stt'
      | 'toggle-translate'
      | 'capture-screen'
      | 'dismiss-assistant'
      | 'toggle-assistant-collapse',
  ) => {
    if (isRemoteOverlay) {
      const { emit } = await import('@tauri-apps/api/event');
      await emit('vk-overlay-action', action);
      return;
    }
    switch (action) {
      case 'start':
        await startRecordingSession().catch((err) => {
          useRuntimeStore
            .getState()
            .setPipelineStatus(null, err instanceof Error ? err.message : String(err));
        });
        break;
      case 'pause':
        await pauseRecordingSession();
        break;
      case 'resume':
        await resumeRecordingSession();
        break;
      case 'stop':
        await stopRecordingSession({ keepOverlay: true });
        break;
      case 'toggle-stt':
        updateSettings({ liveSttEnabled: !liveSttEnabledSetting });
        break;
      case 'toggle-translate':
        updateSettings({ liveTranslateEnabled: !liveTranslateEnabledSetting });
        break;
      case 'capture-screen':
        void triggerScreenCaptureAnalysis();
        break;
      case 'dismiss-assistant':
        useRuntimeStore.getState().dismissScreenAssistant();
        break;
      case 'toggle-assistant-collapse':
        useRuntimeStore.getState().toggleScreenAssistantCollapsed();
        break;
    }
  };

  const handleToggleExpand = async () => {
    const next = !expanded;
    setExpanded(next);
    useRuntimeStore.getState().setOverlayExpanded(next);
    if (isRemoteOverlay) {
      const { emit } = await import('@tauri-apps/api/event');
      await emit('vk-overlay-action', next ? 'set-expanded' : 'set-collapsed');
    }
    if (isStandaloneWindow) {
      const targetHeight = computeVisionOverlayHeight(
        next,
        screenAssistant.visible,
        screenAssistant.collapsed,
      );
      await getPlatformBridge().setOverlayVisible(true, next, targetHeight).catch(() => {});
    }
  };

  const fullWidth = isStandaloneWindow || isPipWindow;

  const handleDragPointerDown = (e: React.PointerEvent) => {
    if (!isStandaloneWindow || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea, [data-no-drag="true"]')) return;
    void import('@tauri-apps/api/window').then(({ getCurrentWindow }) =>
      getCurrentWindow().startDragging(),
    );
  };

  // 缩小态（双行动态字幕形态）：
  // - 开启翻译且当前句有译文：第 1 行原文 + 第 2 行译文
  // - 否则：2 行原文（line-clamp-2）
  const latestInterim =
    interimSegments.length > 0
      ? interimSegments.reduce((a, b) => (b.updatedAt >= a.updatedAt ? b : a))
      : null;
  const latestFinal = recentSegments.length > 0 ? recentSegments[recentSegments.length - 1] : null;
  const compactSubtitle = (() => {
    const source = latestInterim ?? latestFinal;
    if (!source) return null;
    const translation =
      liveTranslateEnabled && source.translation?.trim() ? source.translation.trim() : '';
    return {
      text: source.text,
      translation,
      speakerLabel: source.speakerLabel,
      speakerRole: source.speakerRole,
      isLive: source === latestInterim,
    };
  })();

  const containerClassName = isStandaloneWindow
    ? 'vk-overlay-surface h-full w-full flex flex-col overflow-hidden select-none'
    : 'vk-glass-pill overflow-hidden select-none';
  const containerStyle: React.CSSProperties = isStandaloneWindow
    ? { borderRadius: 20 }
    : {
        borderRadius: expanded ? 22 : 24,
        width: fullWidth ? '100%' : 'min(32.5rem, 92vw)',
      };

  const handleCompactSubtitleScroll = () => {
    const el = compactSubtitleRef.current;
    if (!el) return;
    compactStickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16;
  };

  const innerContent = (
    <>
      {/* 顶部栏：放大态显示波形与控制，缩小态呈现多行可滚动动态双语/原文字幕条 */}
      <div
        onPointerDown={handleDragPointerDown}
        className={`flex items-center justify-between gap-2.5 px-3.5 ${
          expanded ? 'py-2.5' : 'py-2 min-h-[88px]'
        } ${isStandaloneWindow ? 'cursor-grab active:cursor-grabbing' : ''}`}
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                recordingStatus === 'recording' ? 'animate-pulse motion-reduce:animate-none' : ''
              }`}
              style={{
                background:
                  recordingStatus === 'recording'
                    ? 'var(--vk-red)'
                    : recordingStatus === 'paused'
                      ? 'var(--vk-orange)'
                      : 'var(--vk-text-tertiary)',
              }}
            />
            <span
              className="font-mono text-[13px] font-semibold tabular-nums shrink-0"
              style={nearLimit ? { color: 'var(--vk-orange)' } : undefined}
              title={nearLimit ? '已连续录音超 2 小时，请留意磁盘剩余空间' : undefined}
            >
              {formatTimestamp(recordingDurationMs)}
            </span>
          </div>

          {expanded ? (
            <WaveformVisualizer
              micLevel={micLevel}
              sysLevel={sysLevel}
              subscribeRuntime={!isRemoteOverlay}
              subscribeOverlayLevels={isRemoteOverlay}
              active={recordingStatus === 'recording'}
              compact
            />
          ) : compactSubtitle ? (
            <div
              ref={compactSubtitleRef}
              onScroll={handleCompactSubtitleScroll}
              className="min-w-0 flex-1 max-h-[76px] overflow-y-auto overscroll-contain pr-1"
            >
              {compactSubtitle.translation ? (
                <div className="flex flex-col justify-center gap-0.5">
                  <div className="flex items-start gap-1.5 min-w-0">
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0 mt-[7px]"
                      style={{
                        background: getSpeakerDotColor(compactSubtitle.speakerRole),
                      }}
                    />
                    <span
                      className={`text-[13.5px] font-medium leading-[1.42] break-words ${
                        compactSubtitle.isLive ? 'opacity-80' : ''
                      }`}
                      style={{ color: 'var(--vk-text-primary)' }}
                    >
                      {compactSubtitle.text}
                    </span>
                  </div>
                  <div
                    className={`text-[13px] font-semibold leading-[1.42] pl-3 break-words ${
                      compactSubtitle.isLive ? 'opacity-85' : ''
                    }`}
                    style={{ color: 'var(--vk-indigo)' }}
                  >
                    {compactSubtitle.translation}
                  </div>
                </div>
              ) : (
                <div className="flex items-start gap-1.5 min-w-0">
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0 mt-[7px]"
                    style={{
                      background: getSpeakerDotColor(compactSubtitle.speakerRole),
                    }}
                  />
                  <span
                    className={`text-[13.5px] font-medium leading-[1.45] break-words ${
                      compactSubtitle.isLive ? 'opacity-85' : ''
                    }`}
                    style={{ color: 'var(--vk-text-primary)' }}
                  >
                    {compactSubtitle.text}
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <WaveformVisualizer
                micLevel={micLevel}
                sysLevel={sysLevel}
                subscribeRuntime={!isRemoteOverlay}
                subscribeOverlayLevels={isRemoteOverlay}
                active={recordingStatus === 'recording'}
                compact
              />
              <span
                className="text-xs truncate"
                style={{ color: 'var(--vk-text-tertiary)' }}
              >
                {liveTranslateEnabled ? '等待双语实时字幕…' : '等待实时字幕…'}
              </span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0" data-no-drag="true">
          {canCaptureScreen && (
            <button
              type="button"
              onClick={() => void dispatchAction('capture-screen')}
              className="vk-pressable p-1.5 rounded-full text-white"
              style={{ background: 'var(--vk-indigo)' }}
              title={isMac ? '一键抓屏实时分析（快捷键 Option+A）' : '一键抓屏实时分析（快捷键 Alt+A）'}
              aria-label="抓屏实时分析"
            >
              <Camera className="w-3.5 h-3.5" />
            </button>
          )}
          {recordingStatus === 'idle' ? (
            <button
              type="button"
              disabled={isRetranscribing || isImportingAudio}
              onClick={() => void dispatchAction('start')}
              className="vk-pressable p-1.5 rounded-full text-white disabled:opacity-45"
              style={{ background: 'var(--vk-red)' }}
              title={
                isImportingAudio
                  ? '正在导入音频，请稍候'
                  : isRetranscribing
                    ? '正在重新转写，请稍候'
                    : '开始录音'
              }
              aria-label={
                isImportingAudio
                  ? '正在导入音频，暂不可开始录音'
                  : isRetranscribing
                    ? '正在重新转写，暂不可开始录音'
                    : '开始录音'
              }
            >
              <Mic className="w-3.5 h-3.5" />
            </button>
          ) : recordingStatus === 'recording' ? (
            <button
              type="button"
              onClick={() => void dispatchAction('pause')}
              className="vk-pressable p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10"
              title="暂停"
              aria-label="暂停录音"
            >
              <Pause className="w-3.5 h-3.5" />
            </button>
          ) : recordingStatus === 'paused' ? (
            <button
              type="button"
              onClick={() => void dispatchAction('resume')}
              className="vk-pressable p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10"
              title="继续"
              aria-label="继续录音"
            >
              <Play className="w-3.5 h-3.5" />
            </button>
          ) : null}

          {recordingStatus !== 'idle' && (
            <button
              type="button"
              onClick={() => void dispatchAction('stop')}
              className="vk-pressable p-1.5 rounded-full text-white"
              style={{ background: 'var(--vk-red)' }}
              title={recordingStatus === 'starting' ? '取消启动' : '停止录音'}
              aria-label={recordingStatus === 'starting' ? '取消启动录音' : '停止录音'}
            >
              <Square className="w-3 h-3 fill-current" />
            </button>
          )}

          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? '收起悬浮窗' : '展开字幕与翻译开关'}
            onClick={() => void handleToggleExpand()}
            className="vk-pressable p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10"
            title={expanded ? '收起' : '展开字幕'}
          >
            {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          {isStandaloneWindow && (
            <button
              type="button"
              onClick={() => {
                setExpanded(false);
                useRuntimeStore.getState().setOverlayExpanded(false);
                if (isRemoteOverlay) {
                  void import('@tauri-apps/api/event').then(({ emit }) =>
                    emit('vk-overlay-action', 'hide-overlay'),
                  );
                } else {
                  void getPlatformBridge().setOverlayVisible(false, false);
                }
              }}
              className="vk-pressable p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10"
              title="隐藏悬浮窗"
              aria-label="隐藏悬浮窗"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Document PiP 期间若主页面正处于截图框选态，给出可点击拉回主窗口的轻量引导 */}
      {isPipWindow && webSnipPending && (
        <div className="shrink-0 px-3 pb-2" data-no-drag="true">
          <button
            type="button"
            onClick={() => {
              try {
                window.focus();
              } catch {
                // ignore
              }
            }}
            className="vk-pressable w-full px-2.5 py-1.5 rounded-xl text-[11px] font-medium border text-left flex items-center justify-between gap-2"
            style={{
              background: 'var(--vk-indigo-soft)',
              color: 'var(--vk-indigo)',
              borderColor: 'var(--vk-indigo)',
            }}
          >
            <span>正在主页面框选截图区域…</span>
            <span className="underline shrink-0">切回主窗口</span>
          </button>
        </div>
      )}

      {/* 跨平台实时视觉分析卡片与轻提示 */}
      {(screenToast || screenAssistant.visible) && (
        <div className="shrink-0 px-3 pb-2.5" data-no-drag="true">
          {screenToast && !screenAssistant.visible && (
            <div
              className="px-2.5 py-1.5 rounded-xl text-[11px] font-medium border"
              style={{
                background: 'var(--vk-indigo-soft)',
                color: 'var(--vk-indigo)',
                borderColor: 'var(--vk-indigo)',
              }}
            >
              {screenToast}
            </div>
          )}
          <ScreenAssistantCard
            state={screenAssistant}
            compact
            onCaptureAgain={canCaptureScreen ? () => void dispatchAction('capture-screen') : undefined}
            onToggleCollapse={() => void dispatchAction('toggle-assistant-collapse')}
            onDismiss={() => void dispatchAction('dismiss-assistant')}
          />
        </div>
      )}

      {/* 展开区：实时 STT 字幕 & 实时翻译开关 + 双语滚动字幕 */}
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            key="pill-expanded"
            initial={isStandaloneWindow ? { opacity: 0 } : { opacity: 0, height: 0 }}
            animate={isStandaloneWindow ? { opacity: 1 } : { opacity: 1, height: 'auto' }}
            exit={isStandaloneWindow ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={APPLE_SPRING_CRISP}
            className="px-3.5 pb-3.5 pt-1 border-t flex-1 min-h-0 flex flex-col"
            style={{ borderColor: 'var(--vk-border)' }}
          >
            <div className="shrink-0 flex items-center gap-2 mb-2.5">
              <button
                type="button"
                aria-pressed={liveSttEnabled}
                onClick={() => void dispatchAction('toggle-stt')}
                className="vk-pressable flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[13px] font-medium border"
                style={{
                  background: liveSttEnabled ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
                  color: liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                  borderColor: liveSttEnabled ? 'var(--vk-accent)' : 'transparent',
                }}
              >
                <Captions className="w-3.5 h-3.5" />
                实时字幕
              </button>
              <button
                type="button"
                aria-pressed={liveTranslateEnabled}
                onClick={() => void dispatchAction('toggle-translate')}
                className="vk-pressable flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[13px] font-medium border"
                style={{
                  background: liveTranslateEnabled ? 'var(--vk-indigo-soft)' : 'var(--vk-surface-subtle)',
                  color: liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)',
                  borderColor: liveTranslateEnabled ? 'var(--vk-indigo)' : 'transparent',
                }}
              >
                <Languages className="w-3.5 h-3.5" />
                实时翻译
              </button>
            </div>

            {nearLimit && (
              <div
                className="mb-2 px-2.5 py-1.5 rounded-lg text-[11px]"
                style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
              >
                已连续录音超 2 小时，请留意磁盘剩余空间
              </div>
            )}

            {displayPipelineError && (
              <div
                className="mb-2 px-2.5 py-1.5 rounded-lg text-[11px]"
                style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
              >
                {displayPipelineError}
              </div>
            )}

            <div className="relative">
              <div
                ref={pillListRef}
                onScroll={handlePillListScroll}
                onWheel={() => {
                  if (!pillStickBottomRef.current) schedulePillAutoReturn();
                }}
                onTouchMove={() => {
                  if (!pillStickBottomRef.current) schedulePillAutoReturn();
                }}
                className={`${isPipWindow ? 'max-h-56' : 'max-h-52'} overflow-y-auto space-y-2 pr-1 text-[13.5px] leading-[1.48]`}
              >
                {recentSegments.length === 0 && interimSegments.length === 0 ? (
                  <div className="py-4 text-center" style={{ color: 'var(--vk-text-tertiary)' }}>
                    {liveSttEnabled || liveTranslateEnabled
                      ? '等待说话，字幕将自动出现…'
                      : '仅录音中（未开启实时字幕）'}
                  </div>
                ) : (
                  <>
                    {recentSegments.map((seg) => (
                      <div
                        key={seg.id}
                        className="rounded-xl px-2.5 py-1.5"
                        style={{ background: 'var(--vk-surface-subtle)' }}
                      >
                        <span
                          className="font-semibold mr-1.5"
                          style={{
                            color: getSpeakerDotColor(seg.speakerRole),
                          }}
                        >
                          {seg.speakerLabel}：
                        </span>
                        <span>{seg.text}</span>
                        {liveTranslateEnabled && seg.translation && (
                          <div className="mt-1 text-[13px] leading-[1.45]" style={{ color: 'var(--vk-text-secondary)' }}>
                            → {seg.translation}
                          </div>
                        )}
                      </div>
                    ))}
                    {interimSegments.map((interim) => (
                      <div
                        key={`pill-interim-${interim.channel}`}
                        className="rounded-xl px-2.5 py-1.5 border border-dashed"
                        style={{
                          background: 'var(--vk-surface-subtle)',
                          borderColor: getSpeakerDotColor(interim.speakerRole),
                        }}
                      >
                        <span
                          className="font-semibold mr-1.5"
                          style={{
                            color: getSpeakerDotColor(interim.speakerRole),
                          }}
                        >
                          {interim.speakerLabel}（实时）：
                        </span>
                        <span className="opacity-85">{interim.text}</span>
                        {liveTranslateEnabled && interim.translation && (
                          <div className="mt-1 text-[13px] leading-[1.45] opacity-85" style={{ color: 'var(--vk-text-secondary)' }}>
                            → {interim.translation}
                          </div>
                        )}
                      </div>
                    ))}
                  </>
                )}
              </div>
              {pillShowScrollBottom && (
                <button
                  type="button"
                  onClick={pillScrollToBottom}
                  className="vk-pressable absolute bottom-1 right-1 px-2 py-0.5 rounded-full text-[10px] font-semibold text-white shadow inline-flex items-center gap-0.5"
                  style={{ background: 'var(--vk-accent)' }}
                >
                  <ArrowDown className="w-2.5 h-2.5" /> 最新
                </button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );

  if (isStandaloneWindow) {
    return (
      <div className={containerClassName} style={containerStyle}>
        {innerContent}
      </div>
    );
  }

  return (
    <motion.div
      layout
      transition={APPLE_SPRING_CRISP}
      className={containerClassName}
      style={containerStyle}
    >
      {innerContent}
    </motion.div>
  );
}
