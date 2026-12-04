import { useState } from 'react';
import {
  FileAudio,
  FileText,
  FileDown,
  Trash2,
  Play,
  Download,
  Sparkles,
} from 'lucide-react';
import { getLanguageOption } from '../config/languages';
import { exportSummaryToPdf } from '../services/export/pdf-export';
import {
  buildDocxTranscript,
  buildMarkdownTranscript,
  formatTimestamp,
} from '../services/export/text-export';
import { getPlatformBridge } from '../services/platform';
import { useAppStore } from '../store/app-store';
import type { RecordingSession } from '../types/domain';

export function HistoryView() {
  const store = useAppStore();
  const bridge = getPlatformBridge();
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);

  const handlePlay = async (session: RecordingSession) => {
    const url = await bridge.getPlaybackAudioUrl(session.id, session.wavPath);
    if (!url) return;
    if (audioUrl && audioUrl.startsWith('blob:')) {
      URL.revokeObjectURL(audioUrl);
    }
    setAudioUrl(url);
    setPlayingId(session.id);
  };

  const handleExportWav = async (session: RecordingSession) => {
    await bridge.exportSessionWav(session.id, `${session.title}.wav`, session.wavPath);
  };

  const handleDeleteSession = async (sessionId: string) => {
    await bridge.deleteSessionData(sessionId);
    if (playingId === sessionId) {
      if (audioUrl && audioUrl.startsWith('blob:')) {
        URL.revokeObjectURL(audioUrl);
      }
      setAudioUrl(null);
      setPlayingId(null);
    }
    store.deleteSession(sessionId);
  };

  const handleExportMd = async (session: RecordingSession) => {
    const md = buildMarkdownTranscript(session);
    await bridge.exportTextFile(`${session.title}.md`, md, [
      { name: 'Markdown 文档', extensions: ['md'] },
    ]);
  };

  const handleExportDocx = async (session: RecordingSession) => {
    const bytes = await buildDocxTranscript(session);
    await bridge.exportBinaryFile(`${session.title}.docx`, bytes, [
      { name: 'Word 文档', extensions: ['docx'] },
    ]);
  };

  return (
    <div className="flex flex-col h-full gap-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="vk-section-title text-lg">历史录音与导出</h2>
          <p className="text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
            音频锁定导出为无损 WAV；转写文本支持 Markdown (.md) 与 Word (.docx)；总结报告支持导出 PDF。
          </p>
        </div>
      </div>

      {audioUrl && (
        <div className="vk-glass-chrome rounded-2xl px-4 py-2.5 flex items-center gap-3">
          <span className="text-xs font-medium shrink-0">
            正在回放：{store.sessions.find((s) => s.id === playingId)?.title}
          </span>
          <audio controls autoPlay src={audioUrl} className="w-full h-8" />
        </div>
      )}

      <div className="flex-1 overflow-y-auto space-y-3 pr-1">
        {store.sessions.length === 0 ? (
          <div className="vk-card p-12 text-center text-sm" style={{ color: 'var(--vk-text-tertiary)' }}>
            暂无录音记录。开始一段录音后，所有双轨音频、逐字稿与总结都会保存在此处。
          </div>
        ) : (
          store.sessions.map((session) => (
            <div
              key={session.id}
              className="vk-card p-4 flex flex-wrap items-center justify-between gap-4"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      store.setActiveSessionId(session.id);
                      store.setActiveTab('studio');
                    }}
                    className="text-sm font-semibold hover:underline truncate"
                  >
                    {session.title}
                  </button>
                  <span className="font-mono text-xs px-2 py-0.5 rounded-full" style={{ background: 'var(--vk-surface-subtle)' }}>
                    {formatTimestamp(session.durationMs)}
                  </span>
                </div>
                <div className="text-xs mt-1 flex flex-wrap gap-3" style={{ color: 'var(--vk-text-secondary)' }}>
                  <span>{new Date(session.createdAt).toLocaleString()}</span>
                  <span>
                    {getLanguageOption(session.sourceLanguage).name} → {getLanguageOption(session.targetLanguage).name}
                  </span>
                  <span>{session.segments.length} 条转写</span>
                  <span>{session.summaryMarkdown ? '已生成总结' : '未总结'}</span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handlePlay(session)}
                  className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <Play className="w-3.5 h-3.5" /> 播放
                </button>
                <button
                  type="button"
                  onClick={() => void handleExportWav(session)}
                  className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <FileAudio className="w-3.5 h-3.5" /> WAV
                </button>
                <button
                  type="button"
                  onClick={() => void handleExportMd(session)}
                  className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <FileText className="w-3.5 h-3.5" /> MD
                </button>
                <button
                  type="button"
                  onClick={() => void handleExportDocx(session)}
                  className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <Download className="w-3.5 h-3.5" /> DOCX
                </button>
                {session.summaryMarkdown ? (
                  <button
                    type="button"
                    onClick={() => exportSummaryToPdf(session)}
                    className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1"
                    style={{ background: 'var(--vk-accent)' }}
                  >
                    <FileDown className="w-3.5 h-3.5" /> PDF
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      store.setActiveSessionId(session.id);
                      store.setActiveTab('summary');
                    }}
                    className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                    style={{ borderColor: 'var(--vk-accent)', color: 'var(--vk-accent)' }}
                  >
                    <Sparkles className="w-3.5 h-3.5" /> 去总结
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleDeleteSession(session.id)}
                  className="vk-pressable p-1.5 rounded-xl text-red-500 hover:bg-red-500/10"
                  title="删除记录（含本地音轨与转写文件）"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
