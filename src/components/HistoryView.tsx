import { useState } from 'react';
import {
  FileAudio,
  FileText,
  FileDown,
  Trash2,
  Play,
  Download,
  Sparkles,
  Search,
  Edit3,
  RefreshCw,
} from 'lucide-react';
import { getLanguageOption } from '../config/languages';
import { exportSummaryToPdf } from '../services/export/pdf-export';
import {
  buildDocxTranscript,
  buildMarkdownTranscript,
  formatTimestamp,
  sanitizeFilename,
} from '../services/export/text-export';
import { getPlatformBridge } from '../services/platform';
import { retranscribeSession } from '../services/recording-controller';
import { evaluateCapabilities, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import type { RecordingSession } from '../types/domain';

export function HistoryView() {
  const sessions = useAppStore((s) => s.sessions);
  const sttEnabled = useAppStore((s) => s.sttEnabled);
  const activeSttId = useAppStore((s) => s.activeSttId);
  const sttConfigs = useAppStore((s) => s.sttConfigs);
  const aiEnabled = useAppStore((s) => s.aiEnabled);
  const activeAiId = useAppStore((s) => s.activeAiId);
  const aiConfigs = useAppStore((s) => s.aiConfigs);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const renameSession = useAppStore((s) => s.renameSession);
  const deleteSession = useAppStore((s) => s.deleteSession);

  const recordingSessionId = useRuntimeStore((s) => s.recordingSessionId);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const retranscribingSessionId = useRuntimeStore((s) => s.retranscribingSessionId);

  const bridge = getPlatformBridge();
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [retranscribingId, setRetranscribingId] = useState<string | null>(null);

  const caps = evaluateCapabilities({
    sttEnabled,
    activeSttId,
    sttConfig: sttConfigs[activeSttId],
    aiEnabled,
    activeAiId,
    aiConfig: aiConfigs[activeAiId],
    isDesktop: bridge.isDesktop,
  });

  const filteredSessions = sessions.filter((s) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    if (s.title.toLowerCase().includes(q)) return true;
    return s.segments.some(
      (seg) =>
        seg.text.toLowerCase().includes(q) ||
        (seg.translation ?? '').toLowerCase().includes(q),
    );
  });

  const handlePlay = async (session: RecordingSession) => {
    try {
      const url = await bridge.getPlaybackAudioUrl(session.id, session.wavPath);
      if (!url) {
        setNotice('未找到可播放的本地音频文件');
        return;
      }
      if (audioUrl && audioUrl.startsWith('blob:')) {
        URL.revokeObjectURL(audioUrl);
      }
      setAudioUrl(url);
      setPlayingId(session.id);
    } catch (err) {
      setNotice(`音频回放加载失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportWav = async (session: RecordingSession) => {
    try {
      const ok = await bridge.exportSessionWav(session.id, `${sanitizeFilename(session.title)}.wav`, session.wavPath);
      setNotice(ok ? `已导出 ${session.title}.wav` : '已取消导出 WAV');
    } catch (err) {
      setNotice(`导出 WAV 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportMd = async (session: RecordingSession) => {
    try {
      const md = buildMarkdownTranscript(session);
      const ok = await bridge.exportTextFile(`${sanitizeFilename(session.title)}.md`, md, [
        { name: 'Markdown 文档', extensions: ['md'] },
      ]);
      setNotice(ok ? `已导出 ${session.title}.md` : '已取消导出 Markdown');
    } catch (err) {
      setNotice(`导出 MD 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportDocx = async (session: RecordingSession) => {
    try {
      const bytes = await buildDocxTranscript(session);
      const ok = await bridge.exportBinaryFile(`${sanitizeFilename(session.title)}.docx`, bytes, [
        { name: 'Word 文档', extensions: ['docx'] },
      ]);
      setNotice(ok ? `已导出 ${session.title}.docx` : '已取消导出 Word');
    } catch (err) {
      setNotice(`导出 DOCX 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRetranscribe = async (session: RecordingSession) => {
    if (retranscribingSessionId) return;
    if (
      session.segments.length > 0 &&
      !window.confirm(
        `确定要重新转写「${session.title}」吗？当前逐字稿（含手工修改与译文）将被覆盖（系统会自动保留一份上一版本供撤销）。`,
      )
    ) {
      return;
    }
    setRetranscribingId(session.id);
    try {
      const count = await retranscribeSession(session.id);
      setNotice(`“${session.title}” 双轨重新转写完成，共生成 ${count} 条字幕`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '重新转写失败');
    } finally {
      setRetranscribingId(null);
    }
  };

  const handleDeleteSession = async (session: RecordingSession) => {
    if (session.id === recordingSessionId && recordingStatus !== 'idle') {
      setNotice('当前录音正在进行中，无法删除；请先结束录音');
      return;
    }
    const ok = window.confirm(
      `确定永久删除「${session.title}」（时长 ${formatTimestamp(session.durationMs)}）及其本地音频、逐字稿和总结吗？此操作不可撤销。`,
    );
    if (!ok) return;

    try {
      await bridge.deleteSessionData(session.id);
      if (playingId === session.id) {
        if (audioUrl && audioUrl.startsWith('blob:')) {
          URL.revokeObjectURL(audioUrl);
        }
        setAudioUrl(null);
        setPlayingId(null);
      }
      deleteSession(session.id);
      setNotice(`已删除录音「${session.title}」`);
    } catch (err) {
      setNotice(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className="flex flex-col h-full gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="vk-section-title text-lg">历史录音与导出</h2>
          <p className="text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
            音频锁定导出为无损 WAV；转写文本支持 Markdown (.md) 与 Word (.docx)；总结报告支持导出 PDF。
          </p>
        </div>

        <label
          className="flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs w-full sm:w-64"
          style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
        >
          <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-text-tertiary)' }} />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索标题或字幕关键词…"
            className="w-full bg-transparent outline-none"
          />
        </label>
      </div>

      {notice && (
        <div
          className="px-4 py-2 rounded-xl text-xs font-medium flex items-center justify-between"
          style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
        >
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="underline ml-3">
            关闭
          </button>
        </div>
      )}

      {audioUrl && (
        <div className="vk-glass-chrome rounded-2xl px-4 py-2.5 flex items-center gap-3">
          <span className="text-xs font-medium shrink-0">
            正在回放：{sessions.find((s) => s.id === playingId)?.title}
          </span>
          <audio controls autoPlay src={audioUrl} className="w-full h-8" />
        </div>
      )}

      <div className="flex-1 overflow-y-auto space-y-3 pr-1">
        {filteredSessions.length === 0 ? (
          <div className="vk-card p-12 text-center text-sm" style={{ color: 'var(--vk-text-tertiary)' }}>
            {sessions.length === 0
              ? '暂无录音记录。开始一段录音后，所有双轨音频、逐字稿与总结都会保存在此处。'
              : '没有匹配搜索条件的录音记录。'}
          </div>
        ) : (
          filteredSessions.map((session) => {
            const isRecordingThis = session.id === recordingSessionId && recordingStatus !== 'idle';
            const sizeMb = session.wavSizeBytes
              ? `${(session.wavSizeBytes / (1024 * 1024)).toFixed(1)} MB`
              : null;
            return (
              <div
                key={session.id}
                className="vk-card p-4 flex flex-wrap items-center justify-between gap-4"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    {editingId === session.id ? (
                      <form
                        className="flex items-center gap-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          renameSession(session.id, titleDraft);
                          const updated = useAppStore.getState().sessions.find((s) => s.id === session.id);
                          if (updated) {
                            void bridge.saveSessionData(session.id, JSON.stringify(updated, null, 2));
                          }
                          setEditingId(null);
                        }}
                      >
                        <input
                          autoFocus
                          value={titleDraft}
                          onChange={(e) => setTitleDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setEditingId(null);
                          }}
                          className="px-2 py-0.5 text-sm rounded-lg border bg-transparent"
                          style={{ borderColor: 'var(--vk-border)' }}
                        />
                        <button type="submit" className="text-xs font-medium" style={{ color: 'var(--vk-accent)' }}>
                          保存
                        </button>
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveSessionId(session.id);
                            setActiveTab('studio');
                          }}
                          className="text-sm font-semibold hover:underline truncate"
                        >
                          {session.title}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(session.id);
                            setTitleDraft(session.title);
                          }}
                          className="p-1 rounded-md opacity-60 hover:opacity-100"
                          aria-label="重命名会话"
                          title="重命名会话"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                    <span className="font-mono text-xs px-2 py-0.5 rounded-full" style={{ background: 'var(--vk-surface-subtle)' }}>
                      {formatTimestamp(session.durationMs)}
                    </span>
                    {isRecordingThis && (
                      <span
                        className="px-2 py-0.5 rounded-full text-xs font-semibold"
                        style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
                      >
                        录制中
                      </span>
                    )}
                  </div>
                  <div className="text-xs mt-1 flex flex-wrap gap-3" style={{ color: 'var(--vk-text-secondary)' }}>
                    <span>{new Date(session.createdAt).toLocaleString()}</span>
                    <span>
                      {getLanguageOption(session.sourceLanguage).name} → {getLanguageOption(session.targetLanguage).name}
                    </span>
                    <span>{session.segments.length} 条转写</span>
                    {sizeMb && <span>{sizeMb}</span>}
                    <span>{session.summaryMarkdown ? '已生成总结' : '未总结'}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isRecordingThis}
                    onClick={() => void handlePlay(session)}
                    className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
                    style={{ borderColor: 'var(--vk-border)' }}
                  >
                    <Play className="w-3.5 h-3.5" /> 播放
                  </button>
                  <button
                    type="button"
                    disabled={
                      isRecordingThis ||
                      !caps.sttReady ||
                      Boolean(retranscribingSessionId) ||
                      retranscribingId === session.id
                    }
                    onClick={() => void handleRetranscribe(session)}
                    className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
                    style={{ borderColor: 'var(--vk-border)' }}
                    title="使用当前配置的 STT 重新全轨转写"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${retranscribingId === session.id ? 'animate-spin' : ''}`} /> 重转写
                  </button>
                  <button
                    type="button"
                    disabled={isRecordingThis}
                    onClick={() => void handleExportWav(session)}
                    className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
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
                        setActiveSessionId(session.id);
                        setActiveTab('summary');
                      }}
                      className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                      style={{ borderColor: 'var(--vk-accent)', color: 'var(--vk-accent)' }}
                    >
                      <Sparkles className="w-3.5 h-3.5" /> 去总结
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isRecordingThis}
                    onClick={() => void handleDeleteSession(session)}
                    className="vk-pressable p-1.5 rounded-xl hover:bg-red-500/10 disabled:opacity-30"
                    style={{ color: 'var(--vk-red)' }}
                    aria-label={`删除 ${session.title}`}
                    title={isRecordingThis ? '录制中禁止删除' : '删除记录（需确认）'}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
