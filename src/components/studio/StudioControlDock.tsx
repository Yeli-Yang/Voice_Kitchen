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
    importingAudio ||
    isAnyRetranscribing ||
    isSummarizingCurrent ||
    !sttReady;

  const retranscribeTitle = !activeSession
    ? '暂无可重新转写的录音'
    : recordingStatus !== 'idle'
      ? '请先停止录音后再重新转写'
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
      className="vk-glass-chrome rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-pressed={liveSttEnabled}
          onClick={onToggleLiveStt}
          className="vk-pressable inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border"
          style={{
            background: liveSttEnabled ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
            color: liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
            borderColor: liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-border)',
          }}
        >
          <Captions className="w-4 h-4" />
          实时字幕
        </button>
        <button
          type="button"
          aria-pressed={liveTranslateEnabled}
          onClick={onToggleLiveTranslate}
          className="vk-pressable inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border"
          style={{
            background: liveTranslateEnabled ? 'var(--vk-indigo-soft)' : 'var(--vk-surface-subtle)',
            color: liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)',
            borderColor: liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-border)',
          }}
        >
          <Languages className="w-4 h-4" />
          实时翻译
        </button>
        <button
          type="button"
          onClick={onOpenPiP}
          className="vk-pressable inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border"
          style={{
            background: 'var(--vk-surface-subtle)',
            borderColor: 'var(--vk-border)',
            color: 'var(--vk-text-secondary)',
          }}
          title="开启桌面/浏览器置顶悬浮窗"
        >
          <PictureInPicture2 className="w-4 h-4" />
          悬浮窗
        </button>
        {onCaptureScreen && (
          <button
            type="button"
            onClick={onCaptureScreen}
            className="vk-pressable inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold text-white shadow-sm"
            style={{ background: 'var(--vk-indigo)' }}
            title={`Windows Beta：一键抓屏实时分析（快捷键 ${captureShortcutLabel || 'Alt+A'}）`}
          >
            <Camera className="w-4 h-4" />
            抓屏分析
          </button>
        )}
      </div>

      {/* 主录音物理按压按钮 */}
      <div className="flex items-center gap-2.5">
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
            className="vk-pressable px-3.5 py-2.5 rounded-full text-xs font-semibold border flex items-center gap-1.5"
            style={{
              borderColor: recordingStatus === 'paused' ? 'var(--vk-accent)' : 'var(--vk-orange)',
              background:
                recordingStatus === 'paused' ? 'var(--vk-accent-soft)' : 'var(--vk-orange-soft)',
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
          disabled={recordingStatus === 'idle' && (isAnyRetranscribing || importingAudio)}
          title={
            recordingStatus === 'idle' && importingAudio
              ? '正在导入音频文件，完成后可开始录音'
              : recordingStatus === 'idle' && isAnyRetranscribing
                ? '正在重新转写，完成后可开始录音'
                : undefined
          }
          onClick={onToggleRecord}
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
              <Square className="w-4 h-4 fill-current" /> 停止录音
            </>
          )}
        </button>
      </div>

      {/* 补救重转与快捷导出组 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={importDisabled}
          onClick={onImportAudio}
          className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
          style={{ borderColor: 'var(--vk-border)' }}
          title={importTitle}
        >
          <Upload className="w-3.5 h-3.5" />
          {importingAudio ? '导入中…' : '导入'}
        </button>
        <button
          type="button"
          disabled={retranscribeDisabled}
          onClick={onRetranscribe}
          className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
          style={{ borderColor: 'var(--vk-border)' }}
          title={retranscribeTitle}
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${
              isRetranscribingCurrent ? 'animate-spin' : ''
            }`}
          />
          {isRetranscribingCurrent ? '转写中…' : '重新转写'}
        </button>
        {Boolean(activeSession?.previousSegmentsBackup?.length) &&
          recordingStatus === 'idle' &&
          !isAnyRetranscribing && (
            <button
              type="button"
              onClick={onRestorePrevious}
              className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
              style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-orange)' }}
              title="撤销上次重新转写，恢复原有转写稿"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              撤销重转
            </button>
          )}
        <button
          type="button"
          disabled={!activeSession || recordingStatus !== 'idle'}
          onClick={onExportWav}
          className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
          style={{ borderColor: 'var(--vk-border)' }}
          title={
            !activeSession
              ? '暂无录音可导出'
              : recordingStatus !== 'idle'
                ? '停止录音后可导出'
                : '导出 WAV 音频'
          }
        >
          <FileAudio className="w-3.5 h-3.5" />
          WAV
        </button>
        <button
          type="button"
          disabled={!activeSession || recordingStatus !== 'idle'}
          onClick={onExportMd}
          className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
          style={{ borderColor: 'var(--vk-border)' }}
          title={
            !activeSession
              ? '暂无录音可导出'
              : recordingStatus !== 'idle'
                ? '停止录音后可导出'
                : '导出 Markdown'
          }
        >
          <FileText className="w-3.5 h-3.5" />
          MD
        </button>
        <button
          type="button"
          disabled={!activeSession || recordingStatus !== 'idle'}
          title={
            !activeSession
              ? '暂无录音会话'
              : recordingStatus !== 'idle'
                ? '停止录音后可总结或导出'
                : activeSession.summaryMarkdown
                  ? '导出总结 PDF'
                  : '前往总结工坊'
          }
          onClick={onSummaryOrPdf}
          className="vk-pressable px-3 py-2 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1 disabled:opacity-40"
          style={{ background: 'var(--vk-accent)' }}
        >
          <Sparkles className="w-3.5 h-3.5" />
          {activeSession?.summaryMarkdown ? '导出 PDF' : '去总结'}
        </button>
      </div>
    </div>
  );
}
