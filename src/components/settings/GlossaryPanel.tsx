import { useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  BookMarked,
  Download,
  FilePlus2,
  FolderPlus,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  exportGlossaryEntriesAsCsv,
  formatGlossaryEntriesAsText,
  parseGlossaryImportText,
  resolveActiveGlossaryEntries,
} from '../../config/glossaries';
import { getPlatformBridge } from '../../services/platform';
import { useAppStore } from '../../store/app-store';
import type { GlossaryGroup } from '../../types/domain';
import { APPLE_SPRING_CRISP, AppleConfirmDialog, AppleSwitch } from '../SpringPrimitives';

function createGroupId(): string {
  return `glossary-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function deriveGroupNameFromFilename(filename: string, existingNames: Set<string>): string {
  const base = filename.replace(/\.[^.]+$/, '').trim() || '导入词库';
  if (!existingNames.has(base.toLowerCase())) {
    return base;
  }
  let idx = 2;
  while (existingNames.has(`${base} (${idx})`.toLowerCase())) {
    idx += 1;
  }
  return `${base} (${idx})`;
}

export function GlossaryPanel() {
  const importNewInputRef = useRef<HTMLInputElement | null>(null);
  const appendGroupInputRef = useRef<HTMLInputElement | null>(null);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const groups: GlossaryGroup[] = useMemo(
    () => settings.glossaryGroups ?? [],
    [settings.glossaryGroups],
  );

  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [quickSource, setQuickSource] = useState('');
  const [quickTarget, setQuickTarget] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [pendingDeleteGroup, setPendingDeleteGroup] = useState<{
    id: string;
    name: string;
    entryCount: number;
  } | null>(null);
  const [confirmClearGroup, setConfirmClearGroup] = useState(false);
  const parseCacheRef = useRef<Map<string, ReturnType<typeof parseGlossaryImportText>>>(new Map());

  const parsedByGroupId = useMemo(() => {
    const cache = parseCacheRef.current;
    const nextCache = new Map<string, ReturnType<typeof parseGlossaryImportText>>();
    const byId = new Map<string, ReturnType<typeof parseGlossaryImportText>>();
    for (const g of groups) {
      let parsed = cache.get(g.rawText);
      if (!parsed) {
        parsed = parseGlossaryImportText(g.rawText);
      }
      nextCache.set(g.rawText, parsed);
      byId.set(g.id, parsed);
    }
    parseCacheRef.current = nextCache;
    return byId;
  }, [groups]);

  const activeSelectedId = useMemo(() => {
    if (selectedGroupId && groups.some((g) => g.id === selectedGroupId)) {
      return selectedGroupId;
    }
    return groups[0]?.id ?? null;
  }, [groups, selectedGroupId]);

  const selectedGroup = useMemo(
    () => groups.find((g) => g.id === activeSelectedId) ?? null,
    [groups, activeSelectedId],
  );

  const selectedParsed = useMemo(
    () => (selectedGroup ? parsedByGroupId.get(selectedGroup.id) ?? null : null),
    [selectedGroup, parsedByGroupId],
  );

  const activeEntries = useMemo(
    () =>
      resolveActiveGlossaryEntries({
        glossaryGroups: groups,
        customGlossaryText: settings.customGlossaryText,
      }),
    [groups, settings.customGlossaryText],
  );

  const enabledGroupCount = useMemo(
    () => groups.filter((g) => g.enabled).length,
    [groups],
  );

  const commitGroups = (nextGroups: GlossaryGroup[]) => {
    updateSettings({
      glossaryGroups: nextGroups,
      customGlossaryText: '',
      enabledGlossaryPresets: [],
    });
  };

  const handleToggleGroup = (groupId: string) => {
    commitGroups(
      groups.map((g) => (g.id === groupId ? { ...g, enabled: !g.enabled } : g)),
    );
  };

  const handleToggleAll = () => {
    const shouldEnable = enabledGroupCount < groups.length;
    commitGroups(groups.map((g) => ({ ...g, enabled: shouldEnable })));
  };

  const handleCreateGroup = () => {
    const existingNames = new Set(groups.map((g) => g.name.toLowerCase()));
    const name = deriveGroupNameFromFilename('自定义词库', existingNames);
    const created: GlossaryGroup = {
      id: createGroupId(),
      name,
      enabled: true,
      rawText: '',
    };
    commitGroups([...groups, created]);
    setSelectedGroupId(created.id);
    setFeedback(`已新建分组「${name}」，可快捷添加或批量粘贴词条`);
  };

  const handleDeleteGroup = (groupId: string) => {
    const target = groups.find((g) => g.id === groupId);
    const next = groups.filter((g) => g.id !== groupId);
    commitGroups(next);
    if (activeSelectedId === groupId) {
      setSelectedGroupId(next[0]?.id ?? null);
    }
    if (target) {
      setFeedback(`已删除分组「${target.name}」`);
    }
  };

  const handleUpdateSelected = (patch: Partial<GlossaryGroup>) => {
    if (!selectedGroup) return;
    commitGroups(
      groups.map((g) => (g.id === selectedGroup.id ? { ...g, ...patch } : g)),
    );
  };

  const handleImportAsNewGroups = async (fileList: FileList | File[] | null) => {
    const files = fileList ? Array.from(fileList) : [];
    if (files.length === 0) return;

    const existingNames = new Set(groups.map((g) => g.name.toLowerCase()));
    const addedGroups: GlossaryGroup[] = [];
    let totalEntries = 0;
    let totalDuplicates = 0;
    let skippedHeaders = 0;

    for (const file of files) {
      const content = await file.text();
      const parsed = parseGlossaryImportText(content);
      if (parsed.entries.length === 0) continue;
      const name = deriveGroupNameFromFilename(file.name, existingNames);
      existingNames.add(name.toLowerCase());
      addedGroups.push({
        id: createGroupId(),
        name,
        enabled: true,
        rawText: formatGlossaryEntriesAsText(parsed.entries),
      });
      totalEntries += parsed.entries.length;
      totalDuplicates += parsed.duplicateCount;
      if (parsed.skippedHeader) skippedHeaders += 1;
    }

    if (addedGroups.length === 0) {
      setFeedback('未在所选文件中解析到有效词条（支持 TXT / CSV / TSV）');
      return;
    }

    commitGroups([...groups, ...addedGroups]);
    setSelectedGroupId(addedGroups[0].id);

    const extras: string[] = [];
    if (totalDuplicates > 0) extras.push(`自动去重 ${totalDuplicates} 条`);
    if (skippedHeaders > 0) extras.push('已跳过表头');
    const suffix = extras.length > 0 ? `（${extras.join('，')}）` : '';
    setFeedback(
      addedGroups.length === 1
        ? `已导入分组「${addedGroups[0].name}」：共 ${totalEntries} 条${suffix}`
        : `已批量导入 ${addedGroups.length} 个分组：共 ${totalEntries} 条${suffix}`,
    );
  };

  const handleAppendImportToSelected = async (file: File | null) => {
    if (!file || !selectedGroup) return;
    const incomingText = await file.text();
    const incomingParsed = parseGlossaryImportText(incomingText);
    if (incomingParsed.entries.length === 0) {
      setFeedback(`文件「${file.name}」中未解析到有效词条`);
      return;
    }

    const beforeCount = parseGlossaryImportText(selectedGroup.rawText).entries.length;
    const mergedRaw = [
      selectedGroup.rawText.trim(),
      formatGlossaryEntriesAsText(incomingParsed.entries),
    ]
      .filter(Boolean)
      .join('\n');
    const mergedParsed = parseGlossaryImportText(mergedRaw);
    const addedCount = Math.max(0, mergedParsed.entries.length - beforeCount);

    handleUpdateSelected({ rawText: formatGlossaryEntriesAsText(mergedParsed.entries) });
    setFeedback(
      `已向「${selectedGroup.name}」追加 ${addedCount} 条（合并去重 ${mergedParsed.duplicateCount} 条）`,
    );
  };

  const handleQuickAddEntry = () => {
    if (!selectedGroup) return;
    const src = quickSource.trim();
    if (!src) return;
    const tgt = quickTarget.trim();
    const line = tgt && tgt !== src ? `${src}=${tgt}` : src;
    const currentEntries = parseGlossaryImportText(selectedGroup.rawText).entries;
    const exists = currentEntries.some((e) => e.source.toLowerCase() === src.toLowerCase());
    if (exists) {
      // 同名更新为最新译名
      const updated = currentEntries.map((e) =>
        e.source.toLowerCase() === src.toLowerCase()
          ? { source: src, target: tgt || src }
          : e,
      );
      handleUpdateSelected({ rawText: formatGlossaryEntriesAsText(updated) });
      setFeedback(`已更新词条「${src}」`);
    } else {
      const nextRaw = selectedGroup.rawText.trim()
        ? `${selectedGroup.rawText.trimEnd()}\n${line}`
        : line;
      handleUpdateSelected({ rawText: nextRaw });
      setFeedback(`已添加词条「${src}」`);
    }
    setQuickSource('');
    setQuickTarget('');
  };

  const handleDedupeAndFormat = () => {
    if (!selectedGroup || !selectedParsed) return;
    const normalized = formatGlossaryEntriesAsText(selectedParsed.entries);
    handleUpdateSelected({ rawText: normalized });
    setFeedback(
      selectedParsed.duplicateCount > 0
        ? `已整理「${selectedGroup.name}」：保留 ${selectedParsed.entries.length} 条，清理 ${selectedParsed.duplicateCount} 条重复`
        : `已按标准格式整理「${selectedGroup.name}」（共 ${selectedParsed.entries.length} 条）`,
    );
  };

  const handleExportSelectedCsv = async () => {
    if (!selectedGroup || !selectedParsed || selectedParsed.entries.length === 0) {
      setFeedback('当前分组暂无可导出的词条');
      return;
    }
    const csv = exportGlossaryEntriesAsCsv(selectedParsed.entries);
    const filename = `${selectedGroup.name.replace(/[\\/:*?"<>|]/g, '-')}.csv`;
    try {
      const ok = await getPlatformBridge().exportTextFile(filename, csv, [
        { name: 'CSV 术语表', extensions: ['csv'] },
      ]);
      if (ok) {
        setFeedback(`已导出「${filename}」（${selectedParsed.entries.length} 条）`);
      }
    } catch {
      setFeedback('导出 CSV 失败，请重试');
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING_CRISP}
      className="vk-card p-5 space-y-4 text-xs"
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        void handleImportAsNewGroups(e.dataTransfer.files);
      }}
      style={isDragging ? { outline: '2px dashed var(--vk-accent)', outlineOffset: '-4px' } : undefined}
    >
      {/* 顶部标题与全局导入/新建操作 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span
            className="w-7 h-7 rounded-xl inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
          >
            <BookMarked className="w-4 h-4" />
          </span>
          <div>
            <h3 className="vk-section-title text-sm">术语与热词</h3>
            <p className="vk-text-tertiary text-[11px]">
              已启用 {enabledGroupCount}/{groups.length} 组 · 生效 {activeEntries.length} 条（按上下文自动匹配）
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <input
            ref={importNewInputRef}
            type="file"
            accept=".txt,.csv,.tsv"
            multiple
            className="hidden"
            onChange={(e) => {
              void handleImportAsNewGroups(e.target.files);
              e.target.value = '';
            }}
          />
          <input
            ref={appendGroupInputRef}
            type="file"
            accept=".txt,.csv,.tsv"
            className="hidden"
            onChange={(e) => {
              void handleAppendImportToSelected(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />

          {groups.length > 1 && (
            <button
              type="button"
              onClick={handleToggleAll}
              className="vk-pressable vk-btn-secondary px-2.5 py-1.5 rounded-xl text-xs font-medium"
              style={{ background: 'var(--vk-surface-subtle)' }}
            >
              {enabledGroupCount < groups.length ? '全部开启' : '全部关闭'}
            </button>
          )}
          <button
            type="button"
            onClick={handleCreateGroup}
            className="vk-pressable vk-btn-secondary px-2.5 py-1.5 rounded-xl text-xs font-medium inline-flex items-center gap-1"
            style={{ background: 'var(--vk-surface-subtle)' }}
          >
            <FolderPlus className="w-3.5 h-3.5" />
            新建分组
          </button>
          <button
            type="button"
            onClick={() => importNewInputRef.current?.click()}
            className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1"
            style={{ background: 'var(--vk-accent)' }}
          >
            <Upload className="w-3.5 h-3.5" />
            导入 TXT / CSV / TSV
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className="px-3 py-2 rounded-xl text-[11px] flex items-center justify-between gap-2"
          style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
        >
          <span>{feedback}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="vk-text-tertiary hover:underline shrink-0"
          >
            关闭
          </button>
        </div>
      )}

      {/* 空状态引导 */}
      {groups.length === 0 ? (
        <div
          className="rounded-2xl border border-dashed p-6 text-center space-y-3"
          style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
        >
          <div className="space-y-1">
            <div className="font-semibold text-xs">暂无术语词库</div>
            <p className="vk-text-secondary text-[11px] max-w-md mx-auto leading-relaxed">
              可直接拖拽或导入多个 <code>.csv</code> / <code>.tsv</code> / <code>.txt</code> 文件（每个文件自动生成独立分组开关），也可新建分组按产品或项目自行维护。支持 <code>原文=译文</code>、标准引号 CSV（自动跳过表头与去重）及单列热词。
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => importNewInputRef.current?.click()}
              className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1.5"
              style={{ background: 'var(--vk-accent)' }}
            >
              <Upload className="w-3.5 h-3.5" />
              导入词库文件
            </button>
            <button
              type="button"
              onClick={handleCreateGroup}
              className="vk-pressable vk-btn-secondary px-3 py-1.5 rounded-xl text-xs font-medium inline-flex items-center gap-1.5"
              style={{ background: 'var(--vk-surface-solid)' }}
            >
              <FolderPlus className="w-3.5 h-3.5" />
              新建空白分组
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* 分组卡片网格（按需独立开关，点击卡片进入编辑） */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {groups.map((group) => {
              const parsed = parsedByGroupId.get(group.id) ?? parseGlossaryImportText(group.rawText);
              const isSelected = group.id === selectedGroup?.id;
              const preview = parsed.entries
                .slice(0, 3)
                .map((e) => e.source)
                .join(' · ');

              return (
                <div
                  key={group.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedGroupId(group.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedGroupId(group.id);
                    }
                  }}
                  className="p-3 rounded-xl border flex items-center justify-between gap-2.5 cursor-pointer select-none transition-colors"
                  style={{
                    borderColor: isSelected ? 'var(--vk-accent)' : 'var(--vk-border)',
                    background: isSelected
                      ? 'var(--vk-accent-soft)'
                      : 'var(--vk-surface-subtle)',
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-semibold truncate">{group.name}</span>
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
                        style={{
                          background: 'var(--vk-surface-solid)',
                          color: 'var(--vk-text-secondary)',
                        }}
                      >
                        {parsed.entries.length} 条
                      </span>
                    </div>
                    <div className="vk-text-tertiary text-[11px] truncate mt-0.5">
                      {preview || '空白分组，点击下方添加词条'}
                    </div>
                  </div>
                  <div onClick={(e) => e.stopPropagation()}>
                    <AppleSwitch
                      size="sm"
                      ariaLabel={`启用 ${group.name}`}
                      checked={group.enabled}
                      onChange={() => handleToggleGroup(group.id)}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          {/* 选中分组编辑区 */}
          {selectedGroup && selectedParsed && (
            <div
              className="rounded-2xl border p-4 space-y-3"
              style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
            >
              {/* 分组名称与组内工具栏 */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-1 min-w-[180px]">
                  <input
                    type="text"
                    value={selectedGroup.name}
                    onChange={(e) => handleUpdateSelected({ name: e.target.value })}
                    placeholder="分组名称"
                    className="px-2.5 py-1.5 rounded-lg border text-xs font-semibold w-full max-w-[240px]"
                    style={{
                      borderColor: 'var(--vk-border)',
                      background: 'var(--vk-surface-subtle)',
                    }}
                  />
                  <span className="vk-text-tertiary text-[11px] shrink-0">
                    有效 {selectedParsed.entries.length} 条
                    {selectedParsed.duplicateCount > 0
                      ? ` · 重复 ${selectedParsed.duplicateCount} 条`
                      : ''}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => appendGroupInputRef.current?.click()}
                    className="vk-pressable vk-btn-secondary px-2 py-1 rounded-lg text-[11px] font-medium inline-flex items-center gap-1"
                    style={{ background: 'var(--vk-surface-subtle)' }}
                  >
                    <FilePlus2 className="w-3 h-3" />
                    追加导入
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExportSelectedCsv()}
                    disabled={selectedParsed.entries.length === 0}
                    className="vk-pressable vk-btn-secondary px-2 py-1 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 disabled:opacity-40"
                    style={{ background: 'var(--vk-surface-subtle)' }}
                  >
                    <Download className="w-3 h-3" />
                    导出 CSV
                  </button>
                  <button
                    type="button"
                    onClick={handleDedupeAndFormat}
                    disabled={!selectedGroup.rawText.trim()}
                    className="vk-pressable vk-btn-secondary px-2 py-1 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 disabled:opacity-40"
                    style={{ background: 'var(--vk-surface-subtle)' }}
                  >
                    <Sparkles className="w-3 h-3" />
                    去重整理
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setPendingDeleteGroup({
                        id: selectedGroup.id,
                        name: selectedGroup.name,
                        entryCount: selectedParsed.entries.length,
                      })
                    }
                    className="vk-pressable px-2 py-1 rounded-lg text-[11px] font-medium inline-flex items-center gap-1"
                    style={{
                      background: 'var(--vk-red-soft)',
                      color: 'var(--vk-red)',
                    }}
                  >
                    <Trash2 className="w-3 h-3" />
                    删除
                  </button>
                </div>
              </div>

              {/* 单条快捷添加表单 */}
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2">
                <input
                  type="text"
                  value={quickSource}
                  onChange={(e) => setQuickSource(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleQuickAddEntry();
                    }
                  }}
                  placeholder="原文 / 专有名词（如 Private Endpoint）"
                  className="px-2.5 py-1.5 rounded-xl border text-xs"
                  style={{
                    borderColor: 'var(--vk-border)',
                    background: 'var(--vk-surface-subtle)',
                  }}
                />
                <input
                  type="text"
                  value={quickTarget}
                  onChange={(e) => setQuickTarget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleQuickAddEntry();
                    }
                  }}
                  placeholder="标准译名（可选，留空保留原词）"
                  className="px-2.5 py-1.5 rounded-xl border text-xs"
                  style={{
                    borderColor: 'var(--vk-border)',
                    background: 'var(--vk-surface-subtle)',
                  }}
                />
                <button
                  type="button"
                  onClick={handleQuickAddEntry}
                  disabled={!quickSource.trim()}
                  className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1 disabled:opacity-40"
                  style={{ background: 'var(--vk-accent)' }}
                >
                  <Plus className="w-3.5 h-3.5" />
                  添加
                </button>
              </div>

              {/* 批量词条编辑文本框 */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="vk-text-secondary">
                    批量编辑（每行 <code>原文=译文</code>、<code>原文,译文</code>、TSV 或单个热词；排在前面的词条优先用于 STT 热词）
                  </span>
                  {selectedGroup.rawText.trim() && (
                    <button
                      type="button"
                      onClick={() => setConfirmClearGroup(true)}
                      className="vk-text-tertiary hover:underline shrink-0"
                    >
                      清空本组
                    </button>
                  )}
                </div>
                <textarea
                  rows={6}
                  value={selectedGroup.rawText}
                  onChange={(e) => handleUpdateSelected({ rawText: e.target.value })}
                  placeholder={
                    '示例：\nPrivate Endpoint=专用终结点 (Private Endpoint)\nMicrosoft Entra ID=Microsoft Entra ID\nAzure AI Foundry\n# 以 # 开头的行为注释，导入 CSV 时会自动跳过表头并去重'
                  }
                  className="w-full px-3 py-2 rounded-xl border text-xs font-mono leading-relaxed"
                  style={{
                    borderColor: 'var(--vk-border)',
                    background: 'var(--vk-surface-subtle)',
                  }}
                />
              </div>
            </div>
          )}
        </>
      )}

      <AppleConfirmDialog
        open={Boolean(pendingDeleteGroup)}
        title="删除词库分组"
        message={
          pendingDeleteGroup
            ? `确定永久删除词库分组「${pendingDeleteGroup.name}」${
                pendingDeleteGroup.entryCount > 0
                  ? `及其包含的 ${pendingDeleteGroup.entryCount} 条术语`
                  : ''
              }吗？此操作无法撤销。`
            : ''
        }
        confirmLabel="删除分组"
        destructive
        onConfirm={() => {
          if (pendingDeleteGroup) {
            handleDeleteGroup(pendingDeleteGroup.id);
          }
          setPendingDeleteGroup(null);
        }}
        onCancel={() => setPendingDeleteGroup(null)}
      />

      <AppleConfirmDialog
        open={confirmClearGroup && Boolean(selectedGroup)}
        title="清空本组词条"
        message={
          selectedGroup && selectedParsed
            ? `确定清空分组「${selectedGroup.name}」中的全部 ${selectedParsed.entries.length} 条词条吗？分组本身将保留，但词条内容无法撤销恢复。`
            : ''
        }
        confirmLabel="清空本组"
        destructive
        onConfirm={() => {
          if (selectedGroup) {
            handleUpdateSelected({ rawText: '' });
            setFeedback(`已清空分组「${selectedGroup.name}」的全部词条`);
          }
          setConfirmClearGroup(false);
        }}
        onCancel={() => setConfirmClearGroup(false)}
      />
    </motion.div>
  );
}
