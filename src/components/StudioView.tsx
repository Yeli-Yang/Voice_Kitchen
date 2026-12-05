import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  Mic,
  Captions,
  Languages,
  Square,
  Pause,
  Play,
  Sparkles,
  Download,
  FileAudio,
  FileText,
  Edit3,
  PictureInPicture2,
  RefreshCw,
  ArrowDown,
  RotateCcw,
} from 'lucide-react';
import { SUPPORTED_LANGUAGES } from '../config/languages';
import {
  resolvePrimaryAiDisplay,
  resolvePrimarySttDisplay,
} from '../services/provider-registry';
import { evaluateStoreCapabilities, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import { getPlatformBridge } from '../services/platform';
import { formatTimestamp, sanitizeFilename } from '../utils/time';
import {
  buildDocxTranscript,
  buildMarkdownTranscript,
} from '../services/export/text-export';
import { exportSummaryToPdf } from '../services/export/pdf-export';
import {
  MAX_RECORDING_DURATION_MS,
  RECORDING_LIMIT_WARNING_MS,
  pauseRecordingSession,
  resumeRecordingSession,
  retranscribeSession,
  startRecordingSession,
  stopRecordingSession,
} from '../services/recording-controller';
import { WaveformVisualizer } from './WaveformVisualizer';
import { APPLE_SPRING_CRISP, FreeBadge, LocalBadge, MultimodalBadge } from './SpringPrimitives';

const REMOTE_SPEAKER_PALETTE = [
  'var(--vk-indigo)',
  '#0d9488',
  '#7c3aed',
  '#d97706',
  '#db2777',
  '#0284c7',
];

function getSegmentSpeakerColor(speakerRole: 'me' | 'remote' | 'unknown', speakerId: string): string {
  if (speakerRole === 'me') return 'var(--vk-accent)';
  if (speakerRole === 'unknown') return 'var(--vk-orange)';
  const numMatch = speakerId.match(/(\d+)$/);
  if (numMatch) {
    const idx = Math.max(0, Number.parseInt(numMatch[1], 10) - 1) % REMOTE_SPEAKER_PALETTE.length;
    return REMOTE_SPEAKER_PALETTE[idx];
  }
  return REMOTE_SPEAKER_PALETTE[0];
}

export const AUTO_RETURN_LATEST_MS = 10_000;

interface StudioViewProps {
  onOpenPip?: () => Promise<boolean>;
}

/**
 * 隔离高频电平与时长订阅：仅按 500ms 步进刷新时钟，波形通过 Canvas 直接订阅 store，彻底避免父组件高频重渲染。
 */
function StudioLiveMeter({ fallbackDurationMs }: { fallbackDurationMs: number }) {
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const clockStep = useRuntimeStore((s) => Math.floor(s.recordingDurationMs / 500));
  const [peakSeen, setPeakSeen] = useState(false);

  useEffect(() => {
    if (recordingStatus === 'idle') {
      setPeakSeen(false);
      return;
    }
    return useRuntimeStore.subscribe((state) => {
      if (state.micLevel > 0.02 || state.sysLevel > 0.02) {
        setPeakSeen((prev) => (prev ? prev : true));
      }
    });
  }, [recordingStatus]);

  const displayDurationMs = recordingStatus === 'idle' ? fallbackDurationMs : clockStep * 500;
  const remainingMs = Math.max(0, MAX_RECORDING_DURATION_MS - displayDurationMs);
  const showLimitWarning =
    recordingStatus !== 'idle' && displayDurationMs >= RECORDING_LIMIT_WARNING_MS;
  const showSilentWarning =
    recordingStatus === 'recording' && displayDurationMs >= 5000 && !peakSeen;

  return (
    <div className="flex items-center gap-3">
      {showLimitWarning && (
        <span
          className="text-[11px] px-2 py-1 rounded-lg font-medium"
          style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
        >
          即将达 2 小时上限（剩余 {formatTimestamp(remainingMs)}）
        </span>
      )}
      {showSilentWarning && (
        <span
          className="text-[11px] px-2 py-1 rounded-lg font-medium"
          style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
        >
          未检测到输入电平，请检查麦克风/系统音权限
        </span>
      )}
      <WaveformVisualizer subscribeRuntime active={recordingStatus === 'recording'} />
      <div className="text-right min-w-[84px]">
        <div
          className="font-mono text-lg font-bold tabular-nums"
          style={showLimitWarning ? { color: 'var(--vk-orange)' } : undefined}
        >
          {formatTimestamp(displayDurationMs)}
        </div>
        <div className="vk-caption" style={{ color: 'var(--vk-text-tertiary)' }}>
          {recordingStatus === 'recording'
            ? '正在双轨采集 · 上限 2h'
            : recordingStatus === 'paused'
              ? '已暂停 · 上限 2h'
              : '单次上限 2h'}
        </div>
      </div>
    </div>
  );
}

export function StudioView({ onOpenPip }: StudioViewProps) {
  const sttEnabled = useAppStore((s) => s.sttEnabled);
  const activeSttId = useAppStore((s) => s.activeSttId);
  const sttConfigs = useAppStore((s) => s.sttConfigs);
  const customSttProviders = useAppStore((s) => s.customSttProviders);
  const sttFailoverChain = useAppStore((s) => s.sttFailoverChain);
  const aiEnabled = useAppStore((s) => s.aiEnabled);
  const activeAiId = useAppStore((s) => s.activeAiId);
  const aiConfigs = useAppStore((s) => s.aiConfigs);
  const customAiProviders = useAppStore((s) => s.customAiProviders);
  const aiFailoverChain = useAppStore((s) => s.aiFailoverChain);
  const searchConfigs = useAppStore((s) => s.searchConfigs);
  const customSearchProviders = useAppStore((s) => s.customSearchProviders);
  const searchFailoverChain = useAppStore((s) => s.searchFailoverChain);
  const settings = useAppStore((s) => s.settings);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setSettingsSubTab = useAppStore((s) => s.setSettingsSubTab);
  const setActiveSttId = useAppStore((s) => s.setActiveSttId);
  const setSttFailoverChain = useAppStore((s) => s.setSttFailoverChain);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const renameSpeaker = useAppStore((s) => s.renameSpeaker);
  const updateSegmentText = useAppStore((s) => s.updateSegmentText);
  const restorePreviousSegments = useAppStore((s) => s.restorePreviousSegments);

  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const interimSegments = useRuntimeStore((s) => s.interimSegments);
  const retranscribingSessionId = useRuntimeStore((s) => s.retranscribingSessionId);
  const pipelineMessage = useRuntimeStore((s) => s.pipelineMessage);
  const pipelineError = useRuntimeStore((s) => s.pipelineError);
  const setPipelineStatus = useRuntimeStore((s) => s.setPipelineStatus);

  const bridge = getPlatformBridge();
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [editingSegmentId, setEditingSegmentId] = useState<string | null>(null);
  const [speakerDraft, setSpeakerDraft] = useState('');
  const [editingTextSegmentId, setEditingTextSegmentId] = useState<string | null>(null);
  const [textDraft, setTextDraft] = useState('');
  const [translationDraft, setTranslationDraft] = useState('');
  const [retranscribing, setRetranscribing] = useState(false);
  const [segmentQuery, setSegmentQuery] = useState('');
  const [speakerFilter, setSpeakerFilter] = useState<'all' | 'me' | 'remote'>('all');

  const listRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const autoReturnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editingRef = useRef(false);
  const hoveringListRef = useRef(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  editingRef.current = Boolean(editingTextSegmentId || editingSegmentId);

  const providerSlice = {
    sttEnabled,
    activeSttId,
    sttConfigs,
    customSttProviders,
    sttFailoverChain,
    aiEnabled,
    activeAiId,
    aiConfigs,
    customAiProviders,
    aiFailoverChain,
    searchConfigs,
    customSearchProviders,
    searchFailoverChain,
    settings,
  };
  const caps = evaluateStoreCapabilities(providerSlice, bridge.isDesktop);
  const sttDisplay = resolvePrimarySttDisplay(providerSlice, bridge.isDesktop);
  const aiDisplay = resolvePrimaryAiDisplay(providerSlice, bridge.isDesktop);
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? sessions[0];
  const segmentCount = activeSession?.segments.length ?? 0;
  const lastSeg = activeSession?.segments[segmentCount - 1];
  const activeInterims = Object.values(interimSegments).filter(
    (item): item is NonNullable<typeof item> => Boolean(item && item.text.trim()),
  );
  const interimScrollKey = activeInterims.map((i) => `${i.channel}:${i.text}`).join('|');
  const streamScrollKey = `${activeSession?.id ?? ''}:${segmentCount}:${lastSeg?.id ?? ''}:${lastSeg?.text ?? ''}:${lastSeg?.translation ?? ''}:${interimScrollKey}`;

  const clearAutoReturnTimer = () => {
    if (autoReturnTimerRef.current) {
      clearTimeout(autoReturnTimerRef.current);
      autoReturnTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (bridge.isDesktop || !settings.captureMicAudio || !bridge.prewarmAudioPermission) return;
    void bridge.prewarmAudioPermission().then((status) => {
      if (status === 'denied') {
        setStatusNotice('浏览器麦克风权限被拒绝，请在地址栏左侧允许麦克风后再开始录音');
      }
    });
  }, [bridge, settings.captureMicAudio]);

  useEffect(() => {
    const el = listRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [streamScrollKey]);

  useEffect(() => {
    return () => clearAutoReturnTimer();
  }, []);

  useEffect(() => {
    if (!statusNotice) return;
    const t = setTimeout(() => setStatusNotice(null), 3500);
    return () => clearTimeout(t);
  }, [statusNotice]);

  const scrollToBottom = (smooth = true) => {
    clearAutoReturnTimer();
    const el = listRef.current;
    if (!el) return;
    if (smooth && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    stickBottomRef.current = true;
    setShowScrollBottom(false);
  };

  const scheduleAutoReturn = () => {
    clearAutoReturnTimer();
    autoReturnTimerRef.current = setTimeout(() => {
      const hasSelection =
        typeof window !== 'undefined' && Boolean(window.getSelection()?.toString().trim());
      if (editingRef.current || hoveringListRef.current || hasSelection) {
        scheduleAutoReturn();
        return;
      }
      scrollToBottom(true);
    }, AUTO_RETURN_LATEST_MS);
  };

  const handleListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom) {
      clearAutoReturnTimer();
      stickBottomRef.current = true;
      setShowScrollBottom(false);
    } else {
      stickBottomRef.current = false;
      setShowScrollBottom(segmentCount > 1);
      scheduleAutoReturn();
    }
  };

  const handleToggleRecord = async () => {
    try {
      setStatusNotice(null);
      if (recordingStatus === 'idle') {
        await startRecordingSession();
      } else {
        await stopRecordingSession();
      }
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : '启动录音失败，请检查麦克风或系统声音权限');
    }
  };

  const handleExportWav = async () => {
    if (!activeSession) return;
    try {
      const ok = await bridge.exportSessionWav(activeSession.id, `${sanitizeFilename(activeSession.title)}.wav`, activeSession.wavPath);
      setStatusNotice(ok ? '已导出无损 WAV 音频文件' : '已取消导出 WAV');
    } catch (err) {
      setStatusNotice(`导出 WAV 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportText = async (format: 'md' | 'docx') => {
    if (!activeSession) return;
    const baseName = sanitizeFilename(activeSession.title);
    try {
      if (format === 'md') {
        const md = buildMarkdownTranscript(activeSession);
        const ok = await bridge.exportTextFile(`${baseName}.md`, md, [
          { name: 'Markdown 文档', extensions: ['md'] },
        ]);
        setStatusNotice(ok ? '已导出 Markdown (.md) 转写文件' : '已取消导出 Markdown');
      } else {
        const bytes = await buildDocxTranscript(activeSession);
        const ok = await bridge.exportBinaryFile(`${baseName}.docx`, bytes, [
          { name: 'Word 文档', extensions: ['docx'] },
        ]);
        setStatusNotice(ok ? '已导出 Word (.docx) 转写文件' : '已取消导出 Word');
      }
    } catch (err) {
      setStatusNotice(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRetranscribe = async () => {
    if (!activeSession || retranscribing || retranscribingSessionId) return;
    if (
      activeSession.segments.length > 0 &&
      !window.confirm(
        '重新转写将按左右声道重新识别并覆盖当前逐字稿（含手工修改与译文）。系统会自动保留一份上一版本供撤销，确定继续吗？',
      )
    ) {
      return;
    }
    setRetranscribing(true);
    try {
      const count = await retranscribeSession(activeSession.id);
      setStatusNotice(`双轨重新转写完成，共生成 ${count} 条字幕`);
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : '重新转写失败');
    } finally {
      setRetranscribing(false);
    }
  };

  const handleRestorePrevious = async () => {
    if (!activeSession || !activeSession.previousSegmentsBackup?.length) return;
    if (restorePreviousSegments(activeSession.id)) {
      const latest = useAppStore.getState().sessions.find((s) => s.id === activeSession.id);
      if (latest) {
        await bridge.saveSessionData(activeSession.id, JSON.stringify(latest, null, 2));
      }
      setStatusNotice('已撤销重新转写并恢复上一版本逐字稿');
    }
  };

  const handleOpenPiP = async () => {
    if (bridge.isDesktop) {
      await bridge.setOverlayVisible(true, true);
      return;
    }
    if (onOpenPip && (await onOpenPip())) {
      setStatusNotice('已开启浏览器置顶实时波形与双语字幕窗。');
      return;
    }
    updateSettings({ showFloatingPill: true });
    setStatusNotice('当前浏览器不支持独立画中画置顶，已启用页内可拖拽悬浮胶囊。');
  };

  return (
    <div className="flex flex-col h-full gap-3.5">
      {/* 顶部：三子系统状态胶囊 + 4 语言快速选择 */}
      <div className="vk-glass-chrome rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium"
            style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-current" />
            录音就绪
          </span>
          <button
            type="button"
            onClick={() => {
              setSettingsSubTab('stt');
              setActiveTab('settings');
            }}
            className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium"
            style={{
              background: caps.sttReady ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
              color: caps.sttReady ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
            }}
          >
            STT: {sttDisplay.name}
            {sttDisplay.backupCount > 0 && (
              <span className="opacity-75">+{sttDisplay.backupCount}</span>
            )}
            {sttDisplay.isLocal ? <LocalBadge /> : sttDisplay.isFree ? <FreeBadge /> : null}
            {!caps.sttReady && <span className="opacity-75">(未配置)</span>}
          </button>
          <button
            type="button"
            onClick={() => {
              setSettingsSubTab('ai');
              setActiveTab('settings');
            }}
            className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium"
            style={{
              background: caps.aiReady ? 'var(--vk-indigo-soft)' : 'var(--vk-surface-subtle)',
              color: caps.aiReady ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)',
            }}
          >
            AI: {aiDisplay.name}
            {aiDisplay.backupCount > 0 && (
              <span className="opacity-75">+{aiDisplay.backupCount}</span>
            )}
            {aiDisplay.isLocal ? <LocalBadge /> : aiDisplay.isFree ? <FreeBadge /> : null}
            {caps.aiMultimodal && <MultimodalBadge />}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-xs">
            <span className="font-medium shrink-0" style={{ color: 'var(--vk-text-secondary)' }}>
              源：
            </span>
            <select
              value={settings.sourceLanguage}
              onChange={(e) => updateSettings({ sourceLanguage: e.target.value as typeof settings.sourceLanguage })}
              className="px-2.5 py-1.5 rounded-xl text-xs font-medium border bg-transparent"
              style={{ borderColor: 'var(--vk-border)' }}
              aria-label="源语言"
            >
              {SUPPORTED_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          <span className="text-xs opacity-50">→</span>
          <label className="inline-flex items-center gap-1.5 text-xs">
            <span className="font-medium shrink-0" style={{ color: 'var(--vk-text-secondary)' }}>
              译：
            </span>
            <select
              value={settings.targetLanguage}
              onChange={(e) => updateSettings({ targetLanguage: e.target.value as typeof settings.targetLanguage })}
              className="px-2.5 py-1.5 rounded-xl text-xs font-medium border bg-transparent"
              style={{ borderColor: 'var(--vk-border)' }}
              aria-label="目标语言"
            >
              {SUPPORTED_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {/* 能力模式透明提示条 */}
      <div className="flex items-center justify-between px-1 text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
        <span>当前协作模式：{caps.modeLabel}</span>
        {bridge.isDesktop && <span>快捷键：{settings.globalShortcut}</span>}
      </div>

      {pipelineError && (
        <div
          className="px-4 py-2.5 rounded-xl text-xs font-medium border flex items-center justify-between gap-2"
          style={{
            background: 'var(--vk-red-soft)',
            color: 'var(--vk-red)',
            borderColor: 'var(--vk-red)',
          }}
        >
          <span>{pipelineError}</span>
          <button
            type="button"
            onClick={() => setPipelineStatus(pipelineMessage, null)}
            className="underline shrink-0"
          >
            关闭
          </button>
        </div>
      )}

      {(statusNotice || pipelineMessage) && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={APPLE_SPRING_CRISP}
          className="px-4 py-2.5 rounded-xl text-xs font-medium border"
          style={{
            background: 'var(--vk-accent-soft)',
            color: 'var(--vk-accent)',
            borderColor: 'var(--vk-accent)',
          }}
        >
          {pipelineMessage || statusNotice}
        </motion.div>
      )}

      {/* 中央区：双轨声波 + 实时分角色字幕流 */}
      <div className="vk-card flex-1 min-h-0 flex flex-col overflow-hidden relative">
        <div
          className="px-5 py-3.5 border-b flex flex-wrap items-center justify-between gap-4"
          style={{ borderColor: 'var(--vk-border)' }}
        >
          <div
            className="inline-flex items-center p-0.5 rounded-xl border text-xs"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
          >
            {(
              [
                { id: 'dual', label: '双轨', mic: true, sys: true },
                { id: 'mic', label: '仅麦克风', mic: true, sys: false },
                { id: 'system', label: '仅电脑音', mic: false, sys: true },
              ] as const
            ).map((mode) => {
              const active =
                (settings.captureMicAudio === mode.mic &&
                  settings.captureSystemAudio === mode.sys) ||
                (mode.id === 'dual' && !settings.captureMicAudio && !settings.captureSystemAudio);
              return (
                <button
                  key={mode.id}
                  type="button"
                  aria-pressed={active}
                  disabled={recordingStatus !== 'idle'}
                  title={
                    !bridge.isDesktop && mode.sys
                      ? '开始录音时请在浏览器弹窗中勾选分享系统音频'
                      : undefined
                  }
                  onClick={() =>
                    updateSettings({ captureMicAudio: mode.mic, captureSystemAudio: mode.sys })
                  }
                  className="vk-pressable px-2.5 py-1 rounded-lg font-medium transition-colors disabled:opacity-60"
                  style={{
                    background: active ? 'var(--vk-surface-solid)' : 'transparent',
                    color: active ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                    boxShadow: active ? '0 1px 2px rgba(0, 0, 0, 0.06)' : 'none',
                  }}
                >
                  {mode.label}
                </button>
              );
            })}
          </div>

          <StudioLiveMeter fallbackDurationMs={activeSession?.durationMs ?? 0} />
        </div>

        {segmentCount > 0 && (
          <div
            className="px-5 py-2 border-b flex flex-wrap items-center justify-between gap-2 text-xs"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
          >
            <input
              type="search"
              value={segmentQuery}
              onChange={(e) => setSegmentQuery(e.target.value)}
              placeholder="筛选本场字幕或译文关键词…"
              className="px-2.5 py-1 rounded-lg border text-xs w-full sm:w-56"
              style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
            />
            <div className="flex items-center gap-1.5">
              {(
                [
                  { id: 'all', label: '全部发言人' },
                  { id: 'me', label: '我方' },
                  { id: 'remote', label: '对方' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={speakerFilter === f.id}
                  onClick={() => setSpeakerFilter(f.id)}
                  className="vk-pressable px-2.5 py-1 rounded-lg font-medium border"
                  style={{
                    borderColor: speakerFilter === f.id ? 'var(--vk-accent)' : 'var(--vk-border)',
                    background:
                      speakerFilter === f.id ? 'var(--vk-accent-soft)' : 'var(--vk-surface-solid)',
                    color:
                      speakerFilter === f.id ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                  }}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 字幕流区域 */}
        <div
          ref={listRef}
          onScroll={handleListScroll}
          onMouseEnter={() => {
            hoveringListRef.current = true;
          }}
          onMouseLeave={() => {
            hoveringListRef.current = false;
            if (!stickBottomRef.current) scheduleAutoReturn();
          }}
          onWheel={() => {
            if (!stickBottomRef.current) scheduleAutoReturn();
          }}
          onTouchMove={() => {
            if (!stickBottomRef.current) scheduleAutoReturn();
          }}
          className="flex-1 overflow-y-auto p-5 space-y-2.5 vk-scroll-fade"
        >
          {!activeSession || (activeSession.segments.length === 0 && activeInterims.length === 0) ? (
            !settings.onboardingDismissed && !caps.sttReady && !activeSession ? (
              <div className="h-full flex flex-col items-center justify-center p-4">
                <div
                  className="w-full max-w-2xl rounded-2xl border p-5 space-y-4"
                  style={{ background: 'var(--vk-surface-subtle)', borderColor: 'var(--vk-border)' }}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <span
                        className="inline-block px-2 py-0.5 rounded-full text-xs font-semibold mb-1.5"
                        style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
                      >
                        欢迎使用 Voice Kitchen · 3 步快速就绪
                      </span>
                      <h3 className="vk-section-title text-base">
                        选择最适合你的转写方案，或直接开始无损录音
                      </h3>
                    </div>
                    <button
                      type="button"
                      onClick={() => updateSettings({ onboardingDismissed: true })}
                      className="text-xs underline shrink-0"
                      style={{ color: 'var(--vk-text-secondary)' }}
                    >
                      不再提示
                    </button>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                    {bridge.isDesktop && (
                      <div
                        className="p-3.5 rounded-xl border flex flex-col justify-between gap-3"
                        style={{ background: 'var(--vk-surface-solid)', borderColor: 'var(--vk-border)' }}
                      >
                        <div>
                          <div className="font-semibold mb-1">1. 完全离线（内置 Whisper）</div>
                          <p style={{ color: 'var(--vk-text-secondary)' }}>
                            无需 API Key 与网络，调用内嵌量化模型离线识别中文、英文与意大利语。
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setSttFailoverChain(['local-whisper']);
                            updateSettings({ onboardingDismissed: true });
                            setStatusNotice('已切换为内置离线 Whisper，现在可直接点击「开始录音」');
                          }}
                          className="vk-pressable w-full py-1.5 rounded-lg font-semibold text-white"
                          style={{ background: 'var(--vk-green)' }}
                        >
                          一键启用离线 Whisper
                        </button>
                      </div>
                    )}

                    <div
                      className="p-3.5 rounded-xl border flex flex-col justify-between gap-3"
                      style={{ background: 'var(--vk-surface-solid)', borderColor: 'var(--vk-border)' }}
                    >
                      <div>
                        <div className="font-semibold mb-1">
                          {bridge.isDesktop ? '2. 免费云端高速字幕' : '1. 免费云端高速字幕'}
                        </div>
                        <p style={{ color: 'var(--vk-text-secondary)' }}>
                          推荐 Azure 中国（5h/月免费）或 Groq Whisper 免费层，秒级出字且支持多人分辨。
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setActiveSttId('groq');
                          setSettingsSubTab('stt');
                          setActiveTab('settings');
                        }}
                        className="vk-pressable w-full py-1.5 rounded-lg font-semibold text-white"
                        style={{ background: 'var(--vk-accent)' }}
                      >
                        去填免费 STT Key
                      </button>
                    </div>

                    <div
                      className="p-3.5 rounded-xl border flex flex-col justify-between gap-3"
                      style={{ background: 'var(--vk-surface-solid)', borderColor: 'var(--vk-border)' }}
                    >
                      <div>
                        <div className="font-semibold mb-1">
                          {bridge.isDesktop ? '3. 先纯录音，录后重转' : '2. 先纯录音，录后重转'}
                        </div>
                        <p style={{ color: 'var(--vk-text-secondary)' }}>
                          先按下方红色按钮无损保存 WAV；后续随时补充 Key 并点击「重新转写」。
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => updateSettings({ onboardingDismissed: true })}
                        className="vk-pressable w-full py-1.5 rounded-lg font-semibold border"
                        style={{ borderColor: 'var(--vk-border)' }}
                      >
                        我知道了
                      </button>
                    </div>
                  </div>

                  <p className="text-xs leading-relaxed" style={{ color: 'var(--vk-text-secondary)' }}>
                    {bridge.platformName === 'macos'
                      ? '提示：macOS 14.2+ 已原生支持 Core Audio 系统内录 + 麦克风双轨分离，无需虚拟声卡，首次录音按弹窗授权「仅系统音频录制」即可。'
                      : bridge.platformName === 'windows'
                        ? '提示：Windows 端已原生内置 WASAPI Loopback 系统内录 + 麦克风双轨分离，无需额外虚拟声卡。'
                        : '提示：Web 端使用「双轨」或「仅电脑音」时，在浏览器弹窗中勾选分享系统音频即可。'}
                  </p>
                </div>
              </div>
            ) : (
              <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto py-12">
                <div
                  className="w-12 h-12 rounded-2xl flex items-center justify-center mb-3"
                  style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
                >
                  <Mic className="w-6 h-6" />
                </div>
                <h3 className="vk-section-title text-base mb-1">点击下方红色按钮，随时开始录制</h3>
                <p className="text-xs leading-relaxed" style={{ color: 'var(--vk-text-secondary)' }}>
                  {!caps.sttReady
                    ? '当前尚未配置语音转写 (STT) 服务，录音将先无损保存为 WAV；配好 STT 后可对已有录音一键「重新转写」。'
                    : '双轨采集就绪：我方麦克风与对方系统声音自动分离，支持实时字幕、AI 翻译与无损 WAV 保存。'}
                </p>
                {!caps.sttReady && (
                  <button
                    type="button"
                    onClick={() => {
                      setSettingsSubTab('stt');
                      setActiveTab('settings');
                    }}
                    className="vk-pressable mt-3 px-3.5 py-1.5 rounded-xl text-xs font-semibold text-white"
                    style={{ background: 'var(--vk-accent)' }}
                  >
                    去配置 STT（推荐免费 Groq / Azure）
                  </button>
                )}
              </div>
            )
          ) : (
            activeSession.segments
              .filter((seg) => {
                if (speakerFilter !== 'all' && seg.speakerRole !== speakerFilter) return false;
                const q = segmentQuery.trim().toLowerCase();
                if (!q) return true;
                return (
                  seg.text.toLowerCase().includes(q) ||
                  (seg.translation ?? '').toLowerCase().includes(q) ||
                  seg.speakerLabel.toLowerCase().includes(q)
                );
              })
              .map((seg, idx, arr) => {
              const isRecent = idx >= arr.length - 6;
              return (
                <div
                  key={seg.id}
                  className="rounded-xl px-3.5 py-2.5 border-l-4 transition-colors"
                  style={{
                    background: 'var(--vk-surface-subtle)',
                    borderLeftColor: getSegmentSpeakerColor(seg.speakerRole, seg.speakerId),
                    animation: isRecent ? 'none' : undefined,
                  }}
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <div className="flex items-center gap-2">
                      {editingSegmentId === seg.id ? (
                        <form
                          className="flex items-center gap-1"
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (speakerDraft.trim()) {
                              renameSpeaker(activeSession.id, seg.speakerId, speakerDraft.trim());
                            }
                            setEditingSegmentId(null);
                          }}
                        >
                          <input
                            autoFocus
                            value={speakerDraft}
                            onChange={(e) => setSpeakerDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') setEditingSegmentId(null);
                            }}
                            className="px-2 py-0.5 text-xs rounded-lg border"
                            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
                          />
                          <button type="submit" className="text-xs font-medium" style={{ color: 'var(--vk-accent)' }}>
                            保存
                          </button>
                        </form>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingSegmentId(seg.id);
                            setSpeakerDraft(seg.speakerLabel);
                          }}
                          className="inline-flex items-center gap-1 text-xs font-semibold hover:underline"
                          style={{
                            color: getSegmentSpeakerColor(seg.speakerRole, seg.speakerId),
                          }}
                          title="点击重命名发言人"
                        >
                          {seg.speakerLabel}
                          <Edit3 className="w-3 h-3 opacity-60" />
                        </button>
                      )}
                      <span className="font-mono text-xs" style={{ color: 'var(--vk-text-tertiary)' }}>
                        {formatTimestamp(seg.startMs)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingTextSegmentId(seg.id);
                        setTextDraft(seg.text);
                        setTranslationDraft(seg.translation ?? '');
                      }}
                      className="inline-flex items-center gap-1 text-xs opacity-60 hover:opacity-100"
                      style={{ color: 'var(--vk-text-secondary)' }}
                      title="编辑字幕文本或译文"
                    >
                      <Edit3 className="w-3 h-3" /> 编辑
                    </button>
                  </div>
                  {editingTextSegmentId === seg.id ? (
                    <form
                      className="space-y-2 mt-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const nextText = textDraft.trim();
                        if (!nextText) return;
                        const nextTrans = translationDraft.trim();
                        updateSegmentText(
                          activeSession.id,
                          seg.id,
                          nextText,
                          seg.translation !== undefined || nextTrans ? nextTrans : undefined,
                        );
                        const updated = useAppStore
                          .getState()
                          .sessions.find((s) => s.id === activeSession.id);
                        if (updated) {
                          void bridge.saveSessionData(
                            activeSession.id,
                            JSON.stringify(updated, null, 2),
                          );
                        }
                        setEditingTextSegmentId(null);
                        setStatusNotice('已保存字幕修改');
                      }}
                    >
                      <textarea
                        rows={2}
                        autoFocus
                        value={textDraft}
                        onChange={(e) => setTextDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setEditingTextSegmentId(null);
                        }}
                        className="w-full px-2.5 py-1.5 text-sm rounded-lg border"
                        style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
                      />
                      {(seg.translation !== undefined || translationDraft) && (
                        <textarea
                          rows={2}
                          value={translationDraft}
                          onChange={(e) => setTranslationDraft(e.target.value)}
                          placeholder="可选：编辑对应译文"
                          className="w-full px-2.5 py-1.5 text-xs rounded-lg border"
                          style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
                        />
                      )}
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingTextSegmentId(null)}
                          className="text-xs px-2.5 py-1 rounded-lg border"
                          style={{ borderColor: 'var(--vk-border)' }}
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          className="text-xs px-3 py-1 rounded-lg text-white font-semibold"
                          style={{ background: 'var(--vk-accent)' }}
                        >
                          保存修改
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <p className="text-sm leading-relaxed">{seg.text}</p>
                      {seg.translation && (
                        <p
                          className="mt-1.5 text-xs leading-relaxed pl-2.5 border-l-2"
                          style={{ borderColor: 'var(--vk-indigo)', color: 'var(--vk-text-secondary)' }}
                        >
                          {seg.translation}
                        </p>
                      )}
                    </>
                  )}
                </div>
              );
            })
          )}
          {activeInterims.map((interim) => {
            const accent = getSegmentSpeakerColor(interim.speakerRole, interim.speakerId);
            return (
              <div
                key={`interim-${interim.channel}`}
                className="rounded-xl px-3.5 py-2.5 border border-dashed"
                style={{
                  background: 'var(--vk-surface-subtle)',
                  borderColor: accent,
                }}
              >
                <div className="flex items-center gap-2 mb-1">
                  <span
                    className="w-2 h-2 rounded-full animate-pulse shrink-0"
                    style={{ background: accent }}
                  />
                  <span className="text-xs font-semibold" style={{ color: accent }}>
                    {interim.speakerLabel}
                  </span>
                  <span
                    className="px-1.5 py-0.5 rounded text-[10px] font-medium"
                    style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
                  >
                    实时逐字上屏中…
                  </span>
                </div>
                <p className="text-sm leading-relaxed opacity-90">{interim.text}</p>
              </div>
            );
          })}
        </div>

        {showScrollBottom && (
          <button
            type="button"
            onClick={() => scrollToBottom(true)}
            className="vk-pressable absolute bottom-4 right-5 px-3 py-1.5 rounded-full text-xs font-semibold text-white shadow-md inline-flex items-center gap-1"
            style={{ background: 'var(--vk-accent)' }}
          >
            <ArrowDown className="w-3.5 h-3.5" /> 回到最新（10s 后自动返回）
          </button>
        )}
      </div>

      {/* 底部悬浮控制岛 */}
      <div className="vk-glass-chrome rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={settings.liveSttEnabled}
            onClick={() => updateSettings({ liveSttEnabled: !settings.liveSttEnabled })}
            className="vk-pressable inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border"
            style={{
              background: settings.liveSttEnabled ? 'var(--vk-accent-soft)' : 'transparent',
              color: settings.liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
              borderColor: settings.liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-border)',
            }}
          >
            <Captions className="w-4 h-4" />
            实时字幕
          </button>
          <button
            type="button"
            aria-pressed={settings.liveTranslateEnabled}
            onClick={() => updateSettings({ liveTranslateEnabled: !settings.liveTranslateEnabled })}
            className="vk-pressable inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border"
            style={{
              background: settings.liveTranslateEnabled ? 'var(--vk-indigo-soft)' : 'transparent',
              color: settings.liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)',
              borderColor: settings.liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-border)',
            }}
          >
            <Languages className="w-4 h-4" />
            实时翻译
          </button>
          <button
            type="button"
            onClick={() => void handleOpenPiP()}
            className="vk-pressable inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border"
            style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
            title="开启桌面/浏览器置顶悬浮窗"
          >
            <PictureInPicture2 className="w-4 h-4" />
            置顶窗
          </button>
        </div>

        {/* 主录音物理按压按钮 */}
        <div className="flex items-center gap-2.5">
          {recordingStatus !== 'idle' && recordingStatus !== 'starting' && (
            <button
              type="button"
              onClick={() =>
                void (recordingStatus === 'recording'
                  ? pauseRecordingSession()
                  : resumeRecordingSession())
              }
              className="vk-pressable px-3.5 py-2.5 rounded-full text-xs font-semibold border flex items-center gap-1.5"
              style={{
                borderColor: recordingStatus === 'paused' ? 'var(--vk-accent)' : 'var(--vk-orange)',
                background: recordingStatus === 'paused' ? 'var(--vk-accent-soft)' : 'var(--vk-orange-soft)',
                color: recordingStatus === 'paused' ? 'var(--vk-accent)' : 'var(--vk-orange)',
              }}
              title="暂停或继续当前录音（保留同一条录音与转写会话）"
            >
              {recordingStatus === 'paused' ? (
                <>
                  <Play className="w-4 h-4" /> 继续录音
                </>
              ) : (
                <>
                  <Pause className="w-4 h-4" /> 暂停录音
                </>
              )}
            </button>
          )}
          <button
            type="button"
            disabled={recordingStatus === 'idle' && Boolean(retranscribingSessionId)}
            onClick={() => void handleToggleRecord()}
            className="vk-pressable px-6 py-2.5 rounded-full text-sm font-semibold flex items-center gap-2 shadow-md disabled:opacity-45"
            style={{
              background:
                recordingStatus === 'idle'
                  ? 'var(--vk-red)'
                  : recordingStatus === 'starting'
                    ? 'var(--vk-orange)'
                    : 'var(--vk-text-primary)',
              color:
                recordingStatus === 'idle' || recordingStatus === 'starting'
                  ? '#ffffff'
                  : 'var(--vk-bg)',
            }}
          >
            {recordingStatus === 'idle' ? (
              <>
                <Mic className="w-4 h-4" /> 开始录音
              </>
            ) : recordingStatus === 'starting' ? (
              <>
                <Square className="w-4 h-4 fill-current" /> 启动中 · 取消
              </>
            ) : (
              <>
                <Square className="w-4 h-4 fill-current" /> 结束录音
              </>
            )}
          </button>
        </div>

        {/* 补救重转与快捷导出组 */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={
              !activeSession ||
              recordingStatus !== 'idle' ||
              retranscribing ||
              Boolean(retranscribingSessionId) ||
              !caps.sttReady
            }
            onClick={() => void handleRetranscribe()}
            className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
            style={{ borderColor: 'var(--vk-border)' }}
            title="使用当前 STT 服务对已有录音按双轨分声道重新转写（自动保留撤销备份）"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${retranscribing ? 'animate-spin' : ''}`} />
            {retranscribing ? '重转中' : '重新转写'}
          </button>
          {Boolean(activeSession?.previousSegmentsBackup?.length) && recordingStatus === 'idle' && (
            <button
              type="button"
              onClick={() => void handleRestorePrevious()}
              className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
              style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-orange)' }}
              title="撤销上次重新转写，恢复原有逐字稿"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              撤销重转
            </button>
          )}
          <button
            type="button"
            disabled={!activeSession || recordingStatus !== 'idle'}
            onClick={() => void handleExportWav()}
            className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
            style={{ borderColor: 'var(--vk-border)' }}
            title={recordingStatus !== 'idle' ? '录音结束后可导出' : '导出无损 WAV 音频'}
          >
            <FileAudio className="w-3.5 h-3.5" />
            WAV
          </button>
          <button
            type="button"
            disabled={!activeSession || recordingStatus !== 'idle'}
            onClick={() => void handleExportText('md')}
            className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
            style={{ borderColor: 'var(--vk-border)' }}
            title={recordingStatus !== 'idle' ? '录音结束后可导出' : '导出 Markdown 转写稿'}
          >
            <FileText className="w-3.5 h-3.5" />
            MD
          </button>
          <button
            type="button"
            disabled={!activeSession || recordingStatus !== 'idle'}
            onClick={() => void handleExportText('docx')}
            className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
            style={{ borderColor: 'var(--vk-border)' }}
            title={recordingStatus !== 'idle' ? '录音结束后可导出' : '导出 Word (.docx) 转写稿'}
          >
            <Download className="w-3.5 h-3.5" />
            DOCX
          </button>
          <button
            type="button"
            disabled={!activeSession || recordingStatus !== 'idle'}
            onClick={() => {
              if (activeSession?.summaryMarkdown) {
                exportSummaryToPdf(activeSession);
              } else {
                setActiveTab('summary');
              }
            }}
            className="vk-pressable px-3 py-2 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1 disabled:opacity-40"
            style={{ background: 'var(--vk-accent)' }}
          >
            <Sparkles className="w-3.5 h-3.5" />
            {activeSession?.summaryMarkdown ? '导出 PDF' : '去总结'}
          </button>
        </div>
      </div>
    </div>
  );
}
