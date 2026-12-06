import {
  Captions,
  Download,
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
  retranscribing: boolean;
  retranscribingSessionId: string | null;
  sttReady: boolean;
  activeSession?: RecordingSession;
  onToggleLiveStt: () => void;
  onToggleLiveTranslate: () => void;
  onOpenPiP: () => void;
  onToggleRecord: () => void;
  onRetranscribe: () => void;
  onRestorePrevious: () => void;
  onExportWav: () => void;
  onExportText: (format: 'md' | 'docx') => void;
  onSummaryOrPdf: () => void;
}

export function StudioControlDock({
  liveSttEnabled,
  liveTranslateEnabled,
  recordingStatus,
  retranscribing,
  retranscribingSessionId,
  sttReady,
  activeSession,
  onToggleLiveStt,
  onToggleLiveTranslate,
  onOpenPiP,
  onToggleRecord,
  onRetranscribe,
  onRestorePrevious,
  onExportWav,
  onExportText,
  onSummaryOrPdf,
}: StudioControlDockProps) {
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
          disabled={recordingStatus === 'idle' && Boolean(retranscribingSessionId)}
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
            !sttReady
          }
          onClick={onRetranscribe}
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
            onClick={onRestorePrevious}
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
          onClick={onExportWav}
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
          onClick={() => onExportText('md')}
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
          onClick={() => onExportText('docx')}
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
