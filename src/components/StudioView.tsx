import { useState } from 'react';
import { motion } from 'motion/react';
import {
  Mic,
  Volume2,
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
} from 'lucide-react';
import { SUPPORTED_LANGUAGES } from '../config/languages';
import { getSttProviderMeta } from '../config/stt-providers';
import { getAiProviderMeta } from '../config/ai-providers';
import { evaluateCapabilities, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import { getPlatformBridge } from '../services/platform';
import {
  buildDocxTranscript,
  buildMarkdownTranscript,
  formatTimestamp,
} from '../services/export/text-export';
import { exportSummaryToPdf } from '../services/export/pdf-export';
import {
  pauseRecordingSession,
  resumeRecordingSession,
  startRecordingSession,
  stopRecordingSession,
} from '../services/recording-controller';
import { WaveformVisualizer } from './WaveformVisualizer';
import { APPLE_SPRING_CRISP, FreeBadge, MultimodalBadge } from './SpringPrimitives';

interface StudioViewProps {
  onOpenPip?: () => Promise<boolean>;
}

export function StudioView({ onOpenPip }: StudioViewProps) {
  const store = useAppStore();
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const recordingDurationMs = useRuntimeStore((s) => s.recordingDurationMs);
  const micLevel = useRuntimeStore((s) => s.micLevel);
  const sysLevel = useRuntimeStore((s) => s.sysLevel);
  const pipelineMessage = useRuntimeStore((s) => s.pipelineMessage);
  const pipelineError = useRuntimeStore((s) => s.pipelineError);
  const setPipelineStatus = useRuntimeStore((s) => s.setPipelineStatus);

  const bridge = getPlatformBridge();
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [editingSpeakerId, setEditingSpeakerId] = useState<string | null>(null);
  const [speakerDraft, setSpeakerDraft] = useState('');

  const caps = evaluateCapabilities({
    sttEnabled: store.sttEnabled,
    activeSttId: store.activeSttId,
    sttConfig: store.sttConfigs[store.activeSttId],
    aiEnabled: store.aiEnabled,
    activeAiId: store.activeAiId,
    aiConfig: store.aiConfigs[store.activeAiId],
    isDesktop: bridge.isDesktop,
  });

  const sttMeta = getSttProviderMeta(store.activeSttId);
  const aiMeta = getAiProviderMeta(store.activeAiId);
  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId) ?? store.sessions[0];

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
    const ok = await bridge.exportSessionWav(activeSession.id, `${activeSession.title}.wav`, activeSession.wavPath);
    setStatusNotice(ok ? '已导出无损 WAV 音频文件' : '未找到可导出的 WAV 音频数据');
  };

  const handleExportText = async (format: 'md' | 'docx') => {
    if (!activeSession) return;
    if (format === 'md') {
      const md = buildMarkdownTranscript(activeSession);
      await bridge.exportTextFile(`${activeSession.title}.md`, md, [
        { name: 'Markdown 文档', extensions: ['md'] },
      ]);
      setStatusNotice('已导出 Markdown (.md) 转写文件');
    } else {
      const bytes = await buildDocxTranscript(activeSession);
      await bridge.exportBinaryFile(`${activeSession.title}.docx`, bytes, [
        { name: 'Word 文档', extensions: ['docx'] },
      ]);
      setStatusNotice('已导出 Word (.docx) 转写文件');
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
    store.updateSettings({ showFloatingPill: true });
    setStatusNotice('当前浏览器不支持独立画中画置顶，已启用页内可拖拽悬浮胶囊。');
  };

  return (
    <div className="flex flex-col h-full gap-4">
      {/* 顶部：三子系统状态胶囊 + 5 语言快速选择 */}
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
            onClick={() => store.setActiveTab('settings')}
            className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium"
            style={{
              background: caps.sttReady ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
              color: caps.sttReady ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
            }}
          >
            STT: {sttMeta.name}
            {sttMeta.isFree && <FreeBadge />}
            {!caps.sttReady && <span className="opacity-75">(未启用/缺密钥)</span>}
          </button>
          <button
            type="button"
            onClick={() => store.setActiveTab('settings')}
            className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium"
            style={{
              background: caps.aiReady ? 'var(--vk-indigo-soft)' : 'var(--vk-surface-subtle)',
              color: caps.aiReady ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)',
            }}
          >
            AI: {aiMeta.name}
            {caps.aiMultimodal && <MultimodalBadge />}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={store.settings.sourceLanguage}
            onChange={(e) => store.updateSettings({ sourceLanguage: e.target.value as typeof store.settings.sourceLanguage })}
            className="px-2.5 py-1.5 rounded-xl text-xs font-medium border bg-transparent"
            style={{ borderColor: 'var(--vk-border)' }}
            title="识别源语言"
          >
            {SUPPORTED_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code} className="text-black">
                源：{l.name}
              </option>
            ))}
          </select>
          <span className="text-xs opacity-50">→</span>
          <select
            value={store.settings.targetLanguage}
            onChange={(e) => store.updateSettings({ targetLanguage: e.target.value as typeof store.settings.targetLanguage })}
            className="px-2.5 py-1.5 rounded-xl text-xs font-medium border bg-transparent"
            style={{ borderColor: 'var(--vk-border)' }}
            title="翻译 / 总结目标语言"
          >
            {SUPPORTED_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code} className="text-black">
                译：{l.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* 能力模式透明提示条 */}
      <div className="flex items-center justify-between px-1 text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
        <span>当前协作模式：{caps.modeLabel}</span>
        {bridge.isDesktop && <span>快捷键：{store.settings.globalShortcut}</span>}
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
      <div className="vk-card flex-1 min-h-0 flex flex-col overflow-hidden">
        <div
          className="px-5 py-4 border-b flex flex-wrap items-center justify-between gap-4"
          style={{ borderColor: 'var(--vk-border)' }}
        >
          <div className="flex items-center gap-4">
            <label className="inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={store.settings.captureMicAudio}
                onChange={(e) => store.updateSettings({ captureMicAudio: e.target.checked })}
                disabled={recordingStatus !== 'idle'}
              />
              <Mic className="w-3.5 h-3.5" style={{ color: 'var(--vk-accent)' }} />
              我方 (麦克风)
            </label>
            <label className="inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={store.settings.captureSystemAudio}
                onChange={(e) => store.updateSettings({ captureSystemAudio: e.target.checked })}
                disabled={recordingStatus !== 'idle'}
              />
              <Volume2 className="w-3.5 h-3.5" style={{ color: 'var(--vk-indigo)' }} />
              对方 (系统内录)
            </label>
          </div>

          <div className="flex items-center gap-3">
            <WaveformVisualizer
              micLevel={micLevel}
              sysLevel={sysLevel}
              active={recordingStatus === 'recording'}
            />
            <div className="text-right min-w-[72px]">
              <div className="font-mono text-lg font-bold tabular-nums">
                {formatTimestamp(
                  recordingStatus === 'idle'
                    ? (activeSession?.durationMs ?? 0)
                    : recordingDurationMs,
                )}
              </div>
              <div className="vk-caption" style={{ color: 'var(--vk-text-tertiary)' }}>
                {recordingStatus === 'recording'
                  ? '正在双轨采集'
                  : recordingStatus === 'paused'
                    ? '已暂停'
                    : '等待开始'}
              </div>
            </div>
          </div>
        </div>

        {/* 字幕流区域 */}
        <div className="flex-1 overflow-y-auto p-5 space-y-3 vk-scroll-fade">
          {!activeSession || activeSession.segments.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto py-12">
              <div
                className="w-12 h-12 rounded-2xl flex items-center justify-center mb-3"
                style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
              >
                <Mic className="w-6 h-6" />
              </div>
              <h3 className="vk-section-title text-base mb-1">点击下方红色按钮，随时开始录制</h3>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--vk-text-secondary)' }}>
                即使未配置 STT 与 AI，也能完整保存双轨无损 WAV 录音；若开启了支持音频多模态的 AI，无需 STT 也可直接实时翻译与总结。
              </p>
            </div>
          ) : (
            activeSession.segments.map((seg) => (
              <motion.div
                key={seg.id}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={APPLE_SPRING_CRISP}
                className="rounded-2xl p-3.5 border"
                style={{
                  background: 'var(--vk-surface-subtle)',
                  borderColor: 'var(--vk-border)',
                }}
              >
                <div className="flex items-center justify-between gap-2 mb-1">
                  <div className="flex items-center gap-2">
                    {editingSpeakerId === seg.speakerId ? (
                      <form
                        className="flex items-center gap-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (speakerDraft.trim()) {
                            store.renameSpeaker(activeSession.id, seg.speakerId, speakerDraft.trim());
                          }
                          setEditingSpeakerId(null);
                        }}
                      >
                        <input
                          autoFocus
                          value={speakerDraft}
                          onChange={(e) => setSpeakerDraft(e.target.value)}
                          className="px-2 py-0.5 text-xs rounded-lg border bg-white/80 dark:bg-black/40"
                        />
                        <button type="submit" className="text-xs text-blue-500 font-medium">
                          保存
                        </button>
                      </form>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingSpeakerId(seg.speakerId);
                          setSpeakerDraft(seg.speakerLabel);
                        }}
                        className="inline-flex items-center gap-1 text-xs font-semibold hover:underline"
                        style={{
                          color: seg.speakerRole === 'me' ? 'var(--vk-accent)' : 'var(--vk-indigo)',
                        }}
                        title="点击重命名发言人"
                      >
                        {seg.speakerLabel}
                        <Edit3 className="w-3 h-3 opacity-60" />
                      </button>
                    )}
                    <span className="font-mono text-[11px]" style={{ color: 'var(--vk-text-tertiary)' }}>
                      {formatTimestamp(seg.startMs)}
                    </span>
                  </div>
                </div>
                <p className="text-sm leading-relaxed">{seg.text}</p>
                {seg.translation && (
                  <p className="mt-1.5 text-xs leading-relaxed pl-2.5 border-l-2" style={{ borderColor: 'var(--vk-indigo)', color: 'var(--vk-text-secondary)' }}>
                    {seg.translation}
                  </p>
                )}
              </motion.div>
            ))
          )}
        </div>
      </div>

      {/* 底部悬浮控制岛 */}
      <div className="vk-glass-chrome rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => store.updateSettings({ liveSttEnabled: !store.settings.liveSttEnabled })}
            className="vk-pressable inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border"
            style={{
              background: store.settings.liveSttEnabled ? 'var(--vk-accent-soft)' : 'transparent',
              color: store.settings.liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
              borderColor: store.settings.liveSttEnabled ? 'var(--vk-accent)' : 'var(--vk-border)',
            }}
          >
            <Captions className="w-4 h-4" />
            实时字幕
          </button>
          <button
            type="button"
            onClick={() => store.updateSettings({ liveTranslateEnabled: !store.settings.liveTranslateEnabled })}
            className="vk-pressable inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border"
            style={{
              background: store.settings.liveTranslateEnabled ? 'var(--vk-indigo-soft)' : 'transparent',
              color: store.settings.liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)',
              borderColor: store.settings.liveTranslateEnabled ? 'var(--vk-indigo)' : 'var(--vk-border)',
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
          <button
            type="button"
            disabled={recordingStatus === 'idle'}
            onClick={() =>
              void (recordingStatus === 'recording'
                ? pauseRecordingSession()
                : resumeRecordingSession())
            }
            className="vk-pressable px-3.5 py-2.5 rounded-full text-xs font-semibold border flex items-center gap-1.5 disabled:opacity-40"
            style={{
              borderColor:
                recordingStatus === 'paused'
                  ? 'var(--vk-accent)'
                  : recordingStatus === 'recording'
                    ? 'var(--vk-orange)'
                    : 'var(--vk-border)',
              background:
                recordingStatus === 'paused'
                  ? 'var(--vk-accent-soft)'
                  : recordingStatus === 'recording'
                    ? 'var(--vk-orange-soft)'
                    : 'transparent',
              color:
                recordingStatus === 'paused'
                  ? 'var(--vk-accent)'
                  : recordingStatus === 'recording'
                    ? 'var(--vk-orange)'
                    : 'var(--vk-text-secondary)',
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
          <button
            type="button"
            onClick={() => void handleToggleRecord()}
            className="vk-pressable px-6 py-2.5 rounded-full text-sm font-semibold text-white flex items-center gap-2 shadow-md"
            style={{
              background: recordingStatus === 'idle' ? 'var(--vk-red)' : '#1d1d1f',
            }}
          >
            {recordingStatus === 'idle' ? (
              <>
                <Mic className="w-4 h-4" /> 开始录音
              </>
            ) : (
              <>
                <Square className="w-4 h-4 fill-current" /> 结束录音
              </>
            )}
          </button>
        </div>

        {/* 快捷导出按钮组（锁定格式：WAV / MD / DOCX / PDF） */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!activeSession || recordingStatus !== 'idle'}
            onClick={() => void handleExportWav()}
            className="vk-pressable px-2.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1 disabled:opacity-40"
            style={{ borderColor: 'var(--vk-border)' }}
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
                store.setActiveTab('summary');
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
