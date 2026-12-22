import {
  Camera,
  Captions,
  FileAudio,
  FileText,
  Languages,
  Mic,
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
  return (
    <div
      data-tour="studio-bottom-bar"
      className="vk-glass-chrome rounded-2xl px-3.5 py-2.5 flex flex-wrap items-center justify-center gap-2.5 lg:grid lg:grid-cols-[1fr_auto_1fr] lg:items-center lg:gap-3"
    >
      <div className="flex flex-wrap items-center justify-start gap-1.5">
        <button
          type="button"
          aria-pressed={liveSttEnabled}
          onClick={onToggleLiveStt}
          className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium border whitespace-nowrap shrink-0"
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
          className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium border whitespace-nowrap shrink-0"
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
          className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium border whitespace-nowrap shrink-0"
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
            className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold text-white shadow-sm whitespace-nowrap shrink-0"
            style={{ background: 'var(--vk-indigo)' }}
            title={`一键抓屏实时分析（快捷键 ${captureShortcutLabel || 'Alt+A'}）`}
          >
            <Camera className="w-3.5 h-3.5 shrink-0" />
            抓屏
          </button>
        )}
      </div>

      {/* 主录音物理按压按钮（永远居中对齐） */}
      <div className="flex items-center justify-center gap-2 shrink-0">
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
            className="vk-pressable px-3 py-2 rounded-full text-xs font-semibold border inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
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
          className="vk-pressable px-5 py-2 rounded-full text-sm font-semibold inline-flex items-center gap-2 shadow-md disabled:opacity-45 whitespace-nowrap shrink-0"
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
              <Square className="w-4 h-4 fill-current shrink-0" /> 启动中 · 取消
            </>
          ) : (
            <>
              <Square className="w-4 h-4 fill-current shrink-0" /> 停止录音
            </>
          )}
        </button>
      </div>

      {/* 补救重转与快捷导出组（右对齐） */}
      <div className="flex flex-wrap items-center justify-end gap-1.5">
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
        {Boolean(activeSession?.previousSegmentsBackup?.length) &&
          recordingStatus === 'idle' &&
          !isAnyRetranscribing && (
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
          disabled={!activeSession || recordingStatus !== 'idle'}
          onClick={onExportWav}
          className="vk-pressable px-2 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40 whitespace-nowrap shrink-0"
          style={{ borderColor: 'var(--vk-border)' }}
          title={
            !activeSession
              ? '暂无录音'
              : recordingStatus !== 'idle'
                ? '停止录音后可导出'
                : undefined
          }
        >
          <FileAudio className="w-3.5 h-3.5 shrink-0" />
          WAV
        </button>
        <button
          type="button"
          disabled={!activeSession || recordingStatus !== 'idle'}
          onClick={onExportMd}
          className="vk-pressable px-2 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40 whitespace-nowrap shrink-0"
          style={{ borderColor: 'var(--vk-border)' }}
          title={
            !activeSession
              ? '暂无录音'
              : recordingStatus !== 'idle'
                ? '停止录音后可导出'
                : undefined
          }
        >
          <FileText className="w-3.5 h-3.5 shrink-0" />
          MD
        </button>
        <button
          type="button"
          disabled={
            !activeSession ||
            recordingStatus !== 'idle' ||
            (isFinalizingActive && !activeSession?.summaryMarkdown)
          }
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
          className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1 disabled:opacity-40 whitespace-nowrap shrink-0"
          style={{ background: 'var(--vk-accent)' }}
        >
          <Sparkles className="w-3.5 h-3.5 shrink-0" />
          {activeSession?.summaryMarkdown ? '导出 PDF' : '去总结'}
        </button>
      </div>
    </div>
  );
}
