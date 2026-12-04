import { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  ChevronDown,
  ChevronUp,
  Languages,
  Captions,
  Square,
  Pause,
  Play,
} from 'lucide-react';
import { useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import { formatTimestamp } from '../services/export/text-export';
import {
  pauseRecordingSession,
  resumeRecordingSession,
  stopRecordingSession,
} from '../services/recording-controller';
import { getPlatformBridge } from '../services/platform';
import { isTauriEnvironment } from '../services/platform/platform-bridge';
import type { TranscriptSegment } from '../types/domain';
import { APPLE_SPRING_CRISP } from './SpringPrimitives';
import { WaveformVisualizer } from './WaveformVisualizer';

interface FloatingPillProps {
  isStandaloneWindow?: boolean;
  isPipWindow?: boolean;
  defaultExpanded?: boolean;
}

interface OverlaySyncedState {
  recordingStatus: 'idle' | 'recording' | 'paused';
  recordingDurationMs: number;
  micLevel: number;
  sysLevel: number;
  liveSttEnabled: boolean;
  liveTranslateEnabled: boolean;
  recentSegments: TranscriptSegment[];
  pipelineError?: string | null;
  theme?: 'light' | 'dark';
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
  const [expanded, setExpanded] = useState(defaultExpanded || isPipWindow);
  const [syncedState, setSyncedState] = useState<OverlaySyncedState | null>(null);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const localStatus = useRuntimeStore((s) => s.recordingStatus);
  const localDurationMs = useRuntimeStore((s) => s.recordingDurationMs);
  const localMicLevel = useRuntimeStore((s) => s.micLevel);
  const localSysLevel = useRuntimeStore((s) => s.sysLevel);
  const localPipelineError = useRuntimeStore((s) => s.pipelineError);
  const isRemoteOverlay = isStandaloneWindow && isTauriEnvironment();

  useEffect(() => {
    if (!isRemoteOverlay) return;
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      unlisten = await listen<OverlaySyncedState>('vk-overlay-state', (ev) => {
        setSyncedState(ev.payload);
        if (ev.payload.theme) {
          document.documentElement.setAttribute('data-theme', ev.payload.theme);
        }
      });
    });
    return () => unlisten?.();
  }, [isRemoteOverlay]);

  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const recordingStatus = isRemoteOverlay
    ? (syncedState?.recordingStatus ?? localStatus)
    : localStatus;
  const recordingDurationMs = isRemoteOverlay
    ? (syncedState?.recordingDurationMs ?? localDurationMs)
    : localDurationMs;
  const micLevel = isRemoteOverlay ? (syncedState?.micLevel ?? localMicLevel) : localMicLevel;
  const sysLevel = isRemoteOverlay ? (syncedState?.sysLevel ?? localSysLevel) : localSysLevel;
  const liveSttEnabled = isRemoteOverlay
    ? (syncedState?.liveSttEnabled ?? settings.liveSttEnabled)
    : settings.liveSttEnabled;
  const liveTranslateEnabled = isRemoteOverlay
    ? (syncedState?.liveTranslateEnabled ?? settings.liveTranslateEnabled)
    : settings.liveTranslateEnabled;
  const displayPipelineError = isRemoteOverlay
    ? (syncedState?.pipelineError ?? null)
    : localPipelineError;

  const recentSegments = isRemoteOverlay
    ? (syncedState?.recentSegments ?? [])
    : (activeSession?.segments.slice(-5) ?? []);

  const dispatchAction = async (
    action: 'pause' | 'resume' | 'stop' | 'toggle-stt' | 'toggle-translate',
  ) => {
    if (isRemoteOverlay) {
      const { emit } = await import('@tauri-apps/api/event');
      await emit('vk-overlay-action', action);
      return;
    }
    switch (action) {
      case 'pause':
        await pauseRecordingSession();
        break;
      case 'resume':
        await resumeRecordingSession();
        break;
      case 'stop':
        await stopRecordingSession();
        break;
      case 'toggle-stt':
        updateSettings({ liveSttEnabled: !settings.liveSttEnabled });
        break;
      case 'toggle-translate':
        updateSettings({ liveTranslateEnabled: !settings.liveTranslateEnabled });
        break;
    }
  };

  const handleToggleExpand = async () => {
    const next = !expanded;
    setExpanded(next);
    if (isStandaloneWindow) {
      await getPlatformBridge().setOverlayVisible(true, next);
    }
  };

  const fullWidth = isStandaloneWindow || isPipWindow;

  return (
    <motion.div
      layout
      transition={APPLE_SPRING_CRISP}
      className="vk-glass-chrome overflow-hidden select-none"
      style={{
        borderRadius: expanded ? 22 : 9999,
        width: fullWidth ? '100%' : expanded ? 390 : 284,
      }}
      data-tauri-drag-region={isStandaloneWindow ? 'true' : undefined}
    >
      {/* 顶部胶囊栏 */}
      <div
        className="flex items-center justify-between gap-2.5 px-3.5 py-2.5"
        data-tauri-drag-region={isStandaloneWindow ? 'true' : undefined}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              recordingStatus === 'recording' ? 'animate-pulse' : ''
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
          <span className="font-mono text-xs font-semibold tabular-nums">
            {formatTimestamp(recordingDurationMs)}
          </span>
          <WaveformVisualizer
            micLevel={micLevel}
            sysLevel={sysLevel}
            active={recordingStatus === 'recording'}
            compact
          />
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {recordingStatus === 'recording' ? (
            <button
              type="button"
              onClick={() => void dispatchAction('pause')}
              className="vk-pressable p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10"
              title="暂停"
            >
              <Pause className="w-3.5 h-3.5" />
            </button>
          ) : recordingStatus === 'paused' ? (
            <button
              type="button"
              onClick={() => void dispatchAction('resume')}
              className="vk-pressable p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10"
              title="继续"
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
              title="停止录音"
            >
              <Square className="w-3 h-3 fill-current" />
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleToggleExpand()}
            className="vk-pressable p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10"
            title={expanded ? '收起悬浮窗' : '展开字幕与翻译开关'}
          >
            {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* 展开区：实时 STT 字幕 & 实时翻译开关 + 双语滚动字幕 */}
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            key="pill-expanded"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={APPLE_SPRING_CRISP}
            className="px-3.5 pb-3.5 pt-1 border-t"
            style={{ borderColor: 'var(--vk-border)' }}
          >
            <div className="flex items-center gap-2 mb-2.5">
              <button
                type="button"
                onClick={() => void dispatchAction('toggle-stt')}
                className="vk-pressable flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium border"
                style={{
                  background: liveSttEnabled ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
                  color: liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                  borderColor: liveSttEnabled ? 'var(--vk-accent)' : 'transparent',
                }}
              >
                <Captions className="w-3.5 h-3.5" />
                实时 STT 字幕
              </button>
              <button
                type="button"
                onClick={() => void dispatchAction('toggle-translate')}
                className="vk-pressable flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium border"
                style={{
                  background: liveTranslateEnabled ? 'var(--vk-indigo-soft)' : 'var(--vk-surface-subtle)',
                  color: liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)',
                  borderColor: liveTranslateEnabled ? 'var(--vk-indigo)' : 'transparent',
                }}
              >
                <Languages className="w-3.5 h-3.5" />
                实时 AI 翻译
              </button>
            </div>

            {displayPipelineError && (
              <div
                className="mb-2 px-2.5 py-1.5 rounded-lg text-[11px]"
                style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
              >
                {displayPipelineError}
              </div>
            )}

            <div className={`${isPipWindow ? 'max-h-48' : 'max-h-36'} overflow-y-auto space-y-1.5 pr-1 text-xs`}>
              {recentSegments.length === 0 ? (
                <div className="py-4 text-center" style={{ color: 'var(--vk-text-tertiary)' }}>
                  {liveSttEnabled || liveTranslateEnabled
                    ? '等待语音输入，实时字幕将自动浮现…'
                    : '当前仅录制双轨音频（未开启实时字幕）'}
                </div>
              ) : (
                recentSegments.map((seg) => (
                  <div
                    key={seg.id}
                    className="rounded-xl px-2.5 py-1.5"
                    style={{ background: 'var(--vk-surface-subtle)' }}
                  >
                    <span
                      className="font-semibold mr-1.5"
                      style={{
                        color: seg.speakerRole === 'me' ? 'var(--vk-accent)' : 'var(--vk-indigo)',
                      }}
                    >
                      {seg.speakerLabel}:
                    </span>
                    <span>{seg.text}</span>
                    {liveTranslateEnabled && seg.translation && (
                      <div className="mt-0.5 text-[11px]" style={{ color: 'var(--vk-text-secondary)' }}>
                        → {seg.translation}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
