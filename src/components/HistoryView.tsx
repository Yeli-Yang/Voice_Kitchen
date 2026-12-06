import { useEffect, useRef, useState } from 'react';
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
  LayoutTemplate,
} from 'lucide-react';
import { getLanguageOption } from '../config/languages';
import { exportSummaryToPdf } from '../services/export/pdf-export';
import {
  buildDocxTranscript,
  buildMarkdownTranscript,
} from '../services/export/text-export';
import { formatTimestamp, sanitizeFilename } from '../utils/time';
import { getPlatformBridge } from '../services/platform';
import { retranscribeSession } from '../services/recording-controller';
import { evaluateStoreCapabilities, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import type { RecordingSession } from '../types/domain';

export function HistoryView() {
  const sessions = useAppStore((s) => s.sessions);
  const templates = useAppStore((s) => s.templates);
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
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const renameSession = useAppStore((s) => s.renameSession);
  const deleteSession = useAppStore((s) => s.deleteSession);
  const clearSessions = useAppStore((s) => s.clearSessions);

  const recordingSessionId = useRuntimeStore((s) => s.recordingSessionId);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const retranscribingSessionId = useRuntimeStore((s) => s.retranscribingSessionId);
  const summarizingSessionId = useRuntimeStore((s) => s.summarizingSessionId);

  const bridge = getPlatformBridge();
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  audioUrlRef.current = audioUrl;
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [retranscribingId, setRetranscribingId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{
    session: RecordingSession;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const pendingDeleteRef = useRef(pendingDelete);
  pendingDeleteRef.current = pendingDelete;

  useEffect(() => {
    return () => {
      if (audioUrlRef.current && audioUrlRef.current.startsWith('blob:')) {
        URL.revokeObjectURL(audioUrlRef.current);
      }
      if (pendingDeleteRef.current) {
        clearTimeout(pendingDeleteRef.current.timer);
        const sid = pendingDeleteRef.current.session.id;
        void bridge.deleteSessionData(sid).catch(() => {});
        deleteSession(sid);
      }
    };
  }, [bridge, deleteSession]);

  const caps = evaluateStoreCapabilities(
    {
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
    },
    bridge.isDesktop,
  );

  const resolveSessionTemplateName = (session: RecordingSession): string | null => {
    if (!session.summaryMarkdown) return null;
    if (session.summaryTemplateName) return session.summaryTemplateName;
    if (session.summaryTemplateId) {
      return templates.find((t) => t.id === session.summaryTemplateId)?.name ?? '自定义模板';
    }
    return '已总结';
  };

  const protectedIds = new Set<string>();
  if (recordingSessionId && recordingStatus !== 'idle') {
    protectedIds.add(recordingSessionId);
  }
  if (retranscribingSessionId) {
    protectedIds.add(retranscribingSessionId);
  }
  if (summarizingSessionId) {
    protectedIds.add(summarizingSessionId);
  }
  const clearableSessions = sessions.filter((s) => !protectedIds.has(s.id));

  const filteredSessions = sessions.filter((s) => {
    if (pendingDelete?.session.id === s.id) return false;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    if (s.title.toLowerCase().includes(q)) return true;
    const tplName = resolveSessionTemplateName(s);
    if (tplName && tplName.toLowerCase().includes(q)) return true;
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

  const commitPendingDelete = async (item: { session: RecordingSession; timer: ReturnType<typeof setTimeout> }) => {
    clearTimeout(item.timer);
    setPendingDelete((cur) => (cur?.session.id === item.session.id ? null : cur));
    try {
      await bridge.deleteSessionData(item.session.id);
      if (playingId === item.session.id) {
        if (audioUrl && audioUrl.startsWith('blob:')) {
          URL.revokeObjectURL(audioUrl);
        }
        setAudioUrl(null);
        setPlayingId(null);
      }
      deleteSession(item.session.id);
    } catch (err) {
      setNotice(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteSession = async (session: RecordingSession) => {
    if (session.id === recordingSessionId && recordingStatus !== 'idle') {
      setNotice('当前录音正在进行中，无法删除；请先结束录音');
      return;
    }
    if (pendingDelete) {
      await commitPendingDelete(pendingDelete);
    }
    const timer = setTimeout(() => {
      if (pendingDeleteRef.current?.session.id === session.id) {
        void commitPendingDelete(pendingDeleteRef.current);
      }
    }, 5000);
    setPendingDelete({ session, timer });
  };

  const handleUndoDelete = () => {
    if (!pendingDelete) return;
    clearTimeout(pendingDelete.timer);
    const title = pendingDelete.session.title;
    setPendingDelete(null);
    setNotice(`已恢复录音「${title}」`);
  };

  const handleConfirmClearAll = async () => {
    if (clearingAll) return;
    setClearingAll(true);
    try {
      if (pendingDelete) {
        clearTimeout(pendingDelete.timer);
        setPendingDelete(null);
      }
      const targets = clearableSessions;
      await Promise.allSettled(targets.map((s) => bridge.deleteSessionData(s.id)));
      if (playingId && targets.some((s) => s.id === playingId)) {
        if (audioUrl && audioUrl.startsWith('blob:')) {
          URL.revokeObjectURL(audioUrl);
        }
        setAudioUrl(null);
        setPlayingId(null);
      }
      clearSessions(Array.from(protectedIds));
      setConfirmClearAll(false);
      setNotice(
        protectedIds.size > 0
          ? `已清空 ${targets.length} 条历史录音（保留正在处理中的会话）`
          : `已清空全部 ${targets.length} 条历史录音`,
      );
    } catch (err) {
      setNotice(`清空失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setClearingAll(false);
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

        <div className="flex items-center gap-2 w-full sm:w-auto">
          <label
            className="flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs flex-1 sm:w-64"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
          >
            <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-text-tertiary)' }} />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索标题、模板或字幕关键词…"
              className="w-full bg-transparent outline-none"
            />
          </label>
          <button
            type="button"
            disabled={clearableSessions.length === 0 || clearingAll}
            onClick={() => setConfirmClearAll((prev) => !prev)}
            className="vk-pressable px-3 py-1.5 rounded-xl border text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-40"
            style={{
              borderColor: 'var(--vk-red)',
              color: 'var(--vk-red)',
              background: 'var(--vk-surface-solid)',
            }}
            title={clearableSessions.length === 0 ? '暂无可清空的历史录音' : '清空全部可删除的历史录音'}
          >
            <Trash2 className="w-3.5 h-3.5" />
            清空历史
          </button>
        </div>
      </div>

      {confirmClearAll && clearableSessions.length > 0 && (
        <div
          className="px-4 py-2.5 rounded-xl text-xs font-medium flex flex-wrap items-center justify-between gap-2 border"
          style={{
            background: 'var(--vk-red-soft)',
            color: 'var(--vk-red)',
            borderColor: 'var(--vk-red)',
          }}
        >
          <span>
            确定清空全部 {clearableSessions.length} 条历史录音吗？本地音频与转写记录将永久删除
            {protectedIds.size > 0 ? '（正在录制 / 转写 / 总结中的会话会自动保留）' : ''}。
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={clearingAll}
              onClick={() => void handleConfirmClearAll()}
              className="vk-pressable px-3 py-1 rounded-lg font-semibold text-white disabled:opacity-50"
              style={{ background: 'var(--vk-red)' }}
            >
              {clearingAll ? '清空中…' : '确认清空'}
            </button>
            <button
              type="button"
              disabled={clearingAll}
              onClick={() => setConfirmClearAll(false)}
              className="px-2.5 py-1 rounded-lg border"
              style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)', color: 'var(--vk-text-primary)' }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {pendingDelete && (
        <div
          className="px-4 py-2.5 rounded-xl text-xs font-medium flex items-center justify-between border"
          style={{
            background: 'var(--vk-orange-soft)',
            color: 'var(--vk-orange)',
            borderColor: 'var(--vk-orange)',
          }}
        >
          <span>
            即将永久删除「{pendingDelete.session.title}」（5 秒后清除本地音频与记录）
          </span>
          <div className="flex items-center gap-3 shrink-0 ml-3">
            <button
              type="button"
              onClick={handleUndoDelete}
              className="px-2.5 py-1 rounded-lg font-semibold text-white"
              style={{ background: 'var(--vk-orange)' }}
            >
              撤销删除
            </button>
            <button
              type="button"
              onClick={() => void commitPendingDelete(pendingDelete)}
              className="underline"
            >
              立即删除
            </button>
          </div>
        </div>
      )}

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
          <div
            className="vk-card p-12 text-center text-sm flex flex-col items-center gap-3"
            style={{ color: 'var(--vk-text-tertiary)' }}
          >
            <span>
              {sessions.length === 0
                ? '暂无录音记录。开始一段录音后，所有双轨音频、逐字稿与总结都会保存在此处。'
                : '没有匹配搜索条件的录音记录。'}
            </span>
            {sessions.length === 0 && (
              <button
                type="button"
                onClick={() => setActiveTab('studio')}
                className="vk-pressable px-4 py-1.5 rounded-xl text-xs font-semibold text-white"
                style={{ background: 'var(--vk-accent)' }}
              >
                前往录音室开始录制
              </button>
            )}
          </div>
        ) : (
          filteredSessions.map((session) => {
            const isRecordingThis = session.id === recordingSessionId && recordingStatus !== 'idle';
            const sizeMb = session.wavSizeBytes
              ? `${(session.wavSizeBytes / (1024 * 1024)).toFixed(1)} MB`
              : null;
            const templateTag = resolveSessionTemplateName(session);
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
                          className="vk-pressable p-1 rounded-lg opacity-60 hover:opacity-100"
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
                    {templateTag && (
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                        style={{ background: 'var(--vk-indigo-soft)', color: 'var(--vk-indigo)' }}
                        title={`使用总结模板：${templateTag}`}
                      >
                        <LayoutTemplate className="w-3 h-3" />
                        {templateTag}
                      </span>
                    )}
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
                    {!session.summaryMarkdown && <span>未总结</span>}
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
