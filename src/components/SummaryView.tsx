import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Sparkles, Plus, Trash2, FileDown, AudioLines, FileText, Copy, Check, Eye, Pencil } from 'lucide-react';
import { renderSafeMarkdown } from '../services/security/sanitize';
import { getAiProviderMeta } from '../config/ai-providers';
import { summarizeSessionWithAi } from '../services/ai/ai-client';
import { exportSummaryToPdf } from '../services/export/pdf-export';
import { getPlatformBridge } from '../services/platform';
import { evaluateCapabilities, useAppStore } from '../store/app-store';
import { APPLE_SPRING_CRISP, MultimodalBadge } from './SpringPrimitives';

export function SummaryView() {
  const store = useAppStore();
  const bridge = getPlatformBridge();
  const [generating, setGenerating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [preferMultimodal, setPreferMultimodal] = useState(true);

  const [showNewTpl, setShowNewTpl] = useState(false);
  const [showTplPreview, setShowTplPreview] = useState(false);
  const [editingTplId, setEditingTplId] = useState<string | null>(null);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [newTplName, setNewTplName] = useState('');
  const [newTplDesc, setNewTplDesc] = useState('');
  const [newTplPrompt, setNewTplPrompt] = useState(
    '请以 {{targetLanguage}} 生成结构化总结，保留关键决定与待办：\n\n{{content}}',
  );

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId) ?? store.sessions[0];
  const activeTemplate =
    store.templates.find((t) => t.id === store.selectedTemplateId) ?? store.templates[0];
  const aiMeta = getAiProviderMeta(store.activeAiId);
  const caps = evaluateCapabilities({
    sttEnabled: store.sttEnabled,
    activeSttId: store.activeSttId,
    sttConfig: store.sttConfigs[store.activeSttId],
    aiEnabled: store.aiEnabled,
    activeAiId: store.activeAiId,
    aiConfig: store.aiConfigs[store.activeAiId],
    isDesktop: bridge.isDesktop,
  });

  const willUseAudioMultimodal = caps.aiMultimodal && preferMultimodal;

  // 桌面端挂载时从磁盘同步 MCP / Agent 写回的 summaryMarkdown
  useEffect(() => {
    if (!bridge.isDesktop || !activeSession?.id) return;
    void bridge.readSessionSummary(activeSession.id).then((synced) => {
      if (synced?.summaryMarkdown && synced.summaryMarkdown !== activeSession.summaryMarkdown) {
        store.updateSessionSummary(
          activeSession.id,
          synced.summaryMarkdown,
          synced.summaryTemplateId || 'general-meeting',
          'mcp-agent',
        );
      }
    });
  }, [bridge, activeSession?.id]);

  const handleGenerate = async () => {
    if (!activeSession) return;
    setGenerating(true);
    setErrorMsg(null);
    try {
      const wavBytes = willUseAudioMultimodal
        ? (await bridge.readSessionWav16k(activeSession.id)) ?? undefined
        : undefined;
      const result = await summarizeSessionWithAi({
        opts: {
          providerId: store.activeAiId,
          config: store.aiConfigs[store.activeAiId],
          bridge,
        },
        template: activeTemplate,
        sourceLang: activeSession.sourceLanguage,
        targetLang: store.settings.targetLanguage,
        segments: activeSession.segments,
        wavBytes,
        preferMultimodalAudio: willUseAudioMultimodal,
      });
      store.updateSessionSummary(
        activeSession.id,
        result.markdown,
        activeTemplate.id,
        result.mode,
      );
      const updated = useAppStore.getState().sessions.find((s) => s.id === activeSession.id);
      if (updated) {
        await bridge.saveSessionData(activeSession.id, JSON.stringify(updated, null, 2));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '生成总结失败');
    } finally {
      setGenerating(false);
    }
  };

  const handleCreateTemplate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTplName.trim()) return;
    if (editingTplId) {
      store.updateCustomTemplate(editingTplId, {
        name: newTplName.trim(),
        description: newTplDesc.trim() || '自定义总结模板',
        userPromptTemplate: newTplPrompt,
      });
    } else {
      store.addCustomTemplate({
        name: newTplName.trim(),
        description: newTplDesc.trim() || '自定义总结模板',
        systemPrompt: '你是专业语音记录整理助手，请输出结构化、人类阅读友好的 Markdown 总结。',
        userPromptTemplate: newTplPrompt,
      });
    }
    setEditingTplId(null);
    setNewTplName('');
    setNewTplDesc('');
    setShowNewTpl(false);
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 h-full min-h-0">
      {/* 左侧模板库 */}
      <div className="lg:col-span-4 vk-card p-4 flex flex-col min-h-0">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <h2 className="vk-section-title text-base">模板库</h2>
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-medium"
              style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
            >
              {store.templates.length} 套
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowTplPreview((v) => !v)}
              className="vk-pressable inline-flex items-center gap-1 px-2 py-1.5 rounded-xl text-xs font-medium border"
              style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
              title="预览当前模板结构"
            >
              <Eye className="w-3.5 h-3.5" />
              结构
            </button>
            <button
              type="button"
              onClick={() => setShowNewTpl((v) => !v)}
              className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium"
              style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
            >
              <Plus className="w-3.5 h-3.5" />
              新建
            </button>
          </div>
        </div>

        {showTplPreview && (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={APPLE_SPRING_CRISP}
            className="mb-3 p-3 rounded-xl border text-[11px] space-y-1.5"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold">当前模板规范：{activeTemplate.name}</span>
              <button
                type="button"
                onClick={() => {
                  setNewTplName(`${activeTemplate.name}（自定义）`);
                  setNewTplDesc(activeTemplate.description);
                  setNewTplPrompt(activeTemplate.userPromptTemplate);
                  setShowNewTpl(true);
                  setShowTplPreview(false);
                }}
                className="inline-flex items-center gap-1 text-[11px] font-medium"
                style={{ color: 'var(--vk-accent)' }}
              >
                <Copy className="w-3 h-3" />
                复制并修改
              </button>
            </div>
            <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap font-sans leading-relaxed opacity-85">
              {activeTemplate.userPromptTemplate}
            </pre>
          </motion.div>
        )}

        {showNewTpl && (
          <motion.form
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={APPLE_SPRING_CRISP}
            onSubmit={handleCreateTemplate}
            className="mb-3 p-3 rounded-xl border space-y-2"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
          >
            <input
              required
              value={newTplName}
              onChange={(e) => setNewTplName(e.target.value)}
              placeholder="模板名称（如：产品周会）"
              className="w-full px-2.5 py-1.5 rounded-lg text-xs border bg-transparent"
              style={{ borderColor: 'var(--vk-border)' }}
            />
            <input
              value={newTplDesc}
              onChange={(e) => setNewTplDesc(e.target.value)}
              placeholder="简短用途说明"
              className="w-full px-2.5 py-1.5 rounded-lg text-xs border bg-transparent"
              style={{ borderColor: 'var(--vk-border)' }}
            />
            <textarea
              rows={3}
              value={newTplPrompt}
              onChange={(e) => setNewTplPrompt(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded-lg text-xs border bg-transparent font-mono"
              style={{ borderColor: 'var(--vk-border)' }}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewTpl(false)}
                className="text-xs px-2.5 py-1 rounded-lg opacity-70"
              >
                取消
              </button>
              <button
                type="submit"
                className="vk-pressable text-xs px-3 py-1 rounded-lg text-white font-medium"
                style={{ background: 'var(--vk-accent)' }}
              >
                保存模板
              </button>
            </div>
          </motion.form>
        )}

        <div className="flex-1 overflow-y-auto space-y-2 pr-1">
          {store.templates.map((tpl) => {
            const selected = tpl.id === activeTemplate.id;
            return (
              <div
                key={tpl.id}
                onClick={() => store.setSelectedTemplateId(tpl.id)}
                className="vk-pressable p-3 rounded-xl border cursor-pointer transition-colors"
                style={{
                  borderColor: selected ? 'var(--vk-accent)' : 'var(--vk-border)',
                  background: selected ? 'var(--vk-accent-soft)' : 'transparent',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-sm font-semibold truncate">{tpl.name}</span>
                    <span
                      className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                      style={{
                        background: tpl.isBuiltin ? 'var(--vk-surface-subtle)' : 'var(--vk-indigo-soft)',
                        color: tpl.isBuiltin ? 'var(--vk-text-tertiary)' : 'var(--vk-indigo)',
                      }}
                    >
                      {tpl.isBuiltin ? '内置' : '自定义'}
                    </span>
                  </div>
                  {!tpl.isBuiltin && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingTplId(tpl.id);
                          setNewTplName(tpl.name);
                          setNewTplDesc(tpl.description);
                          setNewTplPrompt(tpl.userPromptTemplate);
                          setShowNewTpl(true);
                        }}
                        className="p-1 rounded-lg hover:bg-blue-500/10"
                        style={{ color: 'var(--vk-accent)' }}
                        aria-label="编辑自定义模板"
                        title="编辑自定义模板"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (window.confirm(`确定要删除自定义模板“${tpl.name}”吗？`)) {
                            store.deleteCustomTemplate(tpl.id);
                          }
                        }}
                        className="p-1 rounded-lg hover:bg-red-500/10"
                        style={{ color: 'var(--vk-red)' }}
                        aria-label="删除自定义模板"
                        title="删除自定义模板"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
                <p className="text-xs mt-1" style={{ color: 'var(--vk-text-secondary)' }}>
                  {tpl.description}
                </p>
              </div>
            );
          })}
        </div>
      </div>

      {/* 右侧总结预览与操作 */}
      <div className="lg:col-span-8 vk-card p-5 flex flex-col min-h-0">
        <div
          className="flex flex-wrap items-center justify-between gap-3 pb-4 mb-4 border-b"
          style={{ borderColor: 'var(--vk-border)' }}
        >
          <div>
            <div className="flex items-center gap-2">
              <h2 className="vk-section-title text-base">
                {activeSession ? activeSession.title : '尚未选择录音'}
              </h2>
              {caps.aiMultimodal && <MultimodalBadge />}
            </div>
            <p className="text-xs mt-1 flex items-center gap-1.5" style={{ color: 'var(--vk-text-secondary)' }}>
              {willUseAudioMultimodal ? (
                <>
                  <AudioLines className="w-3.5 h-3.5" style={{ color: 'var(--vk-indigo)' }} />
                  当前将向 {aiMeta.name} 直传 16kHz 单声道 WAV 音频（建议 ≤9 分钟）进行多模态总结
                </>
              ) : (
                <>
                  <FileText className="w-3.5 h-3.5" style={{ color: 'var(--vk-accent)' }} />
                  当前将基于 STT 转写文本调用 {aiMeta.name} 总结
                </>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {caps.aiMultimodal && (
              <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer mr-2">
                <input
                  type="checkbox"
                  checked={preferMultimodal}
                  onChange={(e) => setPreferMultimodal(e.target.checked)}
                />
                音频直传 (≤9min)
              </label>
            )}

            <button
              type="button"
              disabled={!activeSession?.summaryMarkdown}
              onClick={() => {
                if (!activeSession?.summaryMarkdown) return;
                void navigator.clipboard.writeText(activeSession.summaryMarkdown).then(() => {
                  setCopiedSummary(true);
                  setTimeout(() => setCopiedSummary(false), 1800);
                });
              }}
              className="vk-pressable px-3 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1.5 disabled:opacity-40"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              {copiedSummary ? <Check className="w-3.5 h-3.5" style={{ color: 'var(--vk-green)' }} /> : <Copy className="w-3.5 h-3.5" />}
              {copiedSummary ? '已复制' : '复制'}
            </button>

            <button
              type="button"
              disabled={!activeSession || generating || !caps.aiReady}
              onClick={() => void handleGenerate()}
              className="vk-pressable px-4 py-2 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1.5 disabled:opacity-45"
              style={{ background: 'var(--vk-accent)' }}
            >
              <Sparkles className="w-4 h-4" />
              {generating ? '正在生成总结…' : '生成 AI 总结'}
            </button>

            <button
              type="button"
              disabled={!activeSession?.summaryMarkdown}
              onClick={() => activeSession && exportSummaryToPdf(activeSession)}
              className="vk-pressable px-3.5 py-2 rounded-xl text-xs font-semibold border inline-flex items-center gap-1.5 disabled:opacity-40"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <FileDown className="w-4 h-4" />
              导出 PDF
            </button>
          </div>
        </div>

        {errorMsg && (
          <div
            className="mb-3 px-3.5 py-2.5 rounded-xl text-xs"
            style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
          >
            {errorMsg}
          </div>
        )}

        <div className="flex-1 overflow-y-auto pr-2">
          {!activeSession ? (
            <div className="h-full flex items-center justify-center text-sm" style={{ color: 'var(--vk-text-tertiary)' }}>
              请先在「录音室」录制一段音频，或在「历史记录」中选择会话。
            </div>
          ) : !activeSession.summaryMarkdown ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto">
              <p className="text-sm font-medium mb-1">尚未生成 AI 总结</p>
              <p className="text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
                {caps.claudeMcpEnabled
                  ? '当前选择的是 Claude Code / MCP 联动模式，请在「Agent 联动」页使用 /voice-summary 写回总结。'
                  : caps.aiReady
                    ? '选择左侧通用或自定义模板，点击右上角「生成 AI 总结」即可。'
                    : '尚未配置 AI 服务，请前往「配置」页面填写 API Key 或选择免费额度模型。'}
              </p>
            </div>
          ) : (
            <article
              className="vk-prose max-w-none"
              dangerouslySetInnerHTML={{
                __html: renderSafeMarkdown(activeSession.summaryMarkdown),
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
