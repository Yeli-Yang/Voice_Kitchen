import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Copy, Plus, RotateCcw, Save, Search, Trash2, LayoutTemplate } from 'lucide-react';
import { useAppStore } from '../store/app-store';
import type { SummaryTemplate } from '../types/domain';
import { APPLE_SPRING_CRISP, AppleConfirmDialog } from './SpringPrimitives';

const DEFAULT_SYSTEM_PROMPT = '你是专业语音记录整理助手，请输出结构化、人类阅读友好的 Markdown 总结。';
const DEFAULT_USER_PROMPT =
  '请基于以下录音内容（源语言：{{sourceLanguage}}，输出语言：{{targetLanguage}}）生成结构化总结，保留关键决定与待办：\n\n{{content}}';

interface TemplateDraft {
  name: string;
  description: string;
  systemPrompt: string;
  userPromptTemplate: string;
}

function toDraft(tpl: SummaryTemplate | undefined): TemplateDraft {
  if (!tpl) {
    return {
      name: '',
      description: '',
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      userPromptTemplate: DEFAULT_USER_PROMPT,
    };
  }
  return {
    name: tpl.name,
    description: tpl.description,
    systemPrompt: tpl.systemPrompt,
    userPromptTemplate: tpl.userPromptTemplate,
  };
}

export function TemplatesView() {
  const templates = useAppStore((s) => s.templates);
  const selectedTemplateId = useAppStore((s) => s.selectedTemplateId);
  const setSelectedTemplateId = useAppStore((s) => s.setSelectedTemplateId);
  const addTemplate = useAppStore((s) => s.addTemplate);
  const updateTemplate = useAppStore((s) => s.updateTemplate);
  const deleteTemplate = useAppStore((s) => s.deleteTemplate);
  const resetBuiltinTemplates = useAppStore((s) => s.resetBuiltinTemplates);

  const [searchQuery, setSearchQuery] = useState('');
  const [creatingNew, setCreatingNew] = useState(false);
  const [savedHint, setSavedHint] = useState<string | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    destructive?: boolean;
    onConfirm: () => void;
  } | null>(null);

  const activeTemplate = templates.find((t) => t.id === selectedTemplateId) ?? templates[0];
  const [draft, setDraft] = useState<TemplateDraft>(() => toDraft(activeTemplate));

  useEffect(() => {
    if (creatingNew) return;
    setDraft(toDraft(activeTemplate));
  }, [activeTemplate?.id, activeTemplate, creatingNew]);

  const isDirty = creatingNew
    ? Boolean(draft.name.trim())
    : Boolean(activeTemplate) &&
      (draft.name !== activeTemplate!.name ||
        draft.description !== activeTemplate!.description ||
        draft.systemPrompt !== activeTemplate!.systemPrompt ||
        draft.userPromptTemplate !== activeTemplate!.userPromptTemplate);

  const filteredTemplates = templates.filter((tpl) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return tpl.name.toLowerCase().includes(q) || tpl.description.toLowerCase().includes(q);
  });

  const runWithDiscardGuard = (action: () => void) => {
    if (!isDirty) {
      action();
      return;
    }
    setConfirmDialog({
      title: '放弃未保存的修改？',
      message: '当前模板有尚未保存的更改，继续将丢弃这些修改。',
      confirmLabel: '放弃并继续',
      destructive: true,
      onConfirm: () => {
        setConfirmDialog(null);
        action();
      },
    });
  };

  const handleSelectTemplate = (id: string) => {
    if (!creatingNew && id === activeTemplate?.id) return;
    runWithDiscardGuard(() => {
      setCreatingNew(false);
      setSavedHint(null);
      setSelectedTemplateId(id);
    });
  };

  const handleStartNew = () => {
    runWithDiscardGuard(() => {
      setCreatingNew(true);
      setSavedHint(null);
      setDraft({
        name: '',
        description: '',
        systemPrompt: DEFAULT_SYSTEM_PROMPT,
        userPromptTemplate: DEFAULT_USER_PROMPT,
      });
    });
  };

  const handleDuplicate = () => {
    if (!activeTemplate) return;
    runWithDiscardGuard(() => {
      setCreatingNew(true);
      setSavedHint(null);
      setDraft({
        name: `${activeTemplate.name}（副本）`,
        description: activeTemplate.description,
        systemPrompt: activeTemplate.systemPrompt,
        userPromptTemplate: activeTemplate.userPromptTemplate,
      });
    });
  };

  const commitSave = (finalUserPrompt: string) => {
    const trimmedName = draft.name.trim();
    if (!trimmedName) return;
    if (creatingNew || !activeTemplate) {
      const newId = addTemplate({
        name: trimmedName,
        description: draft.description.trim() || '自定义总结模板',
        systemPrompt: draft.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT,
        userPromptTemplate: finalUserPrompt,
      });
      setCreatingNew(false);
      setSelectedTemplateId(newId);
      setSavedHint(`已新建模板「${trimmedName}」`);
    } else {
      updateTemplate(activeTemplate.id, {
        name: trimmedName,
        description: draft.description.trim() || '自定义总结模板',
        systemPrompt: draft.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT,
        userPromptTemplate: finalUserPrompt,
      });
      setSavedHint(`已保存模板「${trimmedName}」的修改`);
    }
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = draft.name.trim();
    if (!trimmedName || (!isDirty && !creatingNew)) return;

    const finalUserPrompt = draft.userPromptTemplate;
    if (!finalUserPrompt.includes('{{content}}')) {
      setConfirmDialog({
        title: '缺少 {{content}} 占位符',
        message:
          '当前 User Prompt 缺少 {{content}} 占位符，将无法把录音内容发送给 Model。是否在末尾自动追加 {{content}} 并保存？',
        confirmLabel: '自动追加并保存',
        onConfirm: () => {
          setConfirmDialog(null);
          const appended = `${finalUserPrompt.trimEnd()}${finalUserPrompt.trim() ? '\n\n' : ''}录音内容：\n{{content}}`;
          setDraft((prev) => ({ ...prev, userPromptTemplate: appended }));
          commitSave(appended);
        },
      });
      return;
    }

    commitSave(finalUserPrompt);
  };

  const handleDelete = (tpl: SummaryTemplate) => {
    setConfirmDialog({
      title: tpl.isBuiltin ? `删除内置模板「${tpl.name}」` : `删除模板「${tpl.name}」`,
      message: tpl.isBuiltin
        ? `确定删除内置模板「${tpl.name}」吗？日后可通过「恢复默认」一键找回。`
        : `确定删除自定义模板「${tpl.name}」吗？删除后无法恢复。`,
      confirmLabel: '删除',
      destructive: true,
      onConfirm: () => {
        setConfirmDialog(null);
        if (creatingNew && tpl.id === activeTemplate?.id) {
          setCreatingNew(false);
        }
        deleteTemplate(tpl.id);
        setSavedHint(`已删除模板「${tpl.name}」`);
      },
    });
  };

  const handleResetBuiltin = () => {
    setConfirmDialog({
      title: '恢复内置默认模板',
      message: isDirty
        ? '将放弃当前未保存的修改，并恢复已修改或删除的内置模板（您新建的自定义模板会保留）。确定继续吗？'
        : '已修改或删除的内置模板将恢复默认内容，您新建的自定义模板会保留。确定继续吗？',
      confirmLabel: '恢复默认',
      onConfirm: () => {
        setConfirmDialog(null);
        resetBuiltinTemplates();
        setCreatingNew(false);
        setSavedHint('已恢复内置默认模板');
      },
    });
  };

  const appendPlaceholder = (token: string) => {
    setSavedHint(null);
    setDraft((prev) => ({
      ...prev,
      userPromptTemplate: prev.userPromptTemplate.includes(token)
        ? prev.userPromptTemplate
        : `${prev.userPromptTemplate}${prev.userPromptTemplate.endsWith('\n') || !prev.userPromptTemplate ? '' : '\n'}${token}`,
    }));
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 h-full min-h-0 overflow-y-auto lg:overflow-hidden">
      {/* 左侧模板列表 */}
      <div className="lg:col-span-4 vk-card p-4 flex flex-col min-h-0 max-h-[42vh] lg:max-h-none">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <h2 className="vk-section-title text-base">模板管理</h2>
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-medium"
              style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
            >
              {templates.length} 套
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleResetBuiltin}
              className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium border"
              style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
              title="恢复默认内置模板"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              恢复默认
            </button>
            <button
              type="button"
              onClick={handleStartNew}
              className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold text-white"
              style={{ background: 'var(--vk-accent)' }}
            >
              <Plus className="w-3.5 h-3.5" />
              新建
            </button>
          </div>
        </div>

        <label className="vk-search-box flex items-center gap-2 px-3 py-1.5 text-xs mb-3">
          <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-text-tertiary)' }} />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索模板名称或说明…"
            className="w-full bg-transparent outline-none"
          />
        </label>

        <div className="flex-1 overflow-y-auto space-y-2 pr-1">
          {filteredTemplates.length === 0 ? (
            <div className="text-center py-8 text-xs space-y-2" style={{ color: 'var(--vk-text-tertiary)' }}>
              <p>{templates.length === 0 ? '暂无模板，可新建或恢复内置模板。' : '未找到匹配的模板'}</p>
            </div>
          ) : (
            filteredTemplates.map((tpl) => {
              const selected = !creatingNew && tpl.id === activeTemplate?.id;
              return (
                <div
                  key={tpl.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => handleSelectTemplate(tpl.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleSelectTemplate(tpl.id);
                    }
                  }}
                  className="vk-pressable p-3 rounded-xl border cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vk-accent)]"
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
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDelete(tpl);
                      }}
                      className="vk-pressable p-1 rounded-lg hover:opacity-75 shrink-0"
                      style={{ color: 'var(--vk-red)' }}
                      aria-label={`删除模板 ${tpl.name}`}
                      title="删除模板"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <p className="text-xs mt-1 line-clamp-2" style={{ color: 'var(--vk-text-secondary)' }}>
                    {tpl.description}
                  </p>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* 右侧模板详情编辑区 */}
      <div className="lg:col-span-8 vk-card p-5 flex flex-col min-h-0">
        {!creatingNew && !activeTemplate ? (
          <div className="h-full flex flex-col items-center justify-center text-center gap-3">
            <LayoutTemplate className="w-10 h-10 opacity-30" />
            <div className="text-sm font-medium">当前没有任何总结模板</div>
            <p className="text-xs max-w-sm" style={{ color: 'var(--vk-text-secondary)' }}>
              您可以新建自定义模板，或一键恢复内置默认模板（通用会议 / 技术支持 / ELI5）。
            </p>
            <div className="flex items-center gap-2 mt-1">
              <button
                type="button"
                onClick={handleResetBuiltin}
                className="vk-pressable px-3.5 py-2 rounded-xl text-xs font-medium border inline-flex items-center gap-1.5"
                style={{ borderColor: 'var(--vk-border)' }}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                恢复内置默认模板
              </button>
              <button
                type="button"
                onClick={handleStartNew}
                className="vk-pressable px-3.5 py-2 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1.5"
                style={{ background: 'var(--vk-accent)' }}
              >
                <Plus className="w-3.5 h-3.5" />
                新建模板
              </button>
            </div>
          </div>
        ) : (
          <motion.form
            key={creatingNew ? 'new-template' : activeTemplate?.id}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={APPLE_SPRING_CRISP}
            onSubmit={handleSave}
            className="flex flex-col h-full min-h-0 gap-3"
          >
            <div
              className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <h3 className="vk-section-title text-base truncate">
                  {creatingNew ? '新建总结模板' : `编辑模板：${activeTemplate?.name}`}
                </h3>
                {!creatingNew && activeTemplate && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                    style={{
                      background: activeTemplate.isBuiltin ? 'var(--vk-surface-subtle)' : 'var(--vk-indigo-soft)',
                      color: activeTemplate.isBuiltin ? 'var(--vk-text-secondary)' : 'var(--vk-indigo)',
                    }}
                  >
                    {activeTemplate.isBuiltin ? '内置（可编辑）' : '自定义'}
                  </span>
                )}
                {isDirty && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                    style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
                  >
                    未保存
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {!creatingNew && activeTemplate && (
                  <>
                    <button
                      type="button"
                      onClick={handleDuplicate}
                      className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                      style={{ borderColor: 'var(--vk-border)' }}
                    >
                      <Copy className="w-3.5 h-3.5" />
                      复制为新模板
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(activeTemplate)}
                      className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                      style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-red)' }}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      删除
                    </button>
                  </>
                )}
                {creatingNew && activeTemplate && (
                  <button
                    type="button"
                    onClick={() => {
                      setCreatingNew(false);
                      setDraft(toDraft(activeTemplate));
                    }}
                    className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border"
                    style={{ borderColor: 'var(--vk-border)' }}
                  >
                    取消新建
                  </button>
                )}
                <button
                  type="submit"
                  disabled={(!isDirty && !creatingNew) || !draft.name.trim()}
                  className="vk-pressable px-4 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1.5 disabled:opacity-60"
                  style={{ background: isDirty || creatingNew ? 'var(--vk-accent)' : 'var(--vk-green)' }}
                >
                  <Save className="w-3.5 h-3.5" />
                  {creatingNew ? '创建并保存' : isDirty ? '保存修改' : '已保存'}
                </button>
              </div>
            </div>

            {savedHint && (
              <div
                className="px-3 py-2 rounded-xl text-xs font-medium"
                style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
              >
                ✓ {savedHint}
              </div>
            )}

            <div className="flex-1 overflow-y-auto space-y-3 pr-1">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <label className="block text-xs space-y-1">
                  <span className="font-semibold" style={{ color: 'var(--vk-text-secondary)' }}>
                    模板名称
                  </span>
                  <input
                    required
                    value={draft.name}
                    onChange={(e) => {
                      setSavedHint(null);
                      setDraft((prev) => ({ ...prev, name: e.target.value }));
                    }}
                    placeholder="例如：产品周会总结"
                    className="vk-input w-full px-3 py-2 rounded-xl text-xs"
                  />
                </label>

                <label className="block text-xs space-y-1">
                  <span className="font-semibold" style={{ color: 'var(--vk-text-secondary)' }}>
                    用途说明
                  </span>
                  <input
                    value={draft.description}
                    onChange={(e) => {
                      setSavedHint(null);
                      setDraft((prev) => ({ ...prev, description: e.target.value }));
                    }}
                    placeholder="简短描述该模板的适用场景与输出结构"
                    className="vk-input w-full px-3 py-2 rounded-xl text-xs"
                  />
                </label>
              </div>

              <label className="block text-xs space-y-1">
                <span className="font-semibold" style={{ color: 'var(--vk-text-secondary)' }}>
                  System Prompt
                </span>
                <textarea
                  rows={3}
                  value={draft.systemPrompt}
                  onChange={(e) => {
                    setSavedHint(null);
                    setDraft((prev) => ({ ...prev, systemPrompt: e.target.value }));
                  }}
                  placeholder={DEFAULT_SYSTEM_PROMPT}
                  className="vk-input w-full px-3 py-2 rounded-xl text-xs leading-relaxed"
                />
              </label>

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold" style={{ color: 'var(--vk-text-secondary)' }}>
                    User Prompt
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px]" style={{ color: 'var(--vk-text-tertiary)' }}>
                      点击插入变量：
                    </span>
                    {['{{sourceLanguage}}', '{{targetLanguage}}', '{{content}}'].map((token) => (
                      <button
                        key={token}
                        type="button"
                        onClick={() => appendPlaceholder(token)}
                        className="vk-pressable px-2 py-0.5 rounded-lg text-[11px] font-mono border hover:opacity-80"
                        style={{
                          borderColor: 'var(--vk-border)',
                          background: 'var(--vk-surface-subtle)',
                          color: 'var(--vk-accent)',
                        }}
                      >
                        {token}
                      </button>
                    ))}
                  </div>
                </div>
                <textarea
                  rows={12}
                  value={draft.userPromptTemplate}
                  onChange={(e) => {
                    setSavedHint(null);
                    setDraft((prev) => ({ ...prev, userPromptTemplate: e.target.value }));
                  }}
                  className="vk-input w-full px-3 py-2.5 rounded-xl text-xs font-mono leading-relaxed"
                />
              </div>
            </div>
          </motion.form>
        )}
      </div>

      <AppleConfirmDialog
        open={Boolean(confirmDialog)}
        title={confirmDialog?.title ?? ''}
        message={confirmDialog?.message ?? ''}
        confirmLabel={confirmDialog?.confirmLabel ?? '确定'}
        destructive={confirmDialog?.destructive}
        onConfirm={() => confirmDialog?.onConfirm()}
        onCancel={() => setConfirmDialog(null)}
      />
    </div>
  );
}
