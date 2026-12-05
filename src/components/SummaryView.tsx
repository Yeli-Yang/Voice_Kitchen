import { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import {
  AudioLines,
  Check,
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
} from 'lucide-react';
import { supportsNativeWebSearch } from '../config/ai-providers';
import { getLanguageOption, SUPPORTED_LANGUAGES } from '../config/languages';
import {
  getEffectiveAiChain,
  getEffectiveSearchChain,
  resolvePrimaryAiDisplay,
} from '../services/provider-registry';
import { exportSummaryToPdf } from '../services/export/pdf-export';
import { formatTimestamp } from '../utils/time';
import { getPlatformBridge } from '../services/platform';
import { renderSafeMarkdown } from '../services/security/sanitize';
import { extractTitleFromSummary, runSessionSummary } from '../services/summary-controller';
import { evaluateStoreCapabilities, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import type { SupportedLanguageCode } from '../types/domain';
import { APPLE_SPRING_CRISP, MultimodalBadge } from './SpringPrimitives';

export function SummaryView() {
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
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const setActiveSessionId = useAppStore((s) => s.setActiveSessionId);
  const templates = useAppStore((s) => s.templates);
  const selectedTemplateId = useAppStore((s) => s.selectedTemplateId);
  const setSelectedTemplateId = useAppStore((s) => s.setSelectedTemplateId);
  const settings = useAppStore((s) => s.settings);
  const settingsWebSearch = settings.webSearch;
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
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const recordingSessionId = useRuntimeStore((s) => s.recordingSessionId);
  const bridge = getPlatformBridge();

  const [sessionSearch, setSessionSearch] = useState('');
  const [preferMultimodal, setPreferMultimodal] = useState(true);
  const [enableWebSearch, setEnableWebSearch] = useState(false);
  const [targetLanguage, setTargetLanguage] = useState<SupportedLanguageCode>(
    summaryTargetLanguage ?? 'zh-CN',
  );
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const activeSession =
    sessions.find((s) => s.id === activeSessionId) ?? sessions[0];
  const activeTemplate =
    templates.find((t) => t.id === selectedTemplateId) ?? templates[0];

  const providerSlice = {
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
  };
  const caps = evaluateStoreCapabilities(providerSlice, bridge.isDesktop);
  const aiChain = getEffectiveAiChain(providerSlice, bridge.isDesktop);
  const primaryAiEntry = aiChain[0];
  const aiDisplay = resolvePrimaryAiDisplay(providerSlice, bridge.isDesktop);
  const isMcpMode = primaryAiEntry?.baseId === 'claude-code-mcp';

  const willUseAudioMultimodal = caps.aiMultimodal && preferMultimodal;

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
  }, [activeSession?.id]);

  // 桌面端处于 MCP 模式时，定期轮询磁盘捕获停录后 Agent 写回的 summary.md / summaryMarkdown
  useEffect(() => {
    if (!bridge.isDesktop || !activeSession?.id) return;
    const syncOnce = () => {
      void bridge.readSessionSummary(activeSession.id).then((synced) => {
        if (synced?.summaryMarkdown && synced.summaryMarkdown !== activeSession.summaryMarkdown) {
          const tplId = synced.summaryTemplateId || 'general-meeting';
          const tplName = templates.find((t) => t.id === tplId)?.name;
          updateSessionSummary(
            activeSession.id,
            synced.summaryMarkdown,
            tplId,
            'mcp-agent',
            undefined,
            {
              templateName: tplName,
              autoTitle: extractTitleFromSummary(synced.summaryMarkdown) ?? undefined,
            },
          );
        }
      });
    };
    syncOnce();
    if (!isMcpMode) return;
    const timer = setInterval(syncOnce, 3000);
    return () => clearInterval(timer);
  }, [bridge, isMcpMode, activeSession?.id, activeSession?.summaryMarkdown, updateSessionSummary]);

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
        preferMultimodal: willUseAudioMultimodal,
        enableWebSearch,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '生成总结失败');
    }
  };

  const webSearchSettings = settingsWebSearch;
  const nativeSearchCap = supportsNativeWebSearch(
    primaryAiEntry?.baseId ?? activeAiId,
    primaryAiEntry?.config.model ?? aiConfigs[activeAiId]?.model,
  );
  const searchChain = getEffectiveSearchChain(providerSlice);
  const externalSearchReady = searchChain.length > 0;
  const primarySearchName =
    searchChain.length > 0
      ? `${searchChain[0].name}${searchChain.length > 1 ? ` +${searchChain.length - 1}` : ''}`
      : '外置搜索引擎';
  const willUseExternal =
    webSearchSettings?.mode === 'external-only' ||
    (webSearchSettings?.mode !== 'native-only' && !nativeSearchCap.supported);
  const webSearchAvailable =
    webSearchSettings?.mode === 'external-only'
      ? externalSearchReady
      : webSearchSettings?.mode === 'native-only'
        ? nativeSearchCap.supported
        : nativeSearchCap.supported || externalSearchReady;

  const activeUsedTemplateName = activeSession?.summaryTemplateId
    ? templates.find((t) => t.id === activeSession.summaryTemplateId)?.name ??
      activeSession.summaryTemplateId
    : null;
  const displayError = localError || summarizingError;
  const renderedSummaryHtml = useMemo(
    () => (activeSession?.summaryMarkdown ? renderSafeMarkdown(activeSession.summaryMarkdown) : ''),
    [activeSession?.summaryMarkdown],
  );

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 h-full min-h-0">
      {/* 左侧会话框：当前正在执行总结的录音 + 全部历史会话 */}
      <div className="lg:col-span-4 vk-card p-4 flex flex-col min-h-0">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <h2 className="vk-section-title text-base">录音会话</h2>
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-medium"
              style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
            >
              {sessions.length} 条
            </span>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('templates')}
            className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium border"
            style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
          >
            <LayoutTemplate className="w-3.5 h-3.5" />
            模板管理
          </button>
        </div>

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
            <div className="text-xs font-medium truncate">
              {summarizingSession?.title ?? summarizingSessionId}
            </div>
            <div className="text-[11px] truncate" style={{ color: 'var(--vk-text-secondary)' }}>
              模板：{summarizingTemplate?.name ?? '默认模板'} · 目标语言：
              {getLanguageOption(summarizingTargetLanguage ?? targetLanguage).name}
              {summarizingWebSearch ? ' · 联网校对中' : ''}
            </div>
          </motion.button>
        )}

        <label
          className="flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs mb-3"
          style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
        >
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
              <div>{sessions.length === 0 ? '暂无录音，请先在「录音室」开始录制。' : '未找到匹配的录音会话'}</div>
              {sessions.length === 0 && (
                <button
                  type="button"
                  onClick={() => setActiveTab('studio')}
                  className="vk-pressable px-3 py-1 rounded-xl text-xs font-semibold text-white"
                  style={{ background: 'var(--vk-accent)' }}
                >
                  前往录音室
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
                  onClick={() => setActiveSessionId(session.id)}
                  className="vk-pressable w-full text-left p-3 rounded-xl border transition-colors"
                  style={{
                    borderColor: selected ? 'var(--vk-accent)' : 'var(--vk-border)',
                    background: selected ? 'var(--vk-accent-soft)' : 'transparent',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold truncate">{session.title}</span>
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
                    <span>{session.segments.length} 条字幕</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* 右侧总结操作与预览区 */}
      <div className="lg:col-span-8 vk-card p-5 flex flex-col min-h-0">
        <div
          className="flex flex-col gap-3 pb-4 mb-4 border-b"
          style={{ borderColor: 'var(--vk-border)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="vk-section-title text-base truncate">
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
                {caps.aiMultimodal && <MultimodalBadge />}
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
                {willUseAudioMultimodal ? (
                  <span className="inline-flex items-center gap-1">
                    <AudioLines className="w-3.5 h-3.5" style={{ color: 'var(--vk-indigo)' }} />
                    将向 {aiDisplay.name} 直传 16kHz 单声道 WAV 音频（建议 ≤9 分钟）
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1">
                    <FileText className="w-3.5 h-3.5" style={{ color: 'var(--vk-accent)' }} />
                    将基于 STT 转写文本调用 {aiDisplay.name} 总结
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

            <div className="flex items-center gap-2">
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
                className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1.5 disabled:opacity-40"
                style={{ borderColor: 'var(--vk-border)' }}
              >
                {copiedSummary ? (
                  <Check className="w-3.5 h-3.5" style={{ color: 'var(--vk-green)' }} />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {copiedSummary ? '已复制' : '复制'}
              </button>

              <button
                type="button"
                disabled={!activeSession?.summaryMarkdown}
                onClick={() => activeSession && exportSummaryToPdf(activeSession)}
                className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-semibold border inline-flex items-center gap-1.5 disabled:opacity-40"
                style={{ borderColor: 'var(--vk-border)' }}
              >
                <FileDown className="w-4 h-4" />
                导出 PDF
              </button>
            </div>
          </div>

          {/* 控制栏：目标语言选择框 + 模板选择框 + 生成 / 重新总结按钮 */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <label
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs"
                style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
              >
                <Languages className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-accent)' }} />
                <span style={{ color: 'var(--vk-text-secondary)' }}>目标语言</span>
                <select
                  aria-label="总结目标语言"
                  value={targetLanguage}
                  onChange={(e) => {
                    const nextLang = e.target.value as SupportedLanguageCode;
                    setTargetLanguage(nextLang);
                    updateSettings({ summaryTargetLanguage: nextLang });
                  }}
                  className="bg-transparent font-medium outline-none cursor-pointer"
                >
                  {SUPPORTED_LANGUAGES.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.name}
                    </option>
                  ))}
                </select>
              </label>

              {caps.aiMultimodal && (
                <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={preferMultimodal}
                    onChange={(e) => setPreferMultimodal(e.target.checked)}
                  />
                  音频直传 (≤9min)
                </label>
              )}

              <label
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs cursor-pointer"
                style={{
                  borderColor: enableWebSearch ? 'var(--vk-accent)' : 'var(--vk-border)',
                  background: enableWebSearch ? 'var(--vk-accent-soft)' : 'transparent',
                }}
                title="开启后将结合网络资料纠正专有名词与错误码并补充官方文档依据"
              >
                <input
                  type="checkbox"
                  checked={enableWebSearch}
                  onChange={(e) => setEnableWebSearch(e.target.checked)}
                />
                <Globe className="w-3.5 h-3.5" style={{ color: 'var(--vk-accent)' }} />
                <span>联网纠错与补充</span>
              </label>
            </div>

            {/* 重新总结 / 生成 AI 总结按钮及紧邻模板选择框 */}
            <div className="flex flex-wrap items-center gap-2">
              <div
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs"
                style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
              >
                <LayoutTemplate className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-text-secondary)' }} />
                <span style={{ color: 'var(--vk-text-secondary)' }}>模板</span>
                <select
                  aria-label="总结模板选择"
                  value={activeTemplate?.id ?? ''}
                  disabled={templates.length === 0}
                  onChange={(e) => setSelectedTemplateId(e.target.value)}
                  className="bg-transparent font-medium outline-none cursor-pointer max-w-[180px]"
                >
                  {templates.length === 0 ? (
                    <option value="">暂无模板</option>
                  ) : (
                    templates.map((tpl) => (
                      <option key={tpl.id} value={tpl.id}>
                        {tpl.name}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <button
                type="button"
                disabled={!activeSession || !activeTemplate || isBusyAny || !caps.aiReady}
                onClick={() => void handleGenerate()}
                className="vk-pressable px-4 py-2 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1.5 disabled:opacity-45"
                style={{ background: 'var(--vk-accent)' }}
              >
                {isCurrentSummarizing ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : activeSession?.summaryMarkdown ? (
                  <RefreshCw className="w-3.5 h-3.5" />
                ) : (
                  <Sparkles className="w-4 h-4" />
                )}
                {isCurrentSummarizing
                  ? '正在总结…'
                  : activeSession?.summaryMarkdown
                    ? '重新总结'
                    : '生成 AI 总结'}
              </button>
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
                  ? `当前（${aiDisplay.name}）未就绪可用的联网途径：${nativeSearchCap.label}。`
                  : willUseExternal
                    ? `联网模式：将由 AI 提取关键词后发送至外置搜索引擎（${primarySearchName}）检索核查；涉及机密/敏感会议请关闭。`
                    : `联网模式：将通过 ${nativeSearchCap.label} 联网校对并附带参考来源（会向外联网检索核对术语，机密会议请谨慎开启）。`}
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
                  前往配置外置搜索
                </button>
              )}
            </div>
          )}
        </div>

        {displayError && (
          <div
            className="mb-3 px-3.5 py-2.5 rounded-xl text-xs"
            style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
          >
            {displayError}
          </div>
        )}

        <div className="flex-1 overflow-y-auto pr-2">
          {!activeSession ? (
            <div
              className="h-full flex flex-col items-center justify-center gap-3 text-sm"
              style={{ color: 'var(--vk-text-tertiary)' }}
            >
              <span>请先在「录音室」录制一段音频，或在左侧会话列表中选择历史录音。</span>
              <button
                type="button"
                onClick={() => setActiveTab('studio')}
                className="vk-pressable px-4 py-1.5 rounded-xl text-xs font-semibold text-white"
                style={{ background: 'var(--vk-accent)' }}
              >
                前往录音室开始录制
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
                  : caps.claudeMcpEnabled
                    ? '当前选择的是 Claude Code / MCP 联动模式，请在「Agent 联动」页使用 /voice-summary 写回总结。'
                    : !activeTemplate
                      ? '当前没有可用模板，请先前往「模板管理」新建或恢复默认模板。'
                      : caps.aiReady
                        ? '在上方选择目标语言与模板后，点击「生成 AI 总结」即可。'
                        : '尚未配置 AI 服务，请前往「服务与配置」页面填写 API Key 或选择可用模型。'}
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
