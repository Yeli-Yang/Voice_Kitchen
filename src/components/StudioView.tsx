import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { motion } from 'motion/react';
import { ArrowDown, Camera, Edit3, Loader2, Mic, Search, Sparkles, Trash2, Upload, X } from 'lucide-react';
import type { SessionKeyframe, TranscriptSegment } from '../types/domain';
import {
  resolvePrimaryAiDisplay,
  resolvePrimarySttDisplay,
} from '../services/provider-registry';
import { evaluateStoreCapabilities, useAppStore } from '../store/app-store';
import { useProviderSlice } from '../store/useProviderSlice';
import { useRuntimeStore } from '../store/runtime-store';
import { getPlatformBridge } from '../services/platform';
import { formatTimestamp } from '../utils/time';
import {
  exportSessionMarkdownFile,
  exportSessionSummaryPdf,
  exportSessionWavFile,
  persistSessionById,
} from '../services/export/session-export';
import { loadKeyframeDataUrls } from '../services/export/keyframe-report';
import {
  removeSessionKeyframe,
  triggerScreenCaptureAnalysis,
} from '../services/screen-assistant';
import { computeVisionOverlayHeight } from '../utils/overlay-layout';
import {
  RECORDING_LIMIT_WARNING_MS,
  retranscribeSession,
  retranslateEditedSegment,
  startRecordingSession,
  stopRecordingSession,
  updateRecordingCaptureChannels,
} from '../services/recording-controller';
import {
  importAudioFileAndTranscribe,
  isSupportedImportAudioFilename,
} from '../services/recording/import-audio';
import { WaveformVisualizer } from './WaveformVisualizer';
import { ScreenAssistantCard } from './ScreenAssistantCard';
import { APPLE_SPRING_CRISP, AppleConfirmDialog } from './SpringPrimitives';
import { StudioTopBar } from './studio/StudioTopBar';
import { StudioControlDock } from './studio/StudioControlDock';

function getSegmentSpeakerColor(speakerRole: 'me' | 'remote' | 'unknown'): string {
  if (speakerRole === 'me') return 'var(--vk-accent)';
  if (speakerRole === 'unknown') return 'var(--vk-orange)';
  return 'var(--vk-indigo)';
}

export const AUTO_RETURN_LATEST_MS = 10_000;

interface StudioViewProps {
  onOpenPip?: () => Promise<boolean>;
}

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 639px)').matches
      : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 639px)');
    const onChange = (ev: MediaQueryListEvent) => setIsMobile(ev.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isMobile;
}

/**
 * 隔离高频电平与时长订阅：仅按 500ms 步进刷新时钟，波形通过 matchMedia 仅挂载单个 Canvas 实例，避免双份 rAF 空耗。
 */
function StudioLiveMeter({ fallbackDurationMs }: { fallbackDurationMs: number }) {
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const clockStep = useRuntimeStore((s) => Math.floor(s.recordingDurationMs / 500));
  const [peakSeen, setPeakSeen] = useState(false);
  const isMobile = useIsMobileViewport();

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
  const showLimitWarning =
    recordingStatus !== 'idle' && displayDurationMs >= RECORDING_LIMIT_WARNING_MS;
  const showSilentWarning =
    recordingStatus === 'recording' && displayDurationMs >= 5000 && !peakSeen;

  return (
    <div className="flex flex-wrap sm:flex-nowrap items-center justify-between sm:justify-end gap-2 sm:gap-3 w-full sm:w-auto min-w-0">
      {showLimitWarning && (
        <span
          className="text-[11px] px-2 py-0.5 sm:py-1 rounded-lg font-medium"
          style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
          title="已连续录音超 2 小时，请留意磁盘剩余空间"
        >
          已录超 2 小时 · 请留意磁盘空间
        </span>
      )}
      {showSilentWarning && (
        <span
          className="text-[11px] px-2 py-0.5 sm:py-1 rounded-lg font-medium"
          style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
        >
          未检测到输入电平，请检查权限
        </span>
      )}
      <div className="flex items-center justify-between sm:justify-end gap-2.5 sm:gap-3 w-full sm:w-auto min-w-0">
        <div className="flex items-center shrink-0">
          <WaveformVisualizer
            compact={isMobile}
            subscribeRuntime
            active={recordingStatus === 'recording'}
          />
        </div>
        <div className="flex items-baseline sm:block gap-2 text-right sm:min-w-[84px] shrink-0">
          <div
            className="font-mono text-base sm:text-lg font-bold tabular-nums"
            style={showLimitWarning ? { color: 'var(--vk-orange)' } : undefined}
          >
            {formatTimestamp(displayDurationMs)}
          </div>
          <div className="vk-caption" style={{ color: 'var(--vk-text-tertiary)' }}>
            {recordingStatus === 'recording'
              ? '录音中'
              : recordingStatus === 'paused'
                ? '已暂停'
                : '准备就绪'}
          </div>
        </div>
      </div>
    </div>
  );
}

interface ScrollBottomButtonHandle {
  restartCountdown: () => void;
}

/**
 * 独立抽离的「回到最新」倒计时按钮：通过 imperative handle 仅重启动画，绝不触发 StudioView 整表重渲染。
 */
const ScrollBottomButton = forwardRef<
  ScrollBottomButtonHandle,
  {
    visible: boolean;
    paused: boolean;
    onClick: () => void;
  }
>(function ScrollBottomButton({ visible, paused, onClick }, ref) {
  const [animSeq, setAnimSeq] = useState(0);
  useImperativeHandle(
    ref,
    () => ({
      restartCountdown: () => setAnimSeq((n) => n + 1),
    }),
    [],
  );

  if (!visible) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="回到最新字幕"
      title={paused ? '编辑中，自动回底已暂停' : undefined}
      className="vk-pressable absolute bottom-4 right-5 pl-2 pr-3 py-1.5 rounded-full text-xs font-semibold text-white shadow-md inline-flex items-center gap-1.5"
      style={{ background: 'var(--vk-accent)' }}
    >
      <span className="relative w-5 h-5 inline-flex items-center justify-center shrink-0">
        <svg viewBox="0 0 20 20" className="w-5 h-5 -rotate-90" aria-hidden="true">
          <circle
            cx="10"
            cy="10"
            r="7"
            fill="none"
            stroke="rgba(255,255,255,0.28)"
            strokeWidth="2"
          />
          <circle
            key={animSeq}
            cx="10"
            cy="10"
            r="7"
            fill="none"
            stroke="#ffffff"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray="43.98"
            className={
              paused ? 'vk-countdown-ring vk-countdown-ring-paused' : 'vk-countdown-ring'
            }
          />
        </svg>
        <ArrowDown className="w-2.5 h-2.5 absolute" />
      </span>
      回到最新
    </button>
  );
});

/**
 * 独立订阅高频流式预览字幕的子组件，避免 100-200ms 吐字重渲染整张历史字幕表。
 */
const InterimSegmentsFeed = memo(function InterimSegmentsFeed({
  liveTranslateEnabled,
  onContentChange,
}: {
  liveTranslateEnabled: boolean;
  onContentChange: () => void;
}) {
  const interimSegments = useRuntimeStore((s) => s.interimSegments);
  const activeInterims = Object.values(interimSegments).filter(
    (item): item is NonNullable<typeof item> => Boolean(item && item.text.trim()),
  );
  const interimKey = activeInterims
    .map((i) => `${i.channel}:${i.text}:${i.translation ?? ''}`)
    .join('|');

  useEffect(() => {
    if (interimKey) onContentChange();
  }, [interimKey, onContentChange]);

  if (activeInterims.length === 0) return null;
  return (
    <>
      {activeInterims.map((interim) => {
        const accent = getSegmentSpeakerColor(interim.speakerRole);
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
                className="w-2 h-2 rounded-full animate-pulse motion-reduce:animate-none shrink-0"
                style={{ background: accent }}
              />
              <span className="text-xs font-semibold" style={{ color: accent }}>
                {interim.speakerLabel}
              </span>
              <span
                className="px-1.5 py-0.5 rounded text-[10px] font-medium"
                style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
              >
                实时识别中…
              </span>
            </div>
            <p className="text-sm leading-relaxed opacity-90">{interim.text}</p>
            {liveTranslateEnabled && interim.translation && (
              <p
                className="text-xs mt-1 leading-relaxed opacity-80"
                style={{ color: 'var(--vk-text-secondary)' }}
              >
                → {interim.translation}
              </p>
            )}
          </div>
        );
      })}
    </>
  );
});

/**
 * 仅订阅当前单条字幕的流式翻译草稿，确保 50Hz SSE 吐字仅刷新正在翻译的这一行。
 */
const SegmentTranslationBlock = memo(function SegmentTranslationBlock({
  sessionId,
  segmentId,
  translation,
  pendingTranslation,
}: {
  sessionId: string;
  segmentId: string;
  translation?: string;
  pendingTranslation?: boolean;
}) {
  const streamingDraft = useRuntimeStore((s) =>
    pendingTranslation ? s.streamingTranslations[`${sessionId}:${segmentId}`] : undefined,
  );
  const displayTranslation = translation || streamingDraft;

  if (displayTranslation) {
    return (
      <p
        className="mt-1.5 text-xs leading-relaxed pl-2.5 border-l-2 flex items-start gap-1.5"
        style={{ borderColor: 'var(--vk-indigo)', color: 'var(--vk-text-secondary)' }}
      >
        <span className="flex-1">{displayTranslation}</span>
        {pendingTranslation && (
          <Loader2
            className="w-3 h-3 animate-spin shrink-0 mt-0.5 opacity-70"
            style={{ color: 'var(--vk-indigo)' }}
          />
        )}
      </p>
    );
  }
  if (pendingTranslation) {
    return (
      <p
        className="mt-1.5 text-xs leading-relaxed pl-2.5 border-l-2 inline-flex items-center gap-1.5 opacity-75"
        style={{ borderColor: 'var(--vk-indigo)', color: 'var(--vk-text-tertiary)' }}
      >
        <Loader2 className="w-3 h-3 animate-spin shrink-0" />
        <span>正在翻译…</span>
      </p>
    );
  }
  return null;
});

interface TranscriptSegmentRowProps {
  sessionId: string;
  seg: TranscriptSegment;
  isRetranscribingActive: boolean;
  isEditingSpeaker: boolean;
  isEditingText: boolean;
  speakerDraft: string;
  textDraft: string;
  translationDraft: string;
  useContentVisibility: boolean;
  onStartEditSpeaker: (seg: TranscriptSegment) => void;
  onCancelEditSpeaker: () => void;
  onSpeakerDraftChange: (v: string) => void;
  onSubmitSpeaker: (seg: TranscriptSegment) => void;
  onStartEditText: (seg: TranscriptSegment) => void;
  onCancelEditText: () => void;
  onTextDraftChange: (v: string) => void;
  onTranslationDraftChange: (v: string) => void;
  onSubmitText: (seg: TranscriptSegment) => void;
}

const TranscriptSegmentRow = memo(function TranscriptSegmentRow({
  sessionId,
  seg,
  isRetranscribingActive,
  isEditingSpeaker,
  isEditingText,
  speakerDraft,
  textDraft,
  translationDraft,
  useContentVisibility,
  onStartEditSpeaker,
  onCancelEditSpeaker,
  onSpeakerDraftChange,
  onSubmitSpeaker,
  onStartEditText,
  onCancelEditText,
  onTextDraftChange,
  onTranslationDraftChange,
  onSubmitText,
}: TranscriptSegmentRowProps) {
  return (
    <div
      className="rounded-xl px-3.5 py-2.5 border-l-4 transition-colors"
      style={{
        background: 'var(--vk-surface-subtle)',
        borderLeftColor: getSegmentSpeakerColor(seg.speakerRole),
        ...(useContentVisibility
          ? { contentVisibility: 'auto', containIntrinsicSize: 'auto 72px' }
          : {}),
      }}
    >
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="flex items-center gap-2">
          {isEditingSpeaker ? (
            <form
              className="flex flex-wrap items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                onSubmitSpeaker(seg);
              }}
            >
              <input
                autoFocus
                value={speakerDraft}
                onChange={(e) => onSpeakerDraftChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') onCancelEditSpeaker();
                }}
                className="px-2.5 py-1.5 text-xs rounded-xl border"
                style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
              />
              <button
                type="submit"
                className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-semibold text-white"
                style={{ background: 'var(--vk-accent)' }}
              >
                保存
              </button>
            </form>
          ) : (
            <button
              type="button"
              disabled={isRetranscribingActive}
              onClick={() => onStartEditSpeaker(seg)}
              className="inline-flex items-center gap-1 text-xs font-semibold hover:underline disabled:opacity-50"
              style={{
                color: getSegmentSpeakerColor(seg.speakerRole),
              }}
              title={isRetranscribingActive ? '正在重新转写，暂不可编辑' : '点击重命名发言人'}
            >
              {seg.speakerLabel}
              <Edit3 className="w-3 h-3 opacity-60" />
            </button>
          )}
          <span className="font-mono text-xs" style={{ color: 'var(--vk-text-tertiary)' }}>
            {formatTimestamp(seg.startMs)}
          </span>
          {seg.refined && (
            <span
              className="inline-flex items-center opacity-55 hover:opacity-100 transition-opacity cursor-default"
              style={{ color: 'var(--vk-indigo)' }}
              title="已由 AI 语义精修"
              aria-label="已由 AI 语义精修"
            >
              <Sparkles className="w-3 h-3" />
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={isRetranscribingActive}
          onClick={() => onStartEditText(seg)}
          className="inline-flex items-center gap-1 text-xs opacity-60 hover:opacity-100 disabled:opacity-30"
          style={{ color: 'var(--vk-text-secondary)' }}
          title={isRetranscribingActive ? '转写中暂不可编辑' : undefined}
        >
          <Edit3 className="w-3 h-3" /> 编辑
        </button>
      </div>
      {isEditingText ? (
        <form
          className="space-y-2 mt-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmitText(seg);
          }}
        >
          <textarea
            rows={2}
            autoFocus
            value={textDraft}
            onChange={(e) => onTextDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onCancelEditText();
            }}
            className="w-full px-2.5 py-1.5 text-sm rounded-lg border"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
          />
          {(seg.translation !== undefined || translationDraft) && (
            <textarea
              rows={2}
              value={translationDraft}
              onChange={(e) => onTranslationDraftChange(e.target.value)}
              placeholder="可选：编辑对应译文"
              className="w-full px-2.5 py-1.5 text-xs rounded-lg border"
              style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
            />
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onCancelEditText}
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
          <SegmentTranslationBlock
            sessionId={sessionId}
            segmentId={seg.id}
            translation={seg.translation}
            pendingTranslation={seg.pendingTranslation}
          />
        </>
      )}
    </div>
  );
});

export function StudioView({ onOpenPip }: StudioViewProps) {
  const providerSlice = useProviderSlice();
  const settings = useAppStore((s) => s.settings);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setSettingsSubTab = useAppStore((s) => s.setSettingsSubTab);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const renameSpeaker = useAppStore((s) => s.renameSpeaker);
  const updateSegmentText = useAppStore((s) => s.updateSegmentText);
  const restorePreviousSegments = useAppStore((s) => s.restorePreviousSegments);

  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const hasActiveInterims = useRuntimeStore((s) =>
    Object.values(s.interimSegments).some((item) => Boolean(item && item.text.trim())),
  );
  const retranscribingSessionId = useRuntimeStore((s) => s.retranscribingSessionId);
  const finalizingSessionIds = useRuntimeStore((s) => s.finalizingSessionIds);
  const importingAudio = useRuntimeStore((s) => s.importingAudio);
  const summarizingSessionId = useRuntimeStore((s) => s.summarizingSessionId);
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
  const [confirmRetranscribe, setConfirmRetranscribe] = useState(false);
  const [switchingChannels, setSwitchingChannels] = useState(false);
  const [dragOverAudio, setDragOverAudio] = useState(false);
  const [segmentQuery, setSegmentQuery] = useState('');
  const [speakerFilter, setSpeakerFilter] = useState<'all' | 'me' | 'remote'>('all');

  const importFileInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const programmaticScrollLockUntilRef = useRef(0);
  const scrollSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoReturnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAutoReturnScheduleAtRef = useRef(0);
  const scrollBottomBtnRef = useRef<ScrollBottomButtonHandle | null>(null);
  const editingRef = useRef(false);
  const wasEditingRef = useRef(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [previewKeyframe, setPreviewKeyframe] = useState<SessionKeyframe | null>(null);
  const [keyframeThumbUrls, setKeyframeThumbUrls] = useState<Record<string, string>>({});
  const screenAssistant = useRuntimeStore((s) => s.screenAssistant);
  const screenToast = useRuntimeStore((s) => s.screenToast);
  const webPipActive = useRuntimeStore((s) => s.webPipActive);
  // Web 端当 Document PiP 窗或页内悬浮胶囊正在展示时，由悬浮窗统一承载视觉分析卡片，避免与录音室顶栏重复双显
  const webOverlayHandlesAssistant =
    !bridge.isDesktop && (webPipActive || (settings.showFloatingPill && recordingStatus !== 'idle'));

  const caps = evaluateStoreCapabilities(providerSlice, bridge.isDesktop);
  const sttDisplay = resolvePrimarySttDisplay(providerSlice, bridge.isDesktop);
  const aiDisplay = resolvePrimaryAiDisplay(providerSlice, bridge.isDesktop);
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? sessions[0];
  const activeKeyframesKey = (activeSession?.keyframes ?? [])
    .map((k) => `${k.id}:${k.imagePath}`)
    .join('|');

  useEffect(() => {
    let cancelled = false;
    const kfs = activeSession?.keyframes ?? [];
    if (kfs.length === 0) {
      setKeyframeThumbUrls({});
      return;
    }
    const immediate: Record<string, string> = {};
    const missing: SessionKeyframe[] = [];
    for (const kf of kfs) {
      const direct = bridge.getLocalAssetUrl?.(kf.imagePath) || '';
      if (direct) {
        immediate[kf.id] = direct;
      } else {
        missing.push(kf);
      }
    }
    setKeyframeThumbUrls(immediate);
    if (missing.length > 0) {
      void loadKeyframeDataUrls(missing, bridge).then((loaded) => {
        if (!cancelled && Object.keys(loaded).length > 0) {
          setKeyframeThumbUrls((prev) => ({ ...prev, ...loaded }));
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [activeSession?.id, activeKeyframesKey, bridge]);
  const hasEditingSegmentInActive = Boolean(
    activeSession &&
      ((editingTextSegmentId && activeSession.segments.some((s) => s.id === editingTextSegmentId)) ||
        (editingSegmentId && activeSession.segments.some((s) => s.id === editingSegmentId))),
  );
  const isEditingTranscript = hasEditingSegmentInActive;
  editingRef.current = isEditingTranscript;
  const isRetranscribingActive = Boolean(
    activeSession && retranscribingSessionId === activeSession.id,
  );
  const segmentCount = activeSession?.segments.length ?? 0;
  const lastSeg = activeSession?.segments[segmentCount - 1];
  const streamScrollKey = `${activeSession?.id ?? ''}:${segmentCount}:${lastSeg?.id ?? ''}:${lastSeg?.text ?? ''}:${lastSeg?.translation ?? ''}`;
  const filteredSegments = useMemo(() => {
    if (!activeSession) return [];
    const q = segmentQuery.trim().toLowerCase();
    if (speakerFilter === 'all' && !q) return activeSession.segments;
    return activeSession.segments.filter((seg) => {
      if (speakerFilter !== 'all' && seg.speakerRole !== speakerFilter) return false;
      if (!q) return true;
      return (
        seg.text.toLowerCase().includes(q) ||
        (seg.translation ?? '').toLowerCase().includes(q) ||
        seg.speakerLabel.toLowerCase().includes(q)
      );
    });
  }, [activeSession?.segments, speakerFilter, segmentQuery]);
  const handleStickBottomOnContent = useCallback(() => {
    const el = listRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    if (isRetranscribingActive) {
      setEditingSegmentId(null);
      setEditingTextSegmentId(null);
    }
  }, [isRetranscribingActive]);

  useEffect(() => {
    // 切换会话（或通过快捷键/导入创建新会话）时清空编辑态与滚动倒计时，防止圆环永久暂停
    setEditingSegmentId(null);
    setEditingTextSegmentId(null);
    wasEditingRef.current = false;
    clearAutoReturnTimer();
    stickBottomRef.current = true;
    setShowScrollBottom(false);
  }, [activeSession?.id]);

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
    return () => {
      clearAutoReturnTimer();
      if (scrollSettleTimerRef.current) {
        clearTimeout(scrollSettleTimerRef.current);
        scrollSettleTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!statusNotice) return;
    const t = setTimeout(() => setStatusNotice(null), 3500);
    return () => clearTimeout(t);
  }, [statusNotice]);

  useEffect(() => {
    if (!bridge.isDesktop) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void import('@tauri-apps/api/webview')
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((event) => {
          if (!active) return;
          if (event.payload.type === 'enter' || event.payload.type === 'over') {
            setDragOverAudio(true);
          } else if (event.payload.type === 'leave') {
            setDragOverAudio(false);
          } else if (event.payload.type === 'drop') {
            setDragOverAudio(false);
            const targetPath = event.payload.paths.find((p) => isSupportedImportAudioFilename(p));
            if (!targetPath) {
              setStatusNotice('仅支持拖入 WAV 或 MP3 音频文件');
              return;
            }
            void runImportAudio({ desktopFilePath: targetPath });
          }
        }),
      )
      .then((fn) => {
        if (!active) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [bridge.isDesktop]);

  const scrollToBottom = (smooth = true) => {
    clearAutoReturnTimer();
    if (scrollSettleTimerRef.current) {
      clearTimeout(scrollSettleTimerRef.current);
      scrollSettleTimerRef.current = null;
    }
    const el = listRef.current;
    if (!el) return;
    programmaticScrollLockUntilRef.current = Date.now() + (smooth ? 600 : 120);
    stickBottomRef.current = true;
    setShowScrollBottom(false);
    if (smooth && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      scrollSettleTimerRef.current = setTimeout(() => {
        const cur = listRef.current;
        if (cur && stickBottomRef.current) {
          programmaticScrollLockUntilRef.current = Date.now() + 100;
          cur.scrollTop = cur.scrollHeight;
        }
      }, 520);
    } else {
      el.scrollTop = el.scrollHeight;
    }
  };

  const scheduleAutoReturn = (force = false) => {
    if (editingRef.current) return;
    const now = Date.now();
    if (!force && now - lastAutoReturnScheduleAtRef.current < 150) {
      return;
    }
    lastAutoReturnScheduleAtRef.current = now;
    clearAutoReturnTimer();
    scrollBottomBtnRef.current?.restartCountdown();
    autoReturnTimerRef.current = setTimeout(() => {
      const hasSelection =
        typeof window !== 'undefined' && Boolean(window.getSelection()?.toString().trim());
      if (editingRef.current || hasSelection) {
        if (!editingRef.current) {
          scheduleAutoReturn(true);
        }
        return;
      }
      scrollToBottom(true);
    }, AUTO_RETURN_LATEST_MS);
  };

  useEffect(() => {
    if (isEditingTranscript) {
      wasEditingRef.current = true;
      clearAutoReturnTimer();
      return;
    }
    if (wasEditingRef.current) {
      wasEditingRef.current = false;
      if (!stickBottomRef.current && showScrollBottom) {
        scheduleAutoReturn(true);
      }
    }
  }, [isEditingTranscript, showScrollBottom]);

  const handleListScroll = () => {
    if (Date.now() < programmaticScrollLockUntilRef.current) return;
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
      if (editingRef.current) {
        clearAutoReturnTimer();
      } else {
        scheduleAutoReturn();
      }
    }
  };

  const runImportAudio = async (options?: { file?: File; desktopFilePath?: string }) => {
    try {
      setStatusNotice(null);
      const outcome = await importAudioFileAndTranscribe(options);
      if (!outcome) return;
      if (outcome.transcribedCount !== null) {
        setStatusNotice(
          `已导入「${outcome.title}」并自动转写完成，共 ${outcome.transcribedCount} 条字幕`,
        );
      } else {
        setStatusNotice(`已导入「${outcome.title}」`);
      }
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : '导入音频文件失败');
    }
  };

  const handleImportAudioClick = () => {
    if (
      recordingStatus !== 'idle' ||
      importingAudio ||
      Boolean(retranscribingSessionId) ||
      Boolean(summarizingSessionId)
    ) {
      return;
    }
    if (bridge.isDesktop) {
      void runImportAudio();
    } else {
      importFileInputRef.current?.click();
    }
  };

  const handleSwitchCaptureMode = async (captureMic: boolean, captureSystem: boolean) => {
    if (switchingChannels || recordingStatus === 'starting') return;
    setSwitchingChannels(true);
    try {
      const msg = await updateRecordingCaptureChannels(captureMic, captureSystem);
      if (recordingStatus !== 'idle') {
        setStatusNotice(msg);
      }
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : '切换采集轨道失败');
    } finally {
      setSwitchingChannels(false);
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
      const ok = await exportSessionWavFile(activeSession, bridge);
      setStatusNotice(ok ? '已导出 WAV 音频' : '已取消导出 WAV');
    } catch (err) {
      setStatusNotice(`导出 WAV 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportMd = async () => {
    if (!activeSession) return;
    try {
      const ok = await exportSessionMarkdownFile(activeSession, bridge);
      setStatusNotice(ok ? '已导出 Markdown 转写稿' : '已取消导出 Markdown');
    } catch (err) {
      setStatusNotice(`导出 Markdown 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const runRetranscribeNow = async () => {
    setConfirmRetranscribe(false);
    if (!activeSession || retranscribingSessionId) return;
    try {
      const count = await retranscribeSession(activeSession.id);
      setStatusNotice(`双轨重新转写完成，共生成 ${count} 条转写`);
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : '重新转写失败');
    }
  };

  const handleRetranscribe = () => {
    if (!activeSession || retranscribingSessionId) return;
    if (activeSession.segments.length > 0) {
      setConfirmRetranscribe(true);
      return;
    }
    void runRetranscribeNow();
  };

  const handleRestorePrevious = async () => {
    if (!activeSession || !activeSession.previousSegmentsBackup?.length || retranscribingSessionId) {
      return;
    }
    if (restorePreviousSegments(activeSession.id)) {
      await persistSessionById(activeSession.id, bridge);
      setStatusNotice('已撤销重新转写并恢复原有转写稿');
    }
  };

  const handleOpenPiP = async () => {
    if (bridge.isDesktop) {
      const rt = useRuntimeStore.getState();
      const scopedSessionId =
        rt.recordingStatus !== 'idle' && rt.recordingSessionId
          ? rt.recordingSessionId
          : (activeSession?.id ?? null);
      if (
        rt.screenAssistant.visible &&
        rt.screenAssistant.sessionId &&
        scopedSessionId &&
        rt.screenAssistant.sessionId !== scopedSessionId
      ) {
        rt.dismissScreenAssistant();
      }
      const freshSa = useRuntimeStore.getState().screenAssistant;
      rt.setOverlayExpanded(true);
      await bridge.setOverlayVisible(
        true,
        true,
        computeVisionOverlayHeight(true, freshSa.visible, freshSa.collapsed),
      );
      return;
    }
    if (onOpenPip && (await onOpenPip())) {
      setStatusNotice('已开启浏览器置顶悬浮窗');
      return;
    }
    updateSettings({ showFloatingPill: true });
    setStatusNotice('当前浏览器不支持独立置顶窗口，已启用页内悬浮窗');
  };

  return (
    <div className="flex flex-col h-full gap-2.5 sm:gap-3.5">
      {/* 顶部：三子系统状态胶囊 + 4 语言快速选择 + 协作模式提示 */}
      <StudioTopBar
        caps={caps}
        sttDisplay={sttDisplay}
        aiDisplay={aiDisplay}
        recordingStatus={recordingStatus}
        retranscribingSessionId={retranscribingSessionId}
        isFinalizingActive={Boolean(activeSession && finalizingSessionIds.includes(activeSession.id))}
        importingAudio={importingAudio}
        sourceLanguage={settings.sourceLanguage}
        targetLanguage={settings.targetLanguage}
        isDesktop={bridge.isDesktop}
        globalShortcut={settings.globalShortcut}
        onOpenSettings={(subTab) => {
          setSettingsSubTab(subTab);
          setActiveTab('settings');
        }}
        onChangeSourceLanguage={(sourceLanguage) => updateSettings({ sourceLanguage })}
        onChangeTargetLanguage={(targetLanguage) => updateSettings({ targetLanguage })}
      />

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
            aria-label="关闭错误提示"
            className="vk-pressable p-0.5 rounded-md hover:opacity-75 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {pipelineMessage && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={APPLE_SPRING_CRISP}
          className="px-4 py-2.5 rounded-xl text-xs font-medium border flex items-center justify-between gap-2"
          style={{
            background: 'var(--vk-accent-soft)',
            color: 'var(--vk-accent)',
            borderColor: 'var(--vk-accent)',
          }}
        >
          <span>{pipelineMessage}</span>
          <button
            type="button"
            onClick={() => setPipelineStatus(null, pipelineError)}
            aria-label="关闭状态提示"
            className="vk-pressable p-0.5 rounded-md hover:opacity-75 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </motion.div>
      )}

      {statusNotice && statusNotice !== pipelineMessage && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={APPLE_SPRING_CRISP}
          className="px-4 py-2 rounded-xl text-xs font-medium border flex items-center justify-between gap-2"
          style={{
            background: 'var(--vk-surface-subtle)',
            color: 'var(--vk-text-primary)',
            borderColor: 'var(--vk-border)',
          }}
        >
          <span>{statusNotice}</span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            aria-label="关闭提示"
            className="vk-pressable p-0.5 rounded-md hover:opacity-75 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </motion.div>
      )}

      {/* Web / 移动端内联实时视觉分析卡片与抓屏轻提示（未开启页内悬浮胶囊或 PiP 时显示，避免双份重复） */}
      {!bridge.isDesktop && !webOverlayHandlesAssistant && screenToast && !screenAssistant.visible && (
        <motion.div
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={APPLE_SPRING_CRISP}
          className="px-3.5 py-2 rounded-xl text-xs font-medium border shrink-0"
          style={{
            background: 'var(--vk-indigo-soft)',
            color: 'var(--vk-indigo)',
            borderColor: 'var(--vk-indigo)',
          }}
        >
          {screenToast}
        </motion.div>
      )}
      {!bridge.isDesktop &&
        !webOverlayHandlesAssistant &&
        screenAssistant.visible &&
        (!screenAssistant.sessionId ||
          !activeSession?.id ||
          screenAssistant.sessionId === activeSession.id) && (
        <div className="shrink-0">
          <ScreenAssistantCard
            state={screenAssistant}
            onCaptureAgain={() => void triggerScreenCaptureAnalysis()}
            onToggleCollapse={() => useRuntimeStore.getState().toggleScreenAssistantCollapsed()}
            onDismiss={() => useRuntimeStore.getState().dismissScreenAssistant()}
          />
        </div>
      )}

      {/* 中央区：双轨声波 + 实时分角色字幕流 */}
      <div
        className="vk-card flex-1 min-h-0 flex flex-col overflow-hidden relative"
        onDragOver={(e) => {
          if (bridge.isDesktop) return;
          e.preventDefault();
          setDragOverAudio(true);
        }}
        onDragLeave={(e) => {
          if (bridge.isDesktop) return;
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragOverAudio(false);
          }
        }}
        onDrop={(e) => {
          if (bridge.isDesktop) return;
          e.preventDefault();
          setDragOverAudio(false);
          const dropped = Array.from(e.dataTransfer.files).find((f) =>
            isSupportedImportAudioFilename(f.name),
          );
          if (!dropped) {
            setStatusNotice('仅支持拖入 WAV 或 MP3 音频文件');
            return;
          }
          void runImportAudio({ file: dropped });
        }}
      >
        <input
          ref={importFileInputRef}
          type="file"
          accept=".wav,.mp3,audio/wav,audio/mpeg"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) {
              void runImportAudio({ file });
            }
          }}
        />
        {dragOverAudio && (
          <div
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 pointer-events-none rounded-2xl border-2 border-dashed"
            style={{
              background: 'color-mix(in srgb, var(--vk-bg-elevated) 82%, transparent)',
              backdropFilter: 'blur(16px)',
              borderColor: 'var(--vk-accent)',
            }}
          >
            <Upload className="w-7 h-7" style={{ color: 'var(--vk-accent)' }} />
            <div className="text-sm font-semibold" style={{ color: 'var(--vk-accent)' }}>
              松开即可导入 WAV / MP3 录音
            </div>
            <div className="text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
              {caps.sttReady ? '导入完成后将自动开始转写' : '导入后可在配置 STT 后随时转写'}
            </div>
          </div>
        )}
        <div
          className="px-3 py-2.5 sm:px-5 sm:py-3.5 border-b flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2.5 sm:gap-4"
          style={{ borderColor: 'var(--vk-border)' }}
        >
          <div
            className="grid grid-cols-3 sm:inline-flex items-center p-0.5 rounded-xl border text-xs w-full sm:w-auto"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
          >
            {(
              [
                { id: 'dual', label: '双轨', mic: true, sys: true },
                { id: 'mic', label: '仅麦克风', mic: true, sys: false },
                { id: 'system', label: '仅系统音', mic: false, sys: true },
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
                  disabled={recordingStatus === 'starting' || switchingChannels}
                  title={
                    !bridge.isDesktop && mode.sys
                      ? '开启系统音时请在浏览器弹窗中勾选共享音频'
                      : undefined
                  }
                  onClick={() => void handleSwitchCaptureMode(mode.mic, mode.sys)}
                  className="vk-pressable px-2 sm:px-2.5 py-1.5 sm:py-1 rounded-lg font-medium text-center whitespace-nowrap transition-colors disabled:opacity-60"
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
            className="px-3 py-2 sm:px-5 border-b flex items-center justify-between gap-2 text-xs"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
          >
            <label className="vk-search-box flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1.5 text-xs flex-1 min-w-0 sm:flex-none sm:w-60">
              <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-text-tertiary)' }} />
              <input
                type="search"
                value={segmentQuery}
                onChange={(e) => setSegmentQuery(e.target.value)}
                placeholder="筛选字幕或译文…"
                className="w-full bg-transparent outline-none min-w-0"
              />
            </label>
            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              {(
                [
                  { id: 'all', shortLabel: '全部', fullLabel: '全部发言人' },
                  { id: 'me', shortLabel: '我方', fullLabel: '我方' },
                  { id: 'remote', shortLabel: '对方', fullLabel: '对方' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={speakerFilter === f.id}
                  onClick={() => setSpeakerFilter(f.id)}
                  className="vk-pressable px-2 sm:px-2.5 py-1 rounded-xl font-medium border whitespace-nowrap"
                  style={{
                    borderColor: speakerFilter === f.id ? 'var(--vk-accent)' : 'var(--vk-border)',
                    background:
                      speakerFilter === f.id ? 'var(--vk-accent-soft)' : 'var(--vk-surface-solid)',
                    color:
                      speakerFilter === f.id ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                  }}
                >
                  <span className="sm:hidden">{f.shortLabel}</span>
                  <span className="hidden sm:inline">{f.fullLabel}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 字幕流区域 */}
        <div
          ref={listRef}
          onScroll={handleListScroll}
          onWheel={() => {
            if (!stickBottomRef.current && !editingRef.current) scheduleAutoReturn();
          }}
          onTouchMove={() => {
            if (!stickBottomRef.current && !editingRef.current) scheduleAutoReturn();
          }}
          className="flex-1 overflow-y-auto p-3 sm:p-5 space-y-2 sm:space-y-2.5 vk-scroll-fade"
        >
          {!activeSession || (activeSession.segments.length === 0 && !hasActiveInterims) ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto py-6 sm:py-12 px-2">
              <div
                className="w-12 h-12 rounded-2xl flex items-center justify-center mb-3"
                style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
              >
                <Mic className="w-6 h-6" />
              </div>
              <h3 className="vk-section-title text-base mb-1">点击下方红色按钮，随时开始录制</h3>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--vk-text-secondary)' }}>
                {!caps.sttReady
                  ? '当前尚未启用或配置 STT 服务，录音将保存为 16kHz 双声道 WAV；配置 STT 后可随时「重新转写」。'
                  : '双轨采集就绪：我方麦克风与对方系统音自动分离，支持实时字幕、Model 翻译与 16kHz 双声道 WAV 保存。'}
              </p>
              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                {!caps.sttReady && (
                  <button
                    type="button"
                    onClick={() => {
                      setSettingsSubTab('stt');
                      setActiveTab('settings');
                    }}
                    className="vk-pressable px-3.5 py-1.5 rounded-xl text-xs font-semibold text-white"
                    style={{ background: 'var(--vk-accent)' }}
                  >
                    去配置 STT（推荐 Azure / Groq）
                  </button>
                )}
                <button
                  type="button"
                  disabled={
                    recordingStatus !== 'idle' ||
                    importingAudio ||
                    Boolean(retranscribingSessionId) ||
                    Boolean(summarizingSessionId)
                  }
                  onClick={handleImportAudioClick}
                  className="vk-pressable px-3.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1.5 disabled:opacity-45"
                  style={{
                    borderColor: 'var(--vk-border)',
                    background: 'var(--vk-surface-solid)',
                    color: 'var(--vk-text-primary)',
                  }}
                >
                  <Upload className="w-3.5 h-3.5" />
                  {importingAudio ? '正在导入…' : '导入 WAV / MP3 录音'}
                </button>
              </div>
            </div>
          ) : (
            filteredSegments.map((seg) => (
              <TranscriptSegmentRow
                key={seg.id}
                sessionId={activeSession.id}
                seg={seg}
                isRetranscribingActive={isRetranscribingActive}
                isEditingSpeaker={editingSegmentId === seg.id}
                isEditingText={editingTextSegmentId === seg.id}
                speakerDraft={editingSegmentId === seg.id ? speakerDraft : ''}
                textDraft={editingTextSegmentId === seg.id ? textDraft : ''}
                translationDraft={editingTextSegmentId === seg.id ? translationDraft : ''}
                useContentVisibility={filteredSegments.length > 100}
                onStartEditSpeaker={(target) => {
                  setEditingSegmentId(target.id);
                  setSpeakerDraft(target.speakerLabel);
                }}
                onCancelEditSpeaker={() => setEditingSegmentId(null)}
                onSpeakerDraftChange={setSpeakerDraft}
                onSubmitSpeaker={(target) => {
                  if (speakerDraft.trim()) {
                    renameSpeaker(activeSession.id, target.speakerId, speakerDraft.trim());
                    void persistSessionById(activeSession.id, bridge).catch(() => {});
                  }
                  setEditingSegmentId(null);
                }}
                onStartEditText={(target) => {
                  setEditingTextSegmentId(target.id);
                  setTextDraft(target.text);
                  setTranslationDraft(target.translation ?? '');
                }}
                onCancelEditText={() => setEditingTextSegmentId(null)}
                onTextDraftChange={setTextDraft}
                onTranslationDraftChange={setTranslationDraft}
                onSubmitText={(target) => {
                  const nextText = textDraft.trim();
                  if (!nextText) return;
                  const prevText = target.text.trim();
                  const prevTrans = (target.translation ?? '').trim();
                  const nextTrans = translationDraft.trim();
                  updateSegmentText(
                    activeSession.id,
                    target.id,
                    nextText,
                    target.translation !== undefined || nextTrans ? nextTrans : undefined,
                  );
                  void persistSessionById(activeSession.id, bridge).catch(() => {});
                  setEditingTextSegmentId(null);
                  const shouldRetranslate = nextText !== prevText && nextTrans === prevTrans;
                  const queued = shouldRetranslate
                    ? retranslateEditedSegment(activeSession.id, target.id, {
                        hadPreviousTranslation: Boolean(prevTrans),
                      })
                    : false;
                  setStatusNotice(queued ? '已保存字幕修改，正在重新翻译…' : '已保存字幕修改');
                }}
              />
            ))
          )}
          <InterimSegmentsFeed
            liveTranslateEnabled={settings.liveTranslateEnabled}
            onContentChange={handleStickBottomOnContent}
          />
        </div>

        <ScrollBottomButton
          ref={scrollBottomBtnRef}
          visible={showScrollBottom}
          paused={isEditingTranscript}
          onClick={() => scrollToBottom(true)}
        />
      </div>

      {/* 已标记关键帧列表（全平台抓屏视觉分析沉淀） */}
      {activeSession && (activeSession.keyframes?.length ?? 0) > 0 && (
        <div
          className="vk-card px-3 sm:px-3.5 py-2 sm:py-2.5 flex items-center gap-2.5 overflow-x-auto shrink-0"
          aria-label="已标记关键帧"
        >
          <div
            className="inline-flex items-center gap-1.5 text-xs font-semibold shrink-0"
            style={{ color: 'var(--vk-indigo)' }}
          >
            <Camera className="w-3.5 h-3.5" />
            <span>已标记关键帧 ({activeSession.keyframes!.length})</span>
          </div>
          <div className="flex items-center gap-2 min-w-0">
            {activeSession.keyframes!.map((kf, idx) => {
              const thumbUrl = keyframeThumbUrls[kf.id] || bridge.getLocalAssetUrl?.(kf.imagePath) || '';
              return (
                <div
                  key={kf.id}
                  className="group relative flex items-center gap-2 pl-1.5 pr-2 py-1 rounded-xl border shrink-0 max-w-[230px]"
                  style={{
                    borderColor: 'var(--vk-border)',
                    background: 'var(--vk-surface-subtle)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setPreviewKeyframe(kf)}
                    className="flex items-center gap-2 min-w-0 text-left"
                    title={`${kf.caption}\n${kf.aiAnalysis}`}
                  >
                    {thumbUrl && (
                      <img
                        src={thumbUrl}
                        alt={kf.caption}
                        className="w-11 h-7 rounded-md object-cover border shrink-0"
                        style={{ borderColor: 'var(--vk-border)' }}
                      />
                    )}
                    <div className="min-w-0">
                      <div className="text-[11px] font-semibold truncate">
                        #{kf.index ?? idx + 1} {kf.caption}
                      </div>
                      <div
                        className="text-[10px] font-mono"
                        style={{ color: 'var(--vk-text-tertiary)' }}
                      >
                        {formatTimestamp(kf.timestamp)}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => void removeSessionKeyframe(activeSession.id, kf)}
                    className="vk-pressable p-1 rounded-md opacity-55 hover:opacity-100 shrink-0"
                    title="删除此关键帧"
                    aria-label="删除关键帧"
                  >
                    <Trash2 className="w-3 h-3" style={{ color: 'var(--vk-red)' }} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 底部悬浮控制岛 */}
      <StudioControlDock
        liveSttEnabled={settings.liveSttEnabled}
        liveTranslateEnabled={settings.liveTranslateEnabled}
        recordingStatus={recordingStatus}
        retranscribingSessionId={retranscribingSessionId}
        isFinalizingActive={Boolean(activeSession && finalizingSessionIds.includes(activeSession.id))}
        importingAudio={importingAudio}
        summarizingSessionId={summarizingSessionId}
        sttReady={caps.sttReady}
        activeSession={activeSession}
        onToggleLiveStt={() => updateSettings({ liveSttEnabled: !settings.liveSttEnabled })}
        onToggleLiveTranslate={() =>
          updateSettings({ liveTranslateEnabled: !settings.liveTranslateEnabled })
        }
        onOpenPiP={() => void handleOpenPiP()}
        onCaptureScreen={() => void triggerScreenCaptureAnalysis()}
        captureShortcutLabel={
          bridge.platformName === 'macos'
            ? (settings.screenCaptureShortcut || 'Alt+A').replace(/Alt/gi, 'Option')
            : settings.screenCaptureShortcut || 'Alt+A'
        }
        onToggleRecord={() => void handleToggleRecord()}
        onImportAudio={handleImportAudioClick}
        onRetranscribe={handleRetranscribe}
        onRestorePrevious={() => void handleRestorePrevious()}
        onExportWav={() => void handleExportWav()}
        onExportMd={() => void handleExportMd()}
        onSummaryOrPdf={() => {
          if (activeSession?.summaryMarkdown) {
            void exportSessionSummaryPdf(activeSession, bridge).catch(() => {});
          } else {
            setActiveTab('summary');
          }
        }}
      />

      <AppleConfirmDialog
        open={confirmRetranscribe}
        title="确认重新转写"
        message="将按左右声道重新识别并覆盖当前转写稿（含手工修改与译文）。系统会自动保留上一版本供随时撤销。"
        confirmLabel="开始重新转写"
        onConfirm={() => void runRetranscribeNow()}
        onCancel={() => setConfirmRetranscribe(false)}
      />

      {/* 关键帧大图与 AI 分析预览弹窗 */}
      {previewKeyframe && activeSession && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55 backdrop-blur-xs"
          onClick={() => setPreviewKeyframe(null)}
        >
          <div
            className="vk-card max-w-2xl w-full max-h-[85vh] overflow-y-auto p-4 space-y-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-semibold truncate">{previewKeyframe.caption}</div>
                <div className="text-[11px] font-mono" style={{ color: 'var(--vk-text-tertiary)' }}>
                  时间戳 {formatTimestamp(previewKeyframe.timestamp)}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const target = previewKeyframe;
                    setPreviewKeyframe(null);
                    void removeSessionKeyframe(activeSession.id, target);
                  }}
                  className="vk-pressable px-2.5 py-1 rounded-lg text-xs font-medium border inline-flex items-center gap-1"
                  style={{ borderColor: 'var(--vk-red)', color: 'var(--vk-red)' }}
                >
                  <Trash2 className="w-3.5 h-3.5" /> 删除
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewKeyframe(null)}
                  className="vk-pressable p-1.5 rounded-lg border"
                  style={{ borderColor: 'var(--vk-border)' }}
                  aria-label="关闭预览"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            {(keyframeThumbUrls[previewKeyframe.id] ||
              bridge.getLocalAssetUrl?.(previewKeyframe.imagePath)) && (
              <img
                src={
                  keyframeThumbUrls[previewKeyframe.id] ||
                  bridge.getLocalAssetUrl?.(previewKeyframe.imagePath)
                }
                alt={previewKeyframe.caption}
                className="w-full rounded-xl border object-contain max-h-[46vh]"
                style={{ borderColor: 'var(--vk-border)' }}
              />
            )}
            {previewKeyframe.aiAnalysis && (
              <div
                className="p-3 rounded-xl text-xs leading-relaxed whitespace-pre-wrap"
                style={{ background: 'var(--vk-surface-subtle)' }}
              >
                {previewKeyframe.aiAnalysis}
              </div>
            )}
            {previewKeyframe.transcriptSnippet && (
              <div className="space-y-1">
                <div className="text-[11px] font-semibold" style={{ color: 'var(--vk-text-tertiary)' }}>
                  捕获时的近 30 秒对话上下文
                </div>
                <div
                  className="p-2.5 rounded-xl text-[11px] leading-relaxed whitespace-pre-wrap max-h-28 overflow-y-auto"
                  style={{
                    background: 'var(--vk-surface-subtle)',
                    color: 'var(--vk-text-secondary)',
                  }}
                >
                  {previewKeyframe.transcriptSnippet}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
