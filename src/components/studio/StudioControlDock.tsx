import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Camera,
  Captions,
  FileAudio,
  FileText,
  Languages,
  Mic,
  MoreHorizontal,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  Upload,
} from 'lucide-react';
import {
  pauseRecordingSession,
  resumeRecordingSession,
} from '../../services/recording-controller';
import type { RecordingSession } from '../../types/domain';
import { APPLE_SPRING_CRISP } from '../SpringPrimitives';

interface StudioControlDockProps {
  liveSttEnabled: boolean;
  liveTranslateEnabled: boolean;
  recordingStatus: 'idle' | 'starting' | 'recording' | 'paused';
  retranscribingSessionId: string | null;
  isFinalizingActive?: boolean;
  importingAudio: boolean;
  summarizingSessionId: string | null;
  sttReady: boolean;
  activeSession?: RecordingSession;
  onToggleLiveStt: () => void;
  onToggleLiveTranslate: () => void;
  onOpenPiP: () => void;
  onCaptureScreen?: () => void;
  captureShortcutLabel?: string;
  onToggleRecord: () => void;
  onImportAudio: () => void;
  onRetranscribe: () => void;
  onRestorePrevious: () => void;
  onExportWav: () => void;
  onExportMd: () => void;
  onSummaryOrPdf: () => void;
}

export function StudioControlDock({
  liveSttEnabled,
  liveTranslateEnabled,
  recordingStatus,
  retranscribingSessionId,
  isFinalizingActive = false,
  importingAudio,
  summarizingSessionId,
  sttReady,
  activeSession,
  onToggleLiveStt,
  onToggleLiveTranslate,
  onOpenPiP,
  onCaptureScreen,
  captureShortcutLabel,
  onToggleRecord,
  onImportAudio,
  onRetranscribe,
  onRestorePrevious,
  onExportWav,
  onExportMd,
  onSummaryOrPdf,
}: StudioControlDockProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [moreOpen]);

  const isRetranscribingCurrent = Boolean(
    activeSession && retranscribingSessionId === activeSession.id,
  );
  const isAnyRetranscribing = Boolean(retranscribingSessionId);
  const isSummarizingCurrent = Boolean(activeSession && summarizingSessionId === activeSession.id);
  const isAnySummarizing = Boolean(summarizingSessionId);
  const importDisabled =
    recordingStatus !== 'idle' || isAnyRetranscribing || isAnySummarizing || importingAudio;
  const importTitle =
    recordingStatus !== 'idle'
      ? '请先停止录音后再导入音频'
      : importingAudio
        ? '正在导入音频文件…'
        : isAnyRetranscribing
          ? '正在转写中，完成后可导入音频'
          : isAnySummarizing
            ? '正在生成总结，完成后可导入音频'
            : '导入本地 WAV / MP3 录音文件（已配 STT 时自动开始转写）';
  const retranscribeDisabled =
    !activeSession ||
    recordingStatus !== 'idle' ||
    isFinalizingActive ||
    importingAudio ||
    isAnyRetranscribing ||
    isSummarizingCurrent ||
    !sttReady;

  const retranscribeTitle = !activeSession
    ? '暂无可重新转写的录音'
    : recordingStatus !== 'idle'
      ? '请先停止录音后再重新转写'
      : isFinalizingActive
        ? '正在后台完成尾句精修与翻译，稍候即可重新转写'
        : importingAudio
        ? '正在导入音频文件，请稍候'
        : isAnyRetranscribing
          ? '正在重新转写，请稍候'
          : isSummarizingCurrent
            ? '正在生成总结，完成后可重新转写'
            : !sttReady
              ? '请先启用并配置 STT 服务'
              : '使用当前 STT 按双声道重新转写（自动保留撤销备份）';

  const canRestorePrevious =
    Boolean(activeSession?.previousSegmentsBackup?.length) &&
    recordingStatus === 'idle' &&
    !isAnyRetranscribing;

  const exportDisabled = !activeSession || recordingStatus !== 'idle';
  const exportTitle = !activeSession
    ? '暂无录音'
    : recordingStatus !== 'idle'
      ? '停止录音后可导出'
      : undefined;

  const liveToggles = (
    <div className="grid grid-cols-3 sm:flex sm:items-center sm:justify-start gap-1.5 w-full sm:w-auto">
      <button
        type="button"
        aria-pressed={liveSttEnabled}
        onClick={onToggleLiveStt}
        className="vk-pressable inline-flex items-center justify-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-xl text-[11px] sm:text-xs font-medium border whitespace-nowrap shrink-0"
        style={{
          background: liveSttEnabled ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
          color: liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
          borderColor: liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-border)',
        }}
      >
        <Captions className="w-3.5 h-3.5 shrink-0" />
        实时字幕
      </button>
      <button
        type="button"
        aria-pressed={liveTranslateEnabled}
        onClick={onToggleLiveTranslate}
        className="vk-pressable inline-flex items-center justify-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-xl text-[11px] sm:text-xs font-medium border whitespace-nowrap shrink-0"
        style={{
          background: liveTranslateEnabled ? 'var(--vk-indigo-soft)' : 'var(--vk-surface-subtle)',
          color: liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)',
          borderColor: liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-border)',
        }}
      >
        <Languages className="w-3.5 h-3.5 shrink-0" />
        实时翻译
      </button>
      <button
        type="button"
        onClick={onOpenPiP}
        className="vk-pressable inline-flex items-center justify-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-xl text-[11px] sm:text-xs font-medium border whitespace-nowrap shrink-0"
        style={{
          background: 'var(--vk-surface-subtle)',
          borderColor: 'var(--vk-border)',
          color: 'var(--vk-text-secondary)',
        }}
      >
        <PictureInPicture2 className="w-3.5 h-3.5 shrink-0" />
        悬浮窗
      </button>
      {onCaptureScreen && (
        <button
          type="button"
          onClick={onCaptureScreen}
          className="vk-pressable hidden sm:inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold text-white shadow-sm whitespace-nowrap shrink-0"
          style={{ background: 'var(--vk-indigo)' }}
          title={`一键抓屏实时视觉分析（快捷键 ${captureShortcutLabel || 'Alt+A'}）`}
        >
          <Camera className="w-3.5 h-3.5 shrink-0" />
          抓屏
        </button>
      )}
    </div>
  );

  const recordHeroControls = (
    <div className="flex items-center justify-center gap-1.5 sm:gap-2 shrink-0">
      {recordingStatus !== 'idle' && recordingStatus !== 'starting' && (
        <button
          type="button"
          onClick={() =>
            void (
              recordingStatus === 'recording'
                ? pauseRecordingSession()
                : resumeRecordingSession()
            ).catch(() => {})
          }
          className="vk-pressable px-2.5 sm:px-3 py-2 rounded-full text-xs font-semibold border inline-flex items-center gap-1 sm:gap-1.5 whitespace-nowrap shrink-0"
          style={{
            borderColor: recordingStatus === 'paused' ? 'var(--vk-accent)' : 'var(--vk-orange)',
            background:
              recordingStatus === 'paused' ? 'var(--vk-accent-soft)' : 'var(--vk-orange-soft)',
            color: recordingStatus === 'paused' ? 'var(--vk-accent)' : 'var(--vk-orange)',
          }}
        >
          {recordingStatus === 'paused' ? (
            <>
              <Play className="w-3.5 h-3.5 shrink-0" /> 继续
            </>
          ) : (
            <>
              <Pause className="w-3.5 h-3.5 shrink-0" /> 暂停
            </>
          )}
        </button>
      )}
      <button
        type="button"
        disabled={recordingStatus === 'idle' && (isAnyRetranscribing || importingAudio)}
        title={
          recordingStatus === 'idle' && importingAudio
            ? '正在导入音频，请稍候'
            : recordingStatus === 'idle' && isAnyRetranscribing
              ? '正在重新转写，请稍候'
              : undefined
        }
        onClick={onToggleRecord}
        className="vk-pressable px-4 sm:px-5 py-2 rounded-full text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 sm:gap-2 shadow-md disabled:opacity-45 whitespace-nowrap shrink-0"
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
            <Mic className="w-4 h-4 shrink-0" /> 开始录音
          </>
        ) : recordingStatus === 'starting' ? (
          <>
            <Square className="w-3.5 h-3.5 fill-current shrink-0" /> 启动中 · 取消
          </>
        ) : (
          <>
            <Square className="w-3.5 h-3.5 fill-current shrink-0" /> 停止录音
          </>
        )}
      </button>
    </div>
  );

  const summaryPrimaryBtn = (
    <button
      type="button"
      disabled={exportDisabled || (isFinalizingActive && !activeSession?.summaryMarkdown)}
      title={
        !activeSession
          ? '暂无录音'
          : recordingStatus !== 'idle'
            ? '停止录音后可用'
            : isFinalizingActive && !activeSession?.summaryMarkdown
              ? '正在后台完成尾句精修与翻译，稍候即可总结'
              : undefined
      }
      onClick={onSummaryOrPdf}
      className="vk-pressable px-3 sm:px-2.5 py-2 sm:py-1.5 rounded-full sm:rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1 disabled:opacity-40 whitespace-nowrap shrink-0"
      style={{ background: 'var(--vk-accent)' }}
    >
      <Sparkles className="w-3.5 h-3.5 shrink-0" />
      {activeSession?.summaryMarkdown ? '导出 PDF' : '去总结'}
    </button>
  );

  const secondaryUtilityButtons = (
    <>
      <button
        type="button"
        disabled={importDisabled}
        onClick={onImportAudio}
        className="vk-pressable px-2 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40 whitespace-nowrap shrink-0"
        style={{ borderColor: 'var(--vk-border)' }}
        title={importTitle}
      >
        <Upload className="w-3.5 h-3.5 shrink-0" />
        {importingAudio ? '导入中…' : '导入'}
      </button>
      <button
        type="button"
        disabled={retranscribeDisabled}
        onClick={onRetranscribe}
        className="vk-pressable px-2 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40 whitespace-nowrap shrink-0"
        style={{ borderColor: 'var(--vk-border)' }}
        title={retranscribeTitle}
      >
        <RefreshCw
          className={`w-3.5 h-3.5 shrink-0 ${
            isRetranscribingCurrent ? 'animate-spin' : ''
          }`}
        />
        {isRetranscribingCurrent ? '转写中…' : '重转'}
      </button>
      {canRestorePrevious && (
        <button
          type="button"
          onClick={onRestorePrevious}
          className="vk-pressable px-2 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 whitespace-nowrap shrink-0"
          style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-orange)' }}
          title="恢复重转前的原字幕"
        >
          <RotateCcw className="w-3.5 h-3.5 shrink-0" />
          撤销
        </button>
      )}
      <button
        type="button"
        disabled={exportDisabled}
        onClick={onExportWav}
        className="vk-pressable px-2 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40 whitespace-nowrap shrink-0"
        style={{ borderColor: 'var(--vk-border)' }}
        title={exportTitle}
      >
        <FileAudio className="w-3.5 h-3.5 shrink-0" />
        WAV
      </button>
      <button
        type="button"
        disabled={exportDisabled}
        onClick={onExportMd}
        className="vk-pressable px-2 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40 whitespace-nowrap shrink-0"
        style={{ borderColor: 'var(--vk-border)' }}
        title={exportTitle}
      >
        <FileText className="w-3.5 h-3.5 shrink-0" />
        MD
      </button>
    </>
  );

  return (
    <div
      data-tour="studio-bottom-bar"
      className="vk-glass-chrome rounded-2xl px-2.5 py-2 sm:px-3.5 sm:py-2.5 relative"
    >
      {/* 手机小屏（< 640px）：顶部 3 等分实时开关 + 底部「更多菜单 | 主录音按钮 | 去总结」两层极简布局 */}
      <div className="flex flex-col gap-2 sm:hidden">
        {liveToggles}
        <div className="flex items-center justify-between gap-2">
          <div ref={moreMenuRef} className="relative shrink-0">
            <button
              type="button"
              aria-label="更多音频操作"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
              className="vk-pressable px-2.5 py-2 rounded-full text-xs font-medium border inline-flex items-center gap-1 whitespace-nowrap"
              style={{
                borderColor: moreOpen ? 'var(--vk-accent)' : 'var(--vk-border)',
                background: moreOpen ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
                color: moreOpen ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
              }}
            >
              <MoreHorizontal className="w-4 h-4 shrink-0" />
              {recordingStatus === 'idle' && <span>更多</span>}
            </button>

            <AnimatePresence>
              {moreOpen && (
                <motion.div
                  role="menu"
                  initial={{ opacity: 0, y: 8, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 6, scale: 0.96 }}
                  transition={APPLE_SPRING_CRISP}
                  style={{ transformOrigin: 'bottom left' }}
                  className="vk-glass-popover absolute left-0 bottom-full mb-2 w-48 rounded-2xl p-1.5 z-40 space-y-0.5"
                >
                  {onCaptureScreen && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          onCaptureScreen();
                        }}
                        className="vk-pressable w-full px-3 py-2 rounded-xl text-xs font-semibold flex items-center gap-2.5 text-left"
                        style={{
                          background: 'var(--vk-indigo-soft)',
                          color: 'var(--vk-indigo)',
                        }}
                      >
                        <Camera className="w-3.5 h-3.5 shrink-0" />
                        <span>抓屏 / 选图视觉分析</span>
                      </button>
                      <div className="my-1 border-t" style={{ borderColor: 'var(--vk-border)' }} />
                    </>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={importDisabled}
                    onClick={() => {
                      setMoreOpen(false);
                      onImportAudio();
                    }}
                    className="vk-pressable w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-2.5 text-left disabled:opacity-40 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <Upload className="w-3.5 h-3.5 shrink-0" />
                    <span>{importingAudio ? '正在导入…' : '导入 WAV / MP3'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={retranscribeDisabled}
                    onClick={() => {
                      setMoreOpen(false);
                      onRetranscribe();
                    }}
                    className="vk-pressable w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-2.5 text-left disabled:opacity-40 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 shrink-0 ${
                        isRetranscribingCurrent ? 'animate-spin' : ''
                      }`}
                    />
                    <span>{isRetranscribingCurrent ? '正在转写…' : '重新转写'}</span>
                  </button>
                  {canRestorePrevious && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        onRestorePrevious();
                      }}
                      className="vk-pressable w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-2.5 text-left hover:bg-black/5 dark:hover:bg-white/10"
                      style={{ color: 'var(--vk-orange)' }}
                    >
                      <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                      <span>撤销重转（恢复原字幕）</span>
                    </button>
                  )}
                  <div className="my-1 border-t" style={{ borderColor: 'var(--vk-border)' }} />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={exportDisabled}
                    onClick={() => {
                      setMoreOpen(false);
                      onExportWav();
                    }}
                    className="vk-pressable w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-2.5 text-left disabled:opacity-40 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <FileAudio className="w-3.5 h-3.5 shrink-0" />
                    <span>导出 WAV 音频</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={exportDisabled}
                    onClick={() => {
                      setMoreOpen(false);
                      onExportMd();
                    }}
                    className="vk-pressable w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-2.5 text-left disabled:opacity-40 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <FileText className="w-3.5 h-3.5 shrink-0" />
                    <span>导出 Markdown</span>
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {recordHeroControls}
          {summaryPrimaryBtn}
        </div>
      </div>

      {/* 平板 / 窄桌面（640px–1279px）：两行对称工整排布，杜绝单行硬挤折行 */}
      <div className="hidden sm:flex xl:hidden flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          {liveToggles}
          {recordHeroControls}
          {summaryPrimaryBtn}
        </div>
        <div
          className="flex items-center justify-center gap-1.5 pt-2 border-t"
          style={{ borderColor: 'var(--vk-border)' }}
        >
          {secondaryUtilityButtons}
        </div>
      </div>

      {/* 宽桌面（>= 1280px）：经典三列居中对称单行控制坞 */}
      <div className="hidden xl:grid xl:grid-cols-[1fr_auto_1fr] xl:items-center xl:gap-3">
        {liveToggles}
        {recordHeroControls}
        <div className="flex items-center justify-end gap-1.5">
          {secondaryUtilityButtons}
          {summaryPrimaryBtn}
        </div>
      </div>
    </div>
  );
}
