import { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import {
  Check,
  ChevronDown,
  Clock,
  Copy,
  FileDown,
  FileText,
  Globe,
  Languages,
  LayoutTemplate,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { LLM_NATIVE_SEARCH_ID } from '../services/ai/web-search';
import { getLanguageOption, SUPPORTED_LANGUAGES } from '../config/languages';
import {
  getEffectiveAiChain,
  getEffectiveSearchChain,
  resolvePrimaryAiDisplay,
} from '../services/provider-registry';
import {
  exportSessionSummaryPdf,
  persistSessionById,
} from '../services/export/session-export';
import {
  ensureKeyframesReferencedInMarkdown,
  exportSessionSummaryHtml,
  loadKeyframeDataUrls,
  resolveKeyframePlaceholdersInMarkdown,
} from '../services/export/keyframe-report';
import { formatTimestamp } from '../utils/time';
import { getPlatformBridge } from '../services/platform';
import { renderSafeMarkdown } from '../services/security/sanitize';
import { extractTitleFromSummary, runSessionSummary } from '../services/summary-controller';
import { evaluateStoreCapabilities, useAppStore } from '../store/app-store';
import { useProviderSlice } from '../store/useProviderSlice';
import { useRuntimeStore } from '../store/runtime-store';
import type { SupportedLanguageCode } from '../types/domain';
import {
  APPLE_SPRING_CRISP,
  AppleSelect,
  AppleSwitch,
} from './SpringPrimitives';

export function SummaryView() {
  const providerSlice = useProviderSlice();
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const templates = useAppStore((s) => s.templates);
  const selectedTemplateId = useAppStore((s) => s.selectedTemplateId);
  const setSelectedTemplateId = useAppStore((s) => s.setSelectedTemplateId);
  const settings = useAppStore((s) => s.settings);
  const summaryTargetLanguage = settings.summaryTargetLanguage;
  const updateSettings = useAppStore((s) => s.updateSettings);
  const updateSessionSummary = useAppStore((s) => s.updateSessionSummary);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setSettingsSubTab = useAppStore((s) => s.setSettingsSubTab);

  const summarizingSessionId = useRuntimeStore((s) => s.summarizingSessionId);
  const summarizingTemplateId = useRuntimeStore((s) => s.summarizingTemplateId);
  const summarizingTargetLanguage = useRuntimeStore((s) => s.summarizingTargetLanguage);
  const summarizingWebSearch = useRuntimeStore((s) => s.summarizingWebSearch);
  const summarizingError = useRuntimeStore((s) => s.summarizingError);
  const setSummarizingState = useRuntimeStore((s) => s.setSummarizingState);
  const retranscribingSessionId = useRuntimeStore((s) => s.retranscribingSessionId);
  const finalizingSessionIds = useRuntimeStore((s) => s.finalizingSessionIds);
  const importingAudio = useRuntimeStore((s) => s.importingAudio);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const recordingSessionId = useRuntimeStore((s) => s.recordingSessionId);
  const bridge = getPlatformBridge();

  const [sessionSearch, setSessionSearch] = useState('');
  const [enableWebSearch, setEnableWebSearch] = useState(false);
  const [targetLanguage, setTargetLanguage] = useState<SupportedLanguageCode>(
    summaryTargetLanguage ?? 'zh-CN',
  );
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
  const [keyframeDataUrls, setKeyframeDataUrls] = useState<Record<string, string>>({});

  const activeSession =
    sessions.find((s) => s.id === activeSessionId) ?? sessions[0];
  const activeTemplate =
    templates.find((t) => t.id === selectedTemplateId) ?? templates[0];

  const caps = evaluateStoreCapabilities(providerSlice, bridge.isDesktop);
  const aiChain = getEffectiveAiChain(providerSlice, bridge.isDesktop);
  const httpAiChain = aiChain.filter((entry) => entry.baseId !== 'claude-code-mcp');
  const hasHttpModel = httpAiChain.length > 0;
  const isMcpOnly = aiChain.length > 0 && !hasHttpModel;
  const primaryAiEntry = aiChain[0];
  const aiDisplay = resolvePrimaryAiDisplay(providerSlice, bridge.isDesktop);
  const isMcpMode = primaryAiEntry?.baseId === 'claude-code-mcp';

  // 切换选中会话时，自动同步该会话上次总结的模板与目标语言（若无则使用用户上次记住的总结默认语言，初始为中文）
  useEffect(() => {
    if (!activeSession) return;
    setTargetLanguage(
      activeSession.summaryTargetLanguage ?? summaryTargetLanguage ?? 'zh-CN',
    );
    if (
      activeSession.summaryTemplateId &&
      templates.some((t) => t.id === activeSession.summaryTemplateId)
    ) {
      setSelectedTemplateId(activeSession.summaryTemplateId);
    }
    setLocalError(null);
    setSummarizingState({ sessionId: useRuntimeStore.getState().summarizingSessionId, error: null });
  }, [activeSession?.id]);

  // 桌面端自动同步 MCP Agent 写回的 summary.json / summary.md：
  // - 切换会话或切回应用窗口（focus）时立即同步（即使主用 Model 不是 MCP，临时用 Claude Code 总结也能即刻刷新）
  // - 当 MCP 处于 Model Fallback 链中时，额外开启 3 秒周期轮询
  const hasMcpInChain = isMcpMode || aiChain.some((entry) => entry.baseId === 'claude-code-mcp');
  const activeSessionIdForSync = activeSession?.id;
  useEffect(() => {
    if (!bridge.isDesktop || !activeSessionIdForSync) return;
    let cancelled = false;
    const syncOnce = () => {
      if (useRuntimeStore.getState().summarizingSessionId === activeSessionIdForSync) return;
      void bridge
        .readSessionSummary(activeSessionIdForSync)
        .then((synced) => {
          if (cancelled || !synced?.summaryMarkdown) return;
          if (useRuntimeStore.getState().summarizingSessionId === activeSessionIdForSync) return;
          const latestStore = useAppStore.getState();
          const cur = latestStore.sessions.find((s) => s.id === activeSessionIdForSync);
          if (!cur || synced.summaryMarkdown === cur.summaryMarkdown) return;
          // 仅当磁盘时间戳更新，或内存尚未有总结时才同步，防止读到写入前的旧磁盘数据回盖新总结
          const curTs = cur.summaryUpdatedAt ?? 0;
          const diskTs = synced.updatedAt ?? 0;
          if (cur.summaryMarkdown && diskTs > 0 && curTs > 0 && diskTs <= curTs) {
            return;
          }
          const tplId = synced.summaryTemplateId || 'general-meeting';
          const tplName =
            synced.summaryTemplateName || latestStore.templates.find((t) => t.id === tplId)?.name;
          const syncedLang = synced.summaryTargetLanguage as SupportedLanguageCode | undefined;
          updateSessionSummary(
            activeSessionIdForSync,
            synced.summaryMarkdown,
            tplId,
            synced.summaryMode ?? 'mcp-agent',
            syncedLang,
            {
              templateName: tplName,
              autoTitle: extractTitleFromSummary(synced.summaryMarkdown) ?? undefined,
            },
          );
          void persistSessionById(activeSessionIdForSync, bridge).catch(() => {});
        })
        .catch(() => {});
    };
    syncOnce();
    window.addEventListener('focus', syncOnce);
    const timer = hasMcpInChain ? setInterval(syncOnce, 3000) : null;
    return () => {
      cancelled = true;
      window.removeEventListener('focus', syncOnce);
      if (timer) clearInterval(timer);
    };
  }, [bridge, hasMcpInChain, activeSessionIdForSync, updateSessionSummary]);

  const summarizingSession = summarizingSessionId
    ? sessions.find((s) => s.id === summarizingSessionId)
    : undefined;
  const summarizingTemplate = summarizingTemplateId
    ? templates.find((t) => t.id === summarizingTemplateId)
    : undefined;
  const isCurrentSummarizing = Boolean(
    activeSession && summarizingSessionId === activeSession.id,
  );
  const isBusyAny = Boolean(summarizingSessionId);

  const filteredSessions = sessions.filter((s) => {
    const q = sessionSearch.trim().toLowerCase();
    if (!q) return true;
    const tplName =
      s.summaryTemplateName ||
      (s.summaryTemplateId ? templates.find((t) => t.id === s.summaryTemplateId)?.name : '') ||
      '';
    return s.title.toLowerCase().includes(q) || tplName.toLowerCase().includes(q);
  });

  const handleGenerate = async () => {
    if (!activeSession || !activeTemplate) return;
    setLocalError(null);
    try {
      await runSessionSummary({
        sessionId: activeSession.id,
        templateId: activeTemplate.id,
        targetLanguage,
        enableWebSearch,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '生成总结失败');
    }
  };

  const searchChain = getEffectiveSearchChain(providerSlice, bridge.isDesktop);
  const webSearchAvailable = searchChain.length > 0;
  const headSearch = searchChain[0];
  const primarySearchName =
    searchChain.length > 0
      ? `${searchChain[0].name}${searchChain.length > 1 ? ` +${searchChain.length - 1}` : ''}`
      : '联网搜索';

  const activeUsedTemplateName =
    activeSession?.summaryTemplateName ||
    (activeSession?.summaryTemplateId
      ? templates.find((t) => t.id === activeSession.summaryTemplateId)?.name ??
        activeSession.summaryTemplateId
      : null);
  const displayError = localError || summarizingError;
  const activeKeyframesKey = (activeSession?.keyframes ?? [])
    .map((k) => `${k.id}:${k.imagePath}`)
    .join('|');
  useEffect(() => {
    let cancelled = false;
    if (!activeSession?.keyframes?.length) {
      setKeyframeDataUrls({});
      return;
    }
    void loadKeyframeDataUrls(activeSession.keyframes, bridge).then((urls) => {
      if (!cancelled) setKeyframeDataUrls(urls);
    });
    return () => {
      cancelled = true;
    };
  }, [activeSession?.id, activeKeyframesKey, bridge]);

  const renderedSummaryHtml = useMemo(() => {
    if (!activeSession?.summaryMarkdown) return '';
    const withAll = ensureKeyframesReferencedInMarkdown(
      activeSession.summaryMarkdown,
      activeSession.keyframes,
    );
    const resolved = resolveKeyframePlaceholdersInMarkdown(
      withAll,
      activeSession.keyframes,
      keyframeDataUrls,
    );
    return renderSafeMarkdown(resolved);
  }, [activeSession?.summaryMarkdown, activeSession?.keyframes, keyframeDataUrls]);

  const isFinalizingCurrent = Boolean(
    activeSession && finalizingSessionIds.includes(activeSession.id),
  );
  const generateDisabledReason = !activeSession
    ? '请先选择一条录音会话'
    : !activeTemplate
      ? '请先在「模板管理」创建或恢复模板'
      : recordingStatus !== 'idle'
        ? '请先停止录音后再生成总结'
        : isFinalizingCurrent
          ? '正在后台完成尾句精修与翻译，几秒后即可生成总结'
          : importingAudio
          ? '正在导入音频文件，完成后可生成总结'
          : retranscribingSessionId
            ? '正在重新转写，完成后可生成总结'
            : isBusyAny
              ? '正在生成总结，请稍候'
              : aiDisplay.status === 'disabled'
                ? 'Model 总开关已停用，请先在「服务配置 → 大模型」开启'
                : !hasHttpModel
                  ? '请先在「服务配置 → 大模型」配置可用的 API 或本地 Model'
                  : undefined;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 sm:gap-4 h-full min-h-0 overflow-y-auto lg:overflow-hidden">
      {/* 左侧会话框：宽屏常驻，窄屏/手机默认折叠为单行切换条以释放总结阅读区 */}
      <div className="lg:col-span-4 vk-card p-3 sm:p-4 flex flex-col min-h-0 lg:max-h-none">
        <div className="flex items-center justify-between gap-2 lg:mb-3">
          <button
            type="button"
            onClick={() => setMobileSessionsOpen((v) => !v)}
            className="lg:pointer-events-none flex items-center gap-2 min-w-0 text-left flex-1"
            aria-expanded={mobileSessionsOpen}
          >
            <h2 className="vk-section-title text-sm sm:text-base shrink-0">录音会话</h2>
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0"
              style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
            >
              {sessions.length} 条
            </span>
            {activeSession && (
              <span
                className="lg:hidden text-xs truncate min-w-0"
                style={{ color: 'var(--vk-text-secondary)' }}
              >
                · {activeSession.title}
              </span>
            )}
            <ChevronDown
              className={`lg:hidden w-4 h-4 shrink-0 ml-auto transition-transform ${
                mobileSessionsOpen ? 'rotate-180' : ''
              }`}
              style={{ color: 'var(--vk-text-tertiary)' }}
            />
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('templates')}
            className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium border shrink-0"
            style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
          >
            <LayoutTemplate className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">模板管理</span>
            <span className="sm:hidden">模板</span>
          </button>
        </div>

        <div
          className={`${
            mobileSessionsOpen || sessions.length === 0 ? 'flex mt-3' : 'hidden'
          } lg:flex lg:mt-0 flex-col flex-1 min-h-0 max-h-[34vh] lg:max-h-none`}
        >

        {/* 正在执行总结的实时状态条 */}
        {summarizingSessionId && (
          <motion.button
            type="button"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={APPLE_SPRING_CRISP}
            onClick={() => setActiveSessionId(summarizingSessionId)}
            className="vk-pressable mb-3 p-3 rounded-xl border text-left space-y-1 w-full"
            style={{
              borderColor: 'var(--vk-indigo)',
              background: 'var(--vk-indigo-soft)',
            }}
          >
            <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--vk-indigo)' }}>
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span>正在执行总结</span>
            </div>
            <div
              className="text-xs font-medium truncate"
              title={summarizingSession?.title ?? summarizingSessionId}
            >
              {summarizingSession?.title ?? summarizingSessionId}
            </div>
            <div className="text-[11px] truncate" style={{ color: 'var(--vk-text-secondary)' }}>
              模板：{summarizingTemplate?.name ?? '默认模板'} · 目标语言：
              {getLanguageOption(summarizingTargetLanguage ?? targetLanguage).name}
              {summarizingWebSearch ? ' · 联网校对中' : ''}
            </div>
          </motion.button>
        )}

        <label className="vk-search-box flex items-center gap-2 px-3 py-1.5 text-xs mb-3">
          <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-text-tertiary)' }} />
          <input
            type="search"
            value={sessionSearch}
            onChange={(e) => setSessionSearch(e.target.value)}
            placeholder="搜索标题或模板…"
            className="w-full bg-transparent outline-none"
          />
        </label>

        <div className="flex-1 overflow-y-auto space-y-2 pr-1">
          {filteredSessions.length === 0 ? (
            <div className="text-center py-8 text-xs space-y-2" style={{ color: 'var(--vk-text-tertiary)' }}>
              <div>{sessions.length === 0 ? '暂无录音，请先在「录音」开始录制。' : '未找到匹配的录音会话'}</div>
              {sessions.length === 0 && (
                <button
                  type="button"
                  onClick={() => setActiveTab('studio')}
                  className="vk-pressable px-3 py-1 rounded-xl text-xs font-semibold text-white"
                  style={{ background: 'var(--vk-accent)' }}
                >
                  前往录音
                </button>
              )}
            </div>
          ) : (
            filteredSessions.map((session) => {
              const selected = session.id === activeSession?.id;
              const isRunningThis = summarizingSessionId === session.id;
              const isRecordingThis =
                recordingStatus !== 'idle' && recordingSessionId === session.id;
              const usedTpl = session.summaryMarkdown
                ? session.summaryTemplateName ||
                  (session.summaryTemplateId
                    ? templates.find((t) => t.id === session.summaryTemplateId)?.name
                    : undefined) ||
                  '已总结'
                : undefined;

              return (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => {
                    setActiveSessionId(session.id);
                    setMobileSessionsOpen(false);
                  }}
                  className="vk-pressable w-full text-left p-3 rounded-xl border transition-colors"
                  style={{
                    borderColor: selected ? 'var(--vk-accent)' : 'var(--vk-border)',
                    background: selected ? 'var(--vk-accent-soft)' : 'transparent',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold truncate" title={session.title}>
                      {session.title}
                    </span>
                    {isRunningThis ? (
                      <span
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                        style={{ background: 'var(--vk-indigo-soft)', color: 'var(--vk-indigo)' }}
                      >
                        <Loader2 className="w-2.5 h-2.5 animate-spin" />
                        总结中
                      </span>
                    ) : isRecordingThis ? (
                      <span
                        className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                        style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
                      >
                        录制中
                      </span>
                    ) : usedTpl ? (
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium shrink-0 max-w-[120px] truncate"
                        style={{ background: 'var(--vk-indigo-soft)', color: 'var(--vk-indigo)' }}
                        title={`使用模板：${usedTpl}`}
                      >
                        <LayoutTemplate className="w-2.5 h-2.5 shrink-0" />
                        <span className="truncate">{usedTpl}</span>
                      </span>
                    ) : (
                      <span
                        className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                        style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-tertiary)' }}
                      >
                        未总结
                      </span>
                    )}
                  </div>
                  <div
                    className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] mt-1"
                    style={{ color: 'var(--vk-text-secondary)' }}
                  >
                    <span className="inline-flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      {formatTimestamp(session.durationMs)}
                    </span>
                    <span>{session.segments.length} 条转写</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
        </div>
      </div>

      {/* 右侧总结操作与预览区 */}
      <div className="lg:col-span-8 vk-card p-3.5 sm:p-5 flex flex-col min-h-0">
        <div
          className="flex flex-col gap-3 pb-4 mb-4 border-b"
          style={{ borderColor: 'var(--vk-border)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2
                  className="vk-section-title text-base truncate"
                  title={activeSession ? activeSession.title : undefined}
                >
                  {activeSession ? activeSession.title : '尚未选择录音'}
                </h2>
                {activeSession?.summaryMarkdown && (
                  <span
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium"
                    style={{ background: 'var(--vk-indigo-soft)', color: 'var(--vk-indigo)' }}
                  >
                    <LayoutTemplate className="w-3 h-3" />
                    {activeSession.summaryTemplateName ||
                      (activeSession.summaryTemplateId
                        ? templates.find((t) => t.id === activeSession.summaryTemplateId)?.name
                        : undefined) ||
                      '已总结'}
                  </span>
                )}
                {activeSession?.summaryWebSearchUsed && (
                  <span
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium"
                    style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
                  >
                    <Globe className="w-3 h-3" />
                    已联网校对（
                    {activeSession.summaryWebSearchMode === 'external' ? '外置检索' : '原生联网'}
                    {activeSession.summaryCitations?.length
                      ? ` · ${activeSession.summaryCitations.length} 条来源`
                      : ''}
                    ）
                  </span>
                )}
                {isCurrentSummarizing && (
                  <span
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold"
                    style={{ background: 'var(--vk-indigo-soft)', color: 'var(--vk-indigo)' }}
                  >
                    <Loader2 className="w-3 h-3 animate-spin" />
                    正在总结当前录音
                  </span>
                )}
              </div>
              <p className="text-xs mt-1 flex flex-wrap items-center gap-x-2 gap-y-1" style={{ color: 'var(--vk-text-secondary)' }}>
                {aiDisplay.status === 'disabled' ? (
                  <span className="inline-flex items-center gap-1">
                    <FileText className="w-3.5 h-3.5" style={{ color: 'var(--vk-orange)' }} />
                    大模型总开关已停用，请前往「服务配置 → 大模型」开启
                  </span>
                ) : !caps.aiReady ? (
                  <span className="inline-flex items-center gap-1">
                    <FileText className="w-3.5 h-3.5" style={{ color: 'var(--vk-text-tertiary)' }} />
                    尚未配置大模型，请前往「服务配置 → 大模型」完成设置
                  </span>
                ) : isMcpOnly ? (
                  <span className="inline-flex items-center gap-1">
                    <FileText className="w-3.5 h-3.5" style={{ color: 'var(--vk-indigo)' }} />
                    当前仅启用 MCP 联动，请前往「Agent 联动」生成并写回总结
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1">
                    <FileText className="w-3.5 h-3.5" style={{ color: 'var(--vk-accent)' }} />
                    将基于转写稿调用 {aiDisplay.name} 总结
                  </span>
                )}
                {activeUsedTemplateName && (
                  <span>
                    · 当前结果模板：{activeUsedTemplateName}
                    {activeSession?.summaryTargetLanguage
                      ? `（${getLanguageOption(activeSession.summaryTargetLanguage).name}）`
                      : ''}
                  </span>
                )}
              </p>
            </div>

            <div className="grid grid-cols-3 sm:flex items-center gap-1.5 sm:gap-2 w-full sm:w-auto shrink-0">
              <button
                type="button"
                disabled={!activeSession?.summaryMarkdown}
                onClick={() => {
                  if (!activeSession?.summaryMarkdown) return;
                  void navigator.clipboard
                    .writeText(activeSession.summaryMarkdown)
                    .then(() => {
                      setCopiedSummary(true);
                      setTimeout(() => setCopiedSummary(false), 1800);
                    })
                    .catch(() => {});
                }}
                className="vk-pressable px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center justify-center gap-1 sm:gap-1.5 disabled:opacity-40 whitespace-nowrap"
                style={{ borderColor: 'var(--vk-border)' }}
              >
                {copiedSummary ? (
                  <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-green)' }} />
                ) : (
                  <Copy className="w-3.5 h-3.5 shrink-0" />
                )}
                {copiedSummary ? '已复制' : '复制'}
              </button>

              <button
                type="button"
                disabled={!activeSession?.summaryMarkdown}
                onClick={() => {
                  if (!activeSession?.summaryMarkdown) return;
                  void exportSessionSummaryHtml(activeSession, bridge).catch((err) => {
                    setLocalError(err instanceof Error ? err.message : '导出图文 HTML 失败');
                  });
                }}
                className="vk-pressable px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-semibold border inline-flex items-center justify-center gap-1 sm:gap-1.5 disabled:opacity-40 whitespace-nowrap"
                style={{ borderColor: 'var(--vk-indigo)', color: 'var(--vk-indigo)' }}
                title="导出内嵌 Base64 关键帧截图的独立 HTML 报告（可直接浏览器演示或粘贴至邮件）"
              >
                <FileDown className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                <span className="sm:hidden">图文 HTML</span>
                <span className="hidden sm:inline">导出图文 HTML</span>
              </button>

              <button
                type="button"
                disabled={!activeSession?.summaryMarkdown}
                onClick={() => {
                  if (!activeSession) return;
                  void exportSessionSummaryPdf(activeSession, bridge).catch((err) => {
                    setLocalError(err instanceof Error ? err.message : '导出 PDF 失败');
                  });
                }}
                className="vk-pressable px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-semibold border inline-flex items-center justify-center gap-1 sm:gap-1.5 disabled:opacity-40 whitespace-nowrap"
                style={{ borderColor: 'var(--vk-border)' }}
              >
                <FileDown className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                <span className="sm:hidden">PDF</span>
                <span className="hidden sm:inline">导出 PDF</span>
              </button>
            </div>
          </div>

          {/* 控制栏：目标语言选择框 + 模板选择框 + 生成 / 重新总结按钮 */}
          <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2 sm:gap-2.5">
            <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 sm:gap-2.5 w-full sm:w-auto">
              <label
                className="inline-flex items-center justify-between sm:justify-start gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs min-w-0"
                style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
              >
                <span className="inline-flex items-center gap-1 shrink-0">
                  <Languages className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-accent)' }} />
                  <span className="shrink-0" style={{ color: 'var(--vk-text-secondary)' }}>
                    <span className="sm:hidden">语言</span>
                    <span className="hidden sm:inline">目标语言</span>
                  </span>
                </span>
                <AppleSelect
                  ariaLabel="总结目标语言"
                  variant="embedded"
                  disabled={isBusyAny}
                  value={targetLanguage}
                  className="min-w-0 flex-1 sm:flex-none sm:w-[92px]"
                  options={SUPPORTED_LANGUAGES.map((lang) => ({
                    value: lang.code,
                    label: lang.name,
                  }))}
                  onChange={(val) => {
                    if (isBusyAny) return;
                    const nextLang = val as SupportedLanguageCode;
                    setTargetLanguage(nextLang);
                    updateSettings({ summaryTargetLanguage: nextLang });
                  }}
                />
              </label>

              <div
                onClick={() => {
                  if (!isBusyAny) setEnableWebSearch(!enableWebSearch);
                }}
                className={`inline-flex items-center justify-center sm:justify-start gap-2 px-2.5 py-1.5 rounded-xl border text-xs select-none transition-colors ${
                  isBusyAny ? 'opacity-45 cursor-not-allowed' : 'cursor-pointer'
                }`}
                style={{
                  borderColor: enableWebSearch ? 'var(--vk-accent)' : 'var(--vk-border)',
                  background: enableWebSearch ? 'var(--vk-accent-soft)' : 'transparent',
                }}
                title={
                  isBusyAny
                    ? '总结中暂不可修改'
                    : '自动联网核对专有名词并附官方参考链接'
                }
              >
                <AppleSwitch
                  size="sm"
                  disabled={isBusyAny}
                  ariaLabel="联网搜索"
                  checked={enableWebSearch}
                  onChange={setEnableWebSearch}
                />
                <Globe className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-accent)' }} />
                <span className="whitespace-nowrap">联网搜索</span>
              </div>
            </div>

            {/* 重新总结 / 生成 AI 总结按钮及紧邻模板选择框 */}
            <div className="flex items-center gap-2 w-full sm:w-auto">
              <div
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs flex-1 min-w-0 sm:flex-none"
                style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
              >
                <LayoutTemplate className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-text-secondary)' }} />
                <span className="shrink-0" style={{ color: 'var(--vk-text-secondary)' }}>模板</span>
                <AppleSelect
                  ariaLabel="总结模板选择"
                  variant="embedded"
                  value={activeTemplate?.id ?? ''}
                  disabled={templates.length === 0 || isBusyAny}
                  placeholder="暂无模板"
                  options={templates.map((tpl) => ({ value: tpl.id, label: tpl.name }))}
                  onChange={setSelectedTemplateId}
                  className="flex-1 min-w-0 sm:flex-none sm:w-[152px]"
                />
              </div>

              {isMcpOnly && bridge.isDesktop ? (
                <button
                  type="button"
                  onClick={() => {
                    setSettingsSubTab('mcp');
                    setActiveTab('settings');
                  }}
                  className="vk-pressable px-3.5 sm:px-4 py-2 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  style={{ background: 'var(--vk-indigo)' }}
                >
                  <Sparkles className="w-4 h-4" />
                  前往 Agent 联动
                </button>
              ) : (
                <button
                  type="button"
                  disabled={
                    !activeSession ||
                    !activeTemplate ||
                    isBusyAny ||
                    !hasHttpModel ||
                    recordingStatus !== 'idle' ||
                    isFinalizingCurrent ||
                    importingAudio ||
                    Boolean(retranscribingSessionId)
                  }
                  title={generateDisabledReason}
                  onClick={() => void handleGenerate()}
                  className="vk-pressable px-3.5 sm:px-4 py-2 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1.5 disabled:opacity-45 whitespace-nowrap shrink-0"
                  style={{ background: 'var(--vk-accent)' }}
                >
                  {isCurrentSummarizing ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : activeSession?.summaryMarkdown ? (
                    <RefreshCw className="w-3.5 h-3.5" />
                  ) : (
                    <Sparkles className="w-4 h-4" />
                  )}
                  {recordingStatus !== 'idle'
                    ? '停止录音后可总结'
                    : isFinalizingCurrent
                      ? '收尾翻译中…'
                      : importingAudio
                      ? '导入中…'
                      : retranscribingSessionId
                        ? '转写中…'
                        : isCurrentSummarizing
                          ? '正在总结…'
                          : activeSession?.summaryMarkdown
                            ? '重新总结'
                            : '生成 AI 总结'}
                </button>
              )}
            </div>
          </div>

          {enableWebSearch && (
            <div
              className="px-3 py-2 rounded-xl text-[11px] flex flex-wrap items-center justify-between gap-2"
              style={{
                background: webSearchAvailable ? 'var(--vk-accent-soft)' : 'var(--vk-orange-soft)',
                color: webSearchAvailable ? 'var(--vk-accent)' : 'var(--vk-orange)',
              }}
            >
              <span>
                {!webSearchAvailable
                  ? `当前尚未就绪可用的联网搜索方式（主用 Model ${aiDisplay.name} 未支持原生联网且未配置外置搜索）。`
                  : headSearch?.baseType === LLM_NATIVE_SEARCH_ID
                    ? `联网模式：将优先通过 Model 原生联网校对${searchChain.length > 1 ? `（Fallback 备选 ${searchChain.length - 1} 个）` : ''}（会向外联网检索核对术语，机密会议请谨慎开启）。`
                    : `联网模式：将由 Model 提取关键词后发送至外置搜索引擎（${primarySearchName}）检索核查；涉及机密/敏感会议请关闭。`}
              </span>
              {!webSearchAvailable && (
                <button
                  type="button"
                  onClick={() => {
                    setSettingsSubTab('search');
                    setActiveTab('settings');
                  }}
                  className="underline font-semibold"
                >
                  前往配置联网搜索
                </button>
              )}
            </div>
          )}
        </div>

        {displayError && (
          <div
            className="mb-3 px-3.5 py-2.5 rounded-xl text-xs flex items-center justify-between gap-2"
            style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
          >
            <span>{displayError}</span>
            <button
              type="button"
              aria-label="关闭错误提示"
              onClick={() => {
                setLocalError(null);
                setSummarizingState({
                  sessionId: useRuntimeStore.getState().summarizingSessionId,
                  error: null,
                });
              }}
              className="vk-pressable p-0.5 rounded-md hover:opacity-75 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto pr-2">
          {!activeSession ? (
            <div
              className="h-full flex flex-col items-center justify-center gap-3 text-sm"
              style={{ color: 'var(--vk-text-tertiary)' }}
            >
              <span>请先在「录音」录制一段音频，或在左侧会话列表中选择历史录音。</span>
              <button
                type="button"
                onClick={() => setActiveTab('studio')}
                className="vk-pressable px-4 py-1.5 rounded-xl text-xs font-semibold text-white"
                style={{ background: 'var(--vk-accent)' }}
              >
                前往录音开始录制
              </button>
            </div>
          ) : !activeSession.summaryMarkdown ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto">
              <p className="text-sm font-medium mb-1">
                {isCurrentSummarizing ? '正在生成 AI 总结…' : '尚未生成 AI 总结'}
              </p>
              <p className="text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
                {isCurrentSummarizing
                  ? `正在使用「${summarizingTemplate?.name ?? activeTemplate?.name ?? ''}」生成${getLanguageOption(summarizingTargetLanguage ?? targetLanguage).name}总结，可自由浏览其他历史会话。`
                  : isMcpOnly
                    ? '当前仅启用了 MCP 联动，请在「Agent 联动」页使用 /voice-kitchen 协同并写回总结。'
                    : !activeTemplate
                      ? '当前没有可用模板，请先前往「模板管理」新建或恢复默认模板。'
                      : aiDisplay.status === 'disabled'
                        ? '大模型总开关已停用，请先前往「服务配置 → 大模型」开启。'
                        : hasHttpModel
                          ? '在上方选择目标语言与模板后，点击「生成 AI 总结」即可。'
                          : '尚未配置大模型服务，请前往「服务配置 → 大模型」填写 API Key 或选择可用模型。'}
              </p>
            </div>
          ) : (
            <article
              className="vk-prose max-w-none"
              onClick={(e) => {
                const anchor = (e.target as HTMLElement | null)?.closest('a');
                const href = anchor?.getAttribute('href');
                if (href && /^https?:\/\//i.test(href) && bridge.isDesktop) {
                  e.preventDefault();
                  void bridge.openExternalUrl(href);
                }
              }}
              dangerouslySetInnerHTML={{
                __html: renderedSummaryHtml,
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
