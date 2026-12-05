import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  Check,
  Cpu,
  Sparkles,
  Sliders,
  PlayCircle,
  Save,
  RefreshCw,
  AudioLines,
  Globe,
} from 'lucide-react';
import {
  AI_PROVIDERS,
  getAiProviderMeta,
  resolveAiAudioMultimodal,
  resolveAiAudioMultimodalDetail,
  supportsNativeWebSearch,
} from '../config/ai-providers';
import { STT_PROVIDERS, getSttProviderMeta } from '../config/stt-providers';
import { runAiTextCompletion, testWebSearchConnection } from '../services/ai/ai-client';
import {
  fetchProviderModels,
  inspectOllamaModelAudioSupport,
  probeModelAudioMultimodal,
} from '../services/ai/model-discovery';
import {
  EXTERNAL_SEARCH_PROVIDERS,
  getExternalSearchProviderMeta,
} from '../services/ai/web-search';
import { testSttConnection } from '../services/stt';
import { normalizeAzureEndpoint } from '../services/stt/azure';
import { fetchSttProviderModels } from '../services/stt/model-discovery';
import {
  applyOneClickUpdate,
  checkForAppUpdate,
  getCurrentAppVersion,
  type UpdateInfo,
  type UpdateProgress,
} from '../services/updater';
import { getPlatformBridge } from '../services/platform';
import { DEFAULT_WEB_SEARCH_SETTINGS, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import type {
  AiProviderConfig,
  ExternalSearchProviderId,
  SttProviderConfig,
  SystemSettings,
  WebSearchMode,
  WebSearchSettings,
} from '../types/domain';
import { APPLE_SPRING_CRISP, FreeBadge, MultimodalBadge } from './SpringPrimitives';

export function SettingsView() {
  const sttEnabled = useAppStore((s) => s.sttEnabled);
  const setSttEnabled = useAppStore((s) => s.setSttEnabled);
  const activeSttId = useAppStore((s) => s.activeSttId);
  const setActiveSttId = useAppStore((s) => s.setActiveSttId);
  const activeSttConfig = useAppStore((s) => s.sttConfigs[s.activeSttId]);
  const updateSttConfig = useAppStore((s) => s.updateSttConfig);

  const aiEnabled = useAppStore((s) => s.aiEnabled);
  const setAiEnabled = useAppStore((s) => s.setAiEnabled);
  const activeAiId = useAppStore((s) => s.activeAiId);
  const setActiveAiId = useAppStore((s) => s.setActiveAiId);
  const aiConfigs = useAppStore((s) => s.aiConfigs);
  const activeAiConfig = useAppStore((s) => s.aiConfigs[s.activeAiId]);
  const updateAiConfig = useAppStore((s) => s.updateAiConfig);

  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const settingsSubTab = useAppStore((s) => s.settingsSubTab);
  const setSettingsSubTab = useAppStore((s) => s.setSettingsSubTab);
  const setActiveTab = useAppStore((s) => s.setActiveTab);

  const store = {
    sttEnabled,
    setSttEnabled,
    activeSttId,
    setActiveSttId,
    updateSttConfig,
    aiEnabled,
    setAiEnabled,
    activeAiId,
    setActiveAiId,
    aiConfigs,
    updateAiConfig,
    settings,
    updateSettings,
    setActiveTab,
  };
  const bridge = getPlatformBridge();
  const subTab = settingsSubTab;
  const setSubTab = setSettingsSubTab;
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchingSttModels, setFetchingSttModels] = useState(false);
  const [probingAudio, setProbingAudio] = useState(false);
  const [modelNotice, setModelNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [sttModelNotice, setSttModelNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingWebSearch, setTestingWebSearch] = useState(false);
  const [webSearchTestResult, setWebSearchTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [sttTestResult, setSttTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingStt, setTestingStt] = useState(false);
  const [savedNotice, setSavedNotice] = useState<'stt' | 'ai' | 'webSearch' | 'system' | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [manualUpdateInfo, setManualUpdateInfo] = useState<UpdateInfo | null>(null);
  const [manualUpdateMsg, setManualUpdateMsg] = useState<string | null>(null);
  const [applyingManualUpdate, setApplyingManualUpdate] = useState(false);
  const [manualUpdateProgress, setManualUpdateProgress] = useState<UpdateProgress | null>(null);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);

  const visibleSttProviders = bridge.isDesktop
    ? STT_PROVIDERS
    : STT_PROVIDERS.filter((p) => p.id !== 'local-whisper' && p.id !== 'local-command');

  const visibleAiProviders = bridge.isDesktop
    ? AI_PROVIDERS
    : AI_PROVIDERS.filter((p) => p.id !== 'claude-code-mcp');

  useEffect(() => {
    if (!bridge.isDesktop && subTab === 'system') {
      setSubTab('stt');
    }
    if (!bridge.isDesktop && (store.activeSttId === 'local-whisper' || store.activeSttId === 'local-command')) {
      store.setActiveSttId('azure-china');
    }
    if (!bridge.isDesktop && activeAiId === 'claude-code-mcp') {
      setActiveAiId('gemini');
    }
  }, [bridge.isDesktop, subTab, setSubTab, activeSttId, setActiveSttId, activeAiId, setActiveAiId]);

  const activeSttMeta = getSttProviderMeta(store.activeSttId);

  const activeAiMeta = getAiProviderMeta(store.activeAiId);

  const [sttDraft, setSttDraft] = useState<SttProviderConfig>(activeSttConfig);
  const [liveStreamingDraft, setLiveStreamingDraft] = useState<boolean>(
    store.settings.liveStreamingSttEnabled ?? true,
  );
  const [offlineVoiceprintDraft, setOfflineVoiceprintDraft] = useState<boolean>(
    store.settings.offlineVoiceprintEnabled ?? true,
  );
  const [aiDraft, setAiDraft] = useState<AiProviderConfig>(activeAiConfig);
  const [sysDraft, setSysDraft] = useState<SystemSettings>(store.settings);
  const [webSearchDraft, setWebSearchDraft] = useState<WebSearchSettings>(
    store.settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS,
  );

  useEffect(() => {
    setSttDraft(activeSttConfig);
  }, [store.activeSttId, activeSttConfig]);

  useEffect(() => {
    setLiveStreamingDraft(store.settings.liveStreamingSttEnabled ?? true);
    setOfflineVoiceprintDraft(store.settings.offlineVoiceprintEnabled ?? true);
  }, [store.settings.liveStreamingSttEnabled, store.settings.offlineVoiceprintEnabled]);

  useEffect(() => {
    setAiDraft(activeAiConfig);
  }, [store.activeAiId, activeAiConfig]);

  useEffect(() => {
    setSavedNotice(null);
    setModelNotice(null);
    setSttModelNotice(null);
    setWebSearchTestResult(null);
    setTestResult(null);
  }, [store.activeSttId, store.activeAiId, subTab]);

  useEffect(() => {
    setSysDraft((prev) => ({
      ...prev,
      theme: store.settings.theme,
      sessionOnlyKeys: store.settings.sessionOnlyKeys,
      sourceLanguage: store.settings.sourceLanguage,
      targetLanguage: store.settings.targetLanguage,
      summaryTargetLanguage: store.settings.summaryTargetLanguage,
    }));
  }, [
    store.settings.theme,
    store.settings.sessionOnlyKeys,
    store.settings.sourceLanguage,
    store.settings.targetLanguage,
    store.settings.summaryTargetLanguage,
  ]);

  useEffect(() => {
    setWebSearchDraft(store.settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS);
  }, [store.settings.webSearch]);

  const isSttDirty =
    JSON.stringify(sttDraft) !== JSON.stringify(activeSttConfig) ||
    liveStreamingDraft !== (store.settings.liveStreamingSttEnabled ?? true) ||
    offlineVoiceprintDraft !== (store.settings.offlineVoiceprintEnabled ?? true);
  const isAiDirty = JSON.stringify(aiDraft) !== JSON.stringify(activeAiConfig);
  const isWebSearchDirty =
    JSON.stringify(webSearchDraft) !==
    JSON.stringify(store.settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS);
  const isSysDirty = JSON.stringify(sysDraft) !== JSON.stringify(store.settings);

  const handleSaveStt = async () => {
    setSaveError(null);
    if (activeSttMeta.id === 'local-command' && bridge.isDesktop) {
      try {
        const ok = await bridge.saveLocalSttCommand(sttDraft.command);
        if (!ok) {
          setSaveError('已取消保存本地命令（出于安全考虑需在系统弹窗中确认后生效）。');
          return;
        }
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    store.updateSttConfig(activeSttMeta.id, sttDraft);
    store.updateSettings({
      liveStreamingSttEnabled: liveStreamingDraft,
      offlineVoiceprintEnabled: offlineVoiceprintDraft,
    });
    setSavedNotice('stt');
  };

  const handleSaveAi = () => {
    setSaveError(null);
    store.updateAiConfig(activeAiMeta.id, aiDraft);
    setSavedNotice('ai');
  };

  const handleSaveWebSearch = () => {
    setSaveError(null);
    store.updateSettings({ webSearch: webSearchDraft });
    setSavedNotice('webSearch');
  };

  const handleTestWebSearch = async () => {
    setTestingWebSearch(true);
    setWebSearchTestResult(null);
    try {
      const res = await testWebSearchConnection({
        webSearch: webSearchDraft,
        aiProviderId: store.activeAiId,
        aiConfig: aiDraft,
        bridge,
      });
      setWebSearchTestResult(res);
    } catch (err) {
      setWebSearchTestResult({
        ok: false,
        text: `测试失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTestingWebSearch(false);
    }
  };

  const handleSaveSystem = async () => {
    setSaveError(null);
    store.updateSettings(sysDraft);
    try {
      await bridge.setAutoStart(sysDraft.autoStart);
      await bridge.setMinimizeToTray(sysDraft.minimizeToTray);
      await bridge.updateGlobalShortcut(sysDraft.globalShortcut);
      setSavedNotice('system');
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFetchSttModels = async () => {
    setFetchingSttModels(true);
    setSttModelNotice(null);
    try {
      const models = await fetchSttProviderModels(store.activeSttId, sttDraft, bridge);
      setSttDraft((prev) => ({
        ...prev,
        cachedModels: models,
      }));
      const speechCount = models.filter((m) => m.isSpeechModel).length;
      setSttModelNotice({
        ok: true,
        text:
          store.activeSttId === 'local-whisper'
            ? `已扫描到本地 ${models.length} 个 Whisper (.bin) 模型文件，选择后点击「确认保存」生效。`
            : `已从端点拉取 ${models.length} 个模型（优先置顶 ${speechCount} 个语音识别模型），选择后请点击「确认保存」。`,
      });
    } catch (err) {
      setSttModelNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setFetchingSttModels(false);
    }
  };

  const handleTestStt = async () => {
    if (activeSttMeta.requiresModel && !sttDraft.model.trim()) {
      setSttTestResult({
        ok: false,
        text: '请先输入模型名称，或点击「从端点拉取模型」选择语音模型',
      });
      return;
    }
    if (
      activeSttMeta.id === 'faster-whisper' &&
      sttDraft.endpoint.trim() &&
      !sttDraft.model.trim()
    ) {
      setSttTestResult({
        ok: false,
        text: '使用 faster-whisper HTTP 服务模式时，请先输入或从端点拉取模型名称',
      });
      return;
    }
    setTestingStt(true);
    setSttTestResult(null);
    try {
      const msg = await testSttConnection(
        store.activeSttId,
        sttDraft,
        store.settings.sourceLanguage,
        bridge,
      );
      setSttTestResult({ ok: true, text: msg });
    } catch (err) {
      setSttTestResult({
        ok: false,
        text: `测试失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTestingStt(false);
    }
  };

  const handleTestAi = async () => {
    if (store.activeAiId !== 'claude-code-mcp' && !aiDraft.model.trim()) {
      setTestResult({
        ok: false,
        text: '请先输入模型名称，或点击「从端点拉取模型」选择模型',
      });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const reply = await runAiTextCompletion(
        { providerId: store.activeAiId, config: aiDraft, bridge },
        '你是一个连接测试助手。',
        '请只回复：连接成功',
      );
      setTestResult({ ok: true, text: `连接成功：${reply}` });
    } catch (err) {
      setTestResult({
        ok: false,
        text: `连接失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTesting(false);
    }
  };

  const handleFetchModels = async () => {
    setFetchingModels(true);
    setModelNotice(null);
    try {
      const models = await fetchProviderModels(store.activeAiId, aiDraft, bridge);
      const currentModel = aiDraft.model.trim();
      const matched = currentModel ? models.find((m) => m.id === currentModel) : undefined;
      setAiDraft((prev) => ({
        ...prev,
        cachedModels: models,
        ...(matched && matched.source === 'endpoint' && typeof matched.supportsAudio === 'boolean'
          ? {
              detectedAudioMultimodal: matched.supportsAudio,
              detectedAudioMultimodalModel: currentModel,
              detectedAudioMultimodalSource: 'endpoint' as const,
              ...(activeAiMeta.allowMultimodalToggle
                ? { supportsAudioMultimodalOverride: matched.supportsAudio }
                : {}),
            }
          : {}),
      }));
      const endpointDeclaredCount = models.filter((m) => m.source === 'endpoint').length;
      setModelNotice({
        ok: true,
        text:
          endpointDeclaredCount > 0
            ? `已从端点拉取 ${models.length} 个模型（其中 ${endpointDeclaredCount} 个带端点模态字段），请点击「确认保存」持久化列表。`
            : `已从端点拉取 ${models.length} 个模型（当前服务商 /models 未返回模态字段，可点击「实测音频能力」精准验证）。`,
      });
    } catch (err) {
      setModelNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setFetchingModels(false);
    }
  };

  const handleSelectDiscoveredModel = async (selectedId: string) => {
    if (!selectedId) return;
    setSavedNotice(null);
    const found = aiDraft.cachedModels?.find((m) => m.id === selectedId);
    setAiDraft((prev) => ({
      ...prev,
      model: selectedId,
      ...(found && found.source === 'endpoint' && typeof found.supportsAudio === 'boolean'
        ? {
            detectedAudioMultimodal: found.supportsAudio,
            detectedAudioMultimodalModel: selectedId,
            detectedAudioMultimodalSource: 'endpoint' as const,
            ...(activeAiMeta.allowMultimodalToggle
              ? { supportsAudioMultimodalOverride: found.supportsAudio }
              : {}),
          }
        : {
            detectedAudioMultimodal: undefined,
            detectedAudioMultimodalModel: undefined,
            detectedAudioMultimodalSource: undefined,
          }),
    }));

    if (store.activeAiId === 'ollama') {
      const ollamaAudio = await inspectOllamaModelAudioSupport(aiDraft, selectedId, bridge);
      if (typeof ollamaAudio === 'boolean') {
        setAiDraft((prev) =>
          prev.model === selectedId
            ? {
                ...prev,
                detectedAudioMultimodal: ollamaAudio,
                detectedAudioMultimodalModel: selectedId,
                detectedAudioMultimodalSource: 'endpoint',
                supportsAudioMultimodalOverride: ollamaAudio,
              }
            : prev,
        );
      }
    }
  };

  const handleProbeAudio = async () => {
    const effectiveModel = aiDraft.model.trim();
    if (!effectiveModel) {
      setModelNotice({
        ok: false,
        text: '请先输入模型名称，或点击「拉取模型列表」从端点选择模型',
      });
      return;
    }
    setProbingAudio(true);
    setModelNotice(null);
    try {
      const res = await probeModelAudioMultimodal(store.activeAiId, aiDraft, bridge);
      setAiDraft((prev) => ({
        ...prev,
        detectedAudioMultimodal: res.supported,
        detectedAudioMultimodalModel: effectiveModel,
        detectedAudioMultimodalSource: 'probe',
        ...(activeAiMeta.allowMultimodalToggle
          ? { supportsAudioMultimodalOverride: res.supported }
          : {}),
      }));
      setModelNotice({ ok: true, text: res.detail });
    } catch (err) {
      setModelNotice({
        ok: false,
        text: `音频能力实测失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setProbingAudio(false);
    }
  };

  const nativeWebSearchStatus = supportsNativeWebSearch(activeAiMeta.id, aiDraft.model);
  const activeSearchProviderMeta = getExternalSearchProviderMeta(webSearchDraft.externalProvider);
  const azurePreview =
    activeSttMeta.id === 'azure-china' || activeSttMeta.id === 'azure-global'
      ? normalizeAzureEndpoint(activeSttMeta.id, sttDraft.region, sttDraft.endpoint)
      : null;
  const aiMultimodalDetail = resolveAiAudioMultimodalDetail(activeAiMeta.id, aiDraft);
  const multimodalSourceLabel: Record<typeof aiMultimodalDetail.source, string> = {
    endpoint: '端点声明',
    probe: '实测确认',
    override: '手动指定',
    rule: '规则推断',
  };

  const saveHandlerRef = useRef<() => void>(() => {});
  saveHandlerRef.current = () => {
    if (subTab === 'stt') {
      void handleSaveStt();
    } else if (subTab === 'ai') {
      if (isWebSearchDirty) handleSaveWebSearch();
      if (isAiDirty || !isWebSearchDirty) handleSaveAi();
    } else if (subTab === 'system') {
      void handleSaveSystem();
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveHandlerRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="flex flex-col h-full gap-4 min-h-0">
      {/* 顶部子标签 */}
      <div className="flex items-center gap-2">
        {[
          { id: 'stt' as const, label: '语音转写 (STT)', icon: Cpu, desktopOnly: false },
          { id: 'ai' as const, label: 'AI 大模型与翻译', icon: Sparkles, desktopOnly: false },
          { id: 'system' as const, label: '系统与快捷键', icon: Sliders, desktopOnly: true },
        ]
          .filter((tab) => bridge.isDesktop || !tab.desktopOnly)
          .map((tab) => {
            const Icon = tab.icon;
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  if (
                    (subTab === 'stt' && isSttDirty) ||
                    (subTab === 'ai' && (isAiDirty || isWebSearchDirty)) ||
                    (subTab === 'system' && isSysDirty)
                  ) {
                    if (!window.confirm('当前标签页有尚未确认保存的修改，确定放弃修改并切换吗？')) {
                      return;
                    }
                  }
                  setSubTab(tab.id);
                  setSaveError(null);
                  setTestResult(null);
                  setSttTestResult(null);
                }}
                className="vk-pressable px-4 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 border"
                style={{
                  background: active ? 'var(--vk-accent)' : 'var(--vk-surface-solid)',
                  color: active ? '#fff' : 'var(--vk-text-primary)',
                  borderColor: active ? 'var(--vk-accent)' : 'var(--vk-border)',
                }}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
      </div>

      <div className="flex-1 overflow-y-auto space-y-4 pr-1">
        {subTab === 'stt' && (
          <>
            <div className="vk-card p-4 flex items-center justify-between">
              <div>
                <h3 className="vk-section-title text-sm">启用语音转文字 (STT) 子系统</h3>
                <p className="text-xs mt-0.5" style={{ color: 'var(--vk-text-secondary)' }}>
                  关闭时依然可独立录音或使用支持多模态的 AI 直接听写翻译；默认提供 Azure 中国语音。
                </p>
              </div>
              <input
                type="checkbox"
                checked={store.sttEnabled}
                onChange={(e) => store.setSttEnabled(e.target.checked)}
                className="w-4 h-4"
              />
            </div>

            {!bridge.isDesktop && (
              <div
                className="vk-card p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs border"
                style={{ borderColor: 'var(--vk-border)' }}
              >
                <div>
                  <div className="font-semibold">Web 端密钥安全存储选项</div>
                  <div style={{ color: 'var(--vk-text-secondary)' }}>
                    默认保存至本机浏览器 localStorage（请勿在公共电脑使用）。勾选右侧开关后密钥仅暂存于 sessionStorage，关闭标签页自动清除。
                  </div>
                </div>
                <label className="inline-flex items-center gap-1.5 font-medium cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={Boolean(store.settings.sessionOnlyKeys)}
                    onChange={(e) => store.updateSettings({ sessionOnlyKeys: e.target.checked })}
                  />
                  仅当前会话保存密钥
                </label>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {visibleSttProviders.map((p) => {
                const selected = p.id === store.activeSttId;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      if (selected) return;
                      if (isSttDirty && !window.confirm('当前 STT 服务商修改尚未保存，确定放弃并切换吗？')) {
                        return;
                      }
                      store.setActiveSttId(p.id);
                      setSaveError(null);
                      setSttTestResult(null);
                    }}
                    className="vk-pressable text-left p-3.5 rounded-2xl border transition-colors"
                    style={{
                      background: selected ? 'var(--vk-accent-soft)' : 'var(--vk-surface-solid)',
                      borderColor: selected ? 'var(--vk-accent)' : 'var(--vk-border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold truncate">{p.name}</span>
                      <div className="flex items-center gap-1 shrink-0">
                        {p.isFree && <FreeBadge />}
                        {selected && <Check className="w-4 h-4" style={{ color: 'var(--vk-accent)' }} />}
                      </div>
                    </div>
                    <div className="text-xs mt-1.5" style={{ color: 'var(--vk-text-secondary)' }}>
                      {p.shortDesc}
                    </div>
                  </button>
                );
              })}
            </div>

            <motion.div
              key={activeSttMeta.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={APPLE_SPRING_CRISP}
              className="vk-card p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="vk-section-title text-sm">{activeSttMeta.name} 配置</h3>
                  {activeSttMeta.isFree && <FreeBadge />}
                  <span className="text-xs" style={{ color: 'var(--vk-text-tertiary)' }}>
                    {activeSttMeta.shortDesc}
                  </span>
                  {isSttDirty && (
                    <span
                      className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                      style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
                    >
                      未保存
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={testingStt}
                    onClick={() => void handleTestStt()}
                    className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                    style={{ borderColor: 'var(--vk-border)' }}
                  >
                    <PlayCircle className="w-3.5 h-3.5" />
                    {testingStt ? '测试中…' : '测试连通性'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveStt()}
                    className="vk-pressable px-3.5 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1"
                    style={{ background: isSttDirty ? 'var(--vk-accent)' : 'var(--vk-green)' }}
                  >
                    <Save className="w-3.5 h-3.5" />
                    {isSttDirty ? '确认保存' : savedNotice === 'stt' ? '已确认保存' : '确认配置'}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {activeSttMeta.fields.map((field) => {
                  if (field.key === 'model' && activeSttMeta.supportsModelDiscovery) {
                    const isLocalWhisper = activeSttMeta.id === 'local-whisper';
                    return (
                      <div key={field.key} className="block text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                            {field.label}
                          </span>
                          <button
                            type="button"
                            disabled={fetchingSttModels}
                            onClick={() => void handleFetchSttModels()}
                            className="inline-flex items-center gap-1 text-[11px] font-medium hover:opacity-80 disabled:opacity-50"
                            style={{ color: 'var(--vk-accent)' }}
                          >
                            <RefreshCw className={`w-3 h-3 ${fetchingSttModels ? 'animate-spin' : ''}`} />
                            {fetchingSttModels
                              ? isLocalWhisper
                                ? '扫描中…'
                                : '拉取中…'
                              : isLocalWhisper
                                ? '扫描本地模型'
                                : '从端点拉取模型'}
                          </button>
                        </div>

                        {sttDraft.cachedModels && sttDraft.cachedModels.length > 0 && (
                          <select
                            aria-label="从端点选择的语音模型"
                            value={
                              sttDraft.cachedModels.some((m) => m.id === sttDraft.model)
                                ? sttDraft.model
                                : ''
                            }
                            onChange={(e) => {
                              const nextModel = e.target.value;
                              if (!nextModel) return;
                              setSavedNotice(null);
                              setSttDraft((prev) => ({ ...prev, model: nextModel }));
                            }}
                            className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs mb-1.5"
                            style={{ borderColor: 'var(--vk-border)' }}
                          >
                            <option value="">
                              — 从已发现的 {sttDraft.cachedModels.length} 个模型中选择 —
                            </option>
                            {sttDraft.cachedModels.map((m) => {
                              const tag =
                                m.source === 'local'
                                  ? ' [本地文件]'
                                  : m.isSpeechModel
                                    ? ' [语音模型]'
                                    : '';
                              return (
                                <option key={m.id} value={m.id}>
                                  {m.id}
                                  {tag}
                                </option>
                              );
                            })}
                          </select>
                        )}

                        <input
                          type="text"
                          value={sttDraft.model}
                          onChange={(e) => {
                            setSavedNotice(null);
                            setSttDraft((prev) => ({ ...prev, model: e.target.value }));
                          }}
                          placeholder={field.placeholder}
                          className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                          style={{ borderColor: 'var(--vk-border)' }}
                        />
                      </div>
                    );
                  }

                  return (
                    <label key={field.key} className="block text-xs space-y-1">
                      <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                        {field.label}
                      </span>
                      <input
                        type={field.secret ? 'password' : 'text'}
                        value={sttDraft[field.key]}
                        onChange={(e) => {
                          setSavedNotice(null);
                          setSttDraft((prev) => ({ ...prev, [field.key]: e.target.value }));
                        }}
                        placeholder={field.placeholder}
                        className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                        style={{ borderColor: 'var(--vk-border)' }}
                      />
                    </label>
                  );
                })}
              </div>

              <div
                className="p-3 rounded-xl border grid grid-cols-1 md:grid-cols-2 gap-3 text-xs"
                style={{ background: 'var(--vk-surface-subtle)', borderColor: 'var(--vk-border)' }}
              >
                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={liveStreamingDraft}
                    onChange={(e) => {
                      setSavedNotice(null);
                      setLiveStreamingDraft(e.target.checked);
                    }}
                    className="mt-0.5"
                  />
                  <div>
                    <div className="font-semibold">启用真流式逐字实时上屏（Azure 优先）</div>
                    <div style={{ color: 'var(--vk-text-secondary)' }}>
                      选 Azure 中国/全球语音时，桌面端与 Web 端均通过 WebSocket 逐字实时输出并支持云端说话人分离；其他服务商自动走切片识别。
                    </div>
                  </div>
                </label>

                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={offlineVoiceprintDraft}
                    onChange={(e) => {
                      setSavedNotice(null);
                      setOfflineVoiceprintDraft(e.target.checked);
                    }}
                    className="mt-0.5"
                  />
                  <div>
                    <div className="font-semibold">启用离线多人声纹聚类（无需 STT 支持）</div>
                    <div style={{ color: 'var(--vk-text-secondary)' }}>
                      实时与事后重转时，在本地对系统音提取声纹特征并聚簇区分「对方 1 / 对方 2…」，搭配本地 Whisper / Groq 同样生效。
                    </div>
                  </div>
                </label>
              </div>
              {saveError && subTab === 'stt' && (
                <div
                  className="px-3 py-2 rounded-xl text-xs font-medium"
                  style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
                >
                  {saveError}
                </div>
              )}
              {savedNotice === 'stt' && !isSttDirty && (
                <div
                  className="px-3 py-2 rounded-xl text-xs font-medium"
                  style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
                >
                  ✓ 已确认并保存 {activeSttMeta.name} 配置，实时转写与测试将使用最新参数。
                </div>
              )}
              {activeSttMeta.id === 'local-whisper' && (
                <p className="text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
                  安装包已内置静态编译 <code>whisper-cli</code> 与轻量量化模型 <code>ggml-base-q5_1</code> (~57MB)，开箱即可完全离线识别。若为源码本地开发运行，请确保 <code>whisper-cli</code> 在 <code>binaries/</code> 或系统 PATH 中。
                </p>
              )}
              {azurePreview?.autoCorrectedFrom === 'sts-issuetoken' && (
                <div
                  className="px-3 py-2 rounded-xl text-xs"
                  style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
                >
                  提示：检测到您填写的是 Azure 令牌交换端点（<code>issuetoken</code>），请求时将自动转换为语音识别端点：<code>{azurePreview.baseUrl}</code>
                </div>
              )}
              {sttModelNotice && (
                <div
                  className="px-3 py-2 rounded-xl text-xs"
                  style={{
                    background: sttModelNotice.ok ? 'var(--vk-accent-soft)' : 'var(--vk-red-soft)',
                    color: sttModelNotice.ok ? 'var(--vk-accent)' : 'var(--vk-red)',
                  }}
                >
                  {sttModelNotice.text}
                </div>
              )}
              {sttTestResult && (
                <div
                  className="px-3 py-2 rounded-xl text-xs"
                  style={{
                    background: sttTestResult.ok ? 'var(--vk-green-soft)' : 'var(--vk-red-soft)',
                    color: sttTestResult.ok ? 'var(--vk-green)' : 'var(--vk-red)',
                  }}
                >
                  {sttTestResult.text}
                </div>
              )}
            </motion.div>
          </>
        )}

        {subTab === 'ai' && (
          <>
            <div className="vk-card p-4 flex items-center justify-between">
              <div>
                <h3 className="vk-section-title text-sm">启用 AI 翻译与总结子系统</h3>
                <p className="text-xs mt-0.5" style={{ color: 'var(--vk-text-secondary)' }}>
                  支持 OpenAI / Claude 双格式自定义 API，以及合规的本地 Claude Code MCP 联动。
                </p>
              </div>
              <input
                type="checkbox"
                checked={store.aiEnabled}
                onChange={(e) => store.setAiEnabled(e.target.checked)}
                className="w-4 h-4"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {visibleAiProviders.map((p) => {
                const selected = p.id === store.activeAiId;
                const supportsAudio = resolveAiAudioMultimodal(p.id, store.aiConfigs[p.id]);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      if (selected) return;
                      if (isAiDirty && !window.confirm('当前 AI 服务商修改尚未保存，确定放弃并切换吗？')) {
                        return;
                      }
                      store.setActiveAiId(p.id);
                      setSaveError(null);
                      setTestResult(null);
                    }}
                    className="vk-pressable text-left p-3.5 rounded-2xl border transition-colors"
                    style={{
                      background: selected ? 'var(--vk-indigo-soft)' : 'var(--vk-surface-solid)',
                      borderColor: selected ? 'var(--vk-indigo)' : 'var(--vk-border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold truncate">{p.name}</span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {supportsAudio && <MultimodalBadge />}
                        {selected && <Check className="w-4 h-4" style={{ color: 'var(--vk-indigo)' }} />}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            <motion.div
              key={activeAiMeta.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={APPLE_SPRING_CRISP}
              className="vk-card p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="vk-section-title text-sm">{activeAiMeta.name} 配置</h3>
                  {aiMultimodalDetail.supported && <MultimodalBadge />}
                  {activeAiMeta.format !== 'mcp' && (
                    <span
                      className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                      style={{
                        background: 'var(--vk-surface-subtle)',
                        color: 'var(--vk-text-secondary)',
                      }}
                    >
                      {aiMultimodalDetail.supported ? '支持音频直传' : '纯文本模式'} · {multimodalSourceLabel[aiMultimodalDetail.source]}
                    </span>
                  )}
                  {isAiDirty && (
                    <span
                      className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                      style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
                    >
                      未保存
                    </span>
                  )}
                </div>
                {activeAiMeta.format !== 'mcp' && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={probingAudio || testing}
                      onClick={() => void handleProbeAudio()}
                      className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                      style={{ borderColor: 'var(--vk-border)' }}
                      title="发送极小静音 WAV 实测当前模型是否真正支持直传音频多模态"
                    >
                      <AudioLines className="w-3.5 h-3.5" />
                      {probingAudio ? '实测中…' : '实测音频能力'}
                    </button>
                    <button
                      type="button"
                      disabled={testing}
                      onClick={() => void handleTestAi()}
                      className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                      style={{ borderColor: 'var(--vk-border)' }}
                    >
                      <PlayCircle className="w-3.5 h-3.5" />
                      {testing ? '测试中…' : '测试连通性'}
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveAi}
                      className="vk-pressable px-3.5 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1"
                      style={{ background: isAiDirty ? 'var(--vk-indigo)' : 'var(--vk-green)' }}
                    >
                      <Save className="w-3.5 h-3.5" />
                      {isAiDirty ? '确认保存' : savedNotice === 'ai' ? '已确认保存' : '确认配置'}
                    </button>
                  </div>
                )}
              </div>

              {activeAiMeta.format === 'mcp' ? (
                <div className="text-xs space-y-2" style={{ color: 'var(--vk-text-secondary)' }}>
                  <p>此模式通过本地标准 MCP 协议联动你本机运行的官方 Claude Code 或其他 MCP Agent。</p>
                  <button
                    type="button"
                    onClick={() => store.setActiveTab('mcp')}
                    className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-semibold text-white"
                    style={{ background: 'var(--vk-indigo)' }}
                  >
                    打开 Agent 联动配置向导
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {activeAiMeta.requiresKey && (
                    <label className="block text-xs space-y-1">
                      <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                        API Key
                      </span>
                      <input
                        type="password"
                        value={aiDraft.apiKey}
                        onChange={(e) => {
                          setSavedNotice(null);
                          setAiDraft((prev) => ({ ...prev, apiKey: e.target.value }));
                        }}
                        placeholder="输入 API Key"
                        className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                        style={{ borderColor: 'var(--vk-border)' }}
                      />
                    </label>
                  )}

                  <div className="block text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                        模型名称 (Model)
                      </span>
                      <button
                        type="button"
                        disabled={fetchingModels}
                        onClick={() => void handleFetchModels()}
                        className="inline-flex items-center gap-1 text-[11px] font-medium hover:opacity-80 disabled:opacity-50"
                        style={{ color: 'var(--vk-indigo)' }}
                      >
                        <RefreshCw className={`w-3 h-3 ${fetchingModels ? 'animate-spin' : ''}`} />
                        {fetchingModels ? '拉取中…' : '从端点拉取模型'}
                      </button>
                    </div>
                    {aiDraft.cachedModels && aiDraft.cachedModels.length > 0 && (
                      <select
                        aria-label="从端点选择的模型"
                        value={
                          aiDraft.cachedModels.some((m) => m.id === aiDraft.model)
                            ? aiDraft.model
                            : ''
                        }
                        onChange={(e) => void handleSelectDiscoveredModel(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs mb-1.5"
                        style={{ borderColor: 'var(--vk-border)' }}
                      >
                        <option value="">
                          — 从已拉取的 {aiDraft.cachedModels.length} 个模型中选择 —
                        </option>
                        {aiDraft.cachedModels.map((m) => {
                          const audioTag =
                            m.supportsAudio === true
                              ? ' [音频多模态·端点]'
                              : m.supportsAudio === false
                                ? ' [纯文本·端点]'
                                : resolveAiAudioMultimodal(activeAiMeta.id, { model: m.id })
                                  ? ' [音频多模态·规则]'
                                  : '';
                          return (
                            <option key={m.id} value={m.id}>
                              {m.id}
                              {audioTag}
                            </option>
                          );
                        })}
                      </select>
                    )}
                    <input
                      type="text"
                      value={aiDraft.model}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setSavedNotice(null);
                        setAiDraft((prev) => ({
                          ...prev,
                          model: nextVal,
                          ...(prev.detectedAudioMultimodalModel &&
                          prev.detectedAudioMultimodalModel !== nextVal.trim()
                            ? {
                                detectedAudioMultimodal: undefined,
                                detectedAudioMultimodalModel: undefined,
                                detectedAudioMultimodalSource: undefined,
                              }
                            : {}),
                        }));
                      }}
                      placeholder="请输入模型名称，或点击上方「拉取模型列表」从端点选择"
                      className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                      style={{ borderColor: 'var(--vk-border)' }}
                    />
                  </div>

                  <label className="block text-xs space-y-1 md:col-span-2">
                    <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                      API 端点 (Endpoint)
                    </span>
                    <input
                      type="text"
                      value={aiDraft.endpoint}
                      onChange={(e) => {
                        setSavedNotice(null);
                        setAiDraft((prev) => ({ ...prev, endpoint: e.target.value }));
                      }}
                      placeholder={activeAiMeta.defaultEndpoint}
                      className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                      style={{ borderColor: 'var(--vk-border)' }}
                    />
                  </label>

                  {activeAiMeta.allowMultimodalToggle && (
                    <label className="inline-flex items-center gap-2 text-xs md:col-span-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(aiDraft.supportsAudioMultimodalOverride)}
                        onChange={(e) => {
                          setSavedNotice(null);
                          setAiDraft((prev) => ({
                            ...prev,
                            supportsAudioMultimodalOverride: e.target.checked,
                          }));
                        }}
                      />
                      此自定义/本地模型支持直接输入 WAV 语音多模态（开启后总结与实时翻译可直传原始音频）
                    </label>
                  )}

                  {activeAiMeta.multimodalModelHint && (
                    <div
                      className="md:col-span-2 text-[11px] px-3 py-2 rounded-xl"
                      style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
                    >
                      官方多模态规格：{activeAiMeta.multimodalModelHint}
                    </div>
                  )}
                </div>
              )}

              {savedNotice === 'ai' && !isAiDirty && (
                <div
                  className="px-3 py-2 rounded-xl text-xs font-medium"
                  style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
                >
                  ✓ 已确认并保存 {activeAiMeta.name} 配置。
                </div>
              )}

              {modelNotice && (
                <div
                  className="px-3 py-2 rounded-xl text-xs"
                  style={{
                    background: modelNotice.ok ? 'var(--vk-indigo-soft)' : 'var(--vk-red-soft)',
                    color: modelNotice.ok ? 'var(--vk-indigo)' : 'var(--vk-red)',
                  }}
                >
                  {modelNotice.text}
                </div>
              )}

              {testResult && (
                <div
                  className="px-3 py-2 rounded-xl text-xs"
                  style={{
                    background: testResult.ok ? 'var(--vk-green-soft)' : 'var(--vk-red-soft)',
                    color: testResult.ok ? 'var(--vk-green)' : 'var(--vk-red)',
                  }}
                >
                  {testResult.text}
                </div>
              )}
            </motion.div>

            {/* 联网搜索与校对双模式配置卡片 */}
            <div className="vk-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <Globe className="w-4 h-4" style={{ color: 'var(--vk-accent)' }} />
                  <h3 className="vk-section-title text-sm">联网搜索与校对 (Web Search · 双模式)</h3>
                  {isWebSearchDirty && (
                    <span
                      className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                      style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
                    >
                      未保存
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={testingWebSearch}
                    onClick={() => void handleTestWebSearch()}
                    className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                    style={{ borderColor: 'var(--vk-border)' }}
                  >
                    <PlayCircle className="w-3.5 h-3.5" />
                    {testingWebSearch ? '测试中…' : '测试搜索'}
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveWebSearch}
                    className="vk-pressable px-3.5 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1"
                    style={{ background: isWebSearchDirty ? 'var(--vk-accent)' : 'var(--vk-green)' }}
                  >
                    <Save className="w-3.5 h-3.5" />
                    {isWebSearchDirty ? '确认保存' : savedNotice === 'webSearch' ? '已确认保存' : '确认配置'}
                  </button>
                </div>
              </div>

              <div
                className="px-3 py-2 rounded-xl text-xs flex flex-wrap items-center justify-between gap-2"
                style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
              >
                <span>
                  当前 AI ({activeAiMeta.name}) 原生联网能力：
                  <strong
                    className="ml-1"
                    style={{
                      color: nativeWebSearchStatus.supported ? 'var(--vk-green)' : 'var(--vk-text-primary)',
                    }}
                  >
                    {nativeWebSearchStatus.supported ? '原生支持' : '无原生参数'}
                  </strong>
                  （{nativeWebSearchStatus.label}）
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <label className="block space-y-1">
                  <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                    联网调度策略
                  </span>
                  <select
                    value={webSearchDraft.mode}
                    onChange={(e) => {
                      setSavedNotice(null);
                      setWebSearchDraft((prev) => ({
                        ...prev,
                        mode: e.target.value as WebSearchMode,
                      }));
                    }}
                    className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                    style={{ borderColor: 'var(--vk-border)' }}
                  >
                    <option value="auto">智能双模式（优先模型原生联网，不支持/受限时降级外置搜索）</option>
                    <option value="native-only">仅使用大模型原生联网（无需外置 Key）</option>
                    <option value="external-only">始终先检索外置搜索引擎（更可控、适合统一溯源）</option>
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                    外置搜索引擎
                  </span>
                  <select
                    value={webSearchDraft.externalProvider}
                    onChange={(e) => {
                      setSavedNotice(null);
                      setWebSearchTestResult(null);
                      setWebSearchDraft((prev) => ({
                        ...prev,
                        externalProvider: e.target.value as ExternalSearchProviderId,
                      }));
                    }}
                    className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                    style={{ borderColor: 'var(--vk-border)' }}
                  >
                    {EXTERNAL_SEARCH_PROVIDERS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} — {p.shortDesc}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                    {activeSearchProviderMeta.name} API Key
                    {!activeSearchProviderMeta.requiresKey ? '（可选）' : ''}
                  </span>
                  <input
                    type="password"
                    value={webSearchDraft.apiKey}
                    onChange={(e) => {
                      setSavedNotice(null);
                      setWebSearchDraft((prev) => ({ ...prev, apiKey: e.target.value }));
                    }}
                    placeholder={activeSearchProviderMeta.keyPlaceholder}
                    className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                    style={{ borderColor: 'var(--vk-border)' }}
                  />
                </label>

                <div className="grid grid-cols-3 gap-2">
                  <label className="col-span-2 block space-y-1">
                    <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                      搜索端点 {activeSearchProviderMeta.id === 'searxng' ? '(必填)' : '(可选覆盖)'}
                    </span>
                    <input
                      type="text"
                      value={webSearchDraft.endpoint}
                      onChange={(e) => {
                        setSavedNotice(null);
                        setWebSearchDraft((prev) => ({ ...prev, endpoint: e.target.value }));
                      }}
                      placeholder={activeSearchProviderMeta.endpointPlaceholder}
                      className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                      style={{ borderColor: 'var(--vk-border)' }}
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                      单次条数
                    </span>
                    <select
                      value={webSearchDraft.maxResults}
                      onChange={(e) => {
                        setSavedNotice(null);
                        setWebSearchDraft((prev) => ({
                          ...prev,
                          maxResults: Number(e.target.value) || 5,
                        }));
                      }}
                      className="w-full px-2.5 py-2 rounded-xl border bg-transparent text-xs"
                      style={{ borderColor: 'var(--vk-border)' }}
                    >
                      <option value={3}>3 条</option>
                      <option value={5}>5 条</option>
                      <option value={8}>8 条</option>
                    </select>
                  </label>
                </div>
              </div>

              {savedNotice === 'webSearch' && !isWebSearchDirty && (
                <div
                  className="px-3 py-2 rounded-xl text-xs font-medium"
                  style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
                >
                  ✓ 已确认并保存联网搜索配置，可在「总结工坊」勾选联网纠错与补充使用。
                </div>
              )}

              {webSearchTestResult && (
                <div
                  className="px-3 py-2 rounded-xl text-xs whitespace-pre-line"
                  style={{
                    background: webSearchTestResult.ok ? 'var(--vk-green-soft)' : 'var(--vk-red-soft)',
                    color: webSearchTestResult.ok ? 'var(--vk-green)' : 'var(--vk-red)',
                  }}
                >
                  {webSearchTestResult.text}
                </div>
              )}
            </div>
          </>
        )}

        {bridge.isDesktop && subTab === 'system' && (
          <div className="vk-card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="vk-section-title text-sm">桌面行为与外观</h3>
                {isSysDirty && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                    style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
                  >
                    未保存
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => void handleSaveSystem()}
                className="vk-pressable px-3.5 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1"
                style={{ background: isSysDirty ? 'var(--vk-accent)' : 'var(--vk-green)' }}
              >
                <Save className="w-3.5 h-3.5" />
                {isSysDirty ? '确认保存' : savedNotice === 'system' ? '已确认保存' : '确认配置'}
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <label className="flex items-center justify-between p-3 rounded-xl border" style={{ borderColor: 'var(--vk-border)' }}>
                <div>
                  <div className="font-semibold">开机自启动</div>
                  <div style={{ color: 'var(--vk-text-secondary)' }}>随 Windows / macOS 登录自动托盘启动</div>
                </div>
                <input
                  type="checkbox"
                  checked={sysDraft.autoStart}
                  onChange={(e) => {
                    setSavedNotice(null);
                    setSysDraft((prev) => ({ ...prev, autoStart: e.target.checked }));
                  }}
                />
              </label>

              <label className="flex items-center justify-between p-3 rounded-xl border" style={{ borderColor: 'var(--vk-border)' }}>
                <div>
                  <div className="font-semibold">关闭窗口时最小化到托盘</div>
                  <div style={{ color: 'var(--vk-text-secondary)' }}>保持后台快捷键响应，点击托盘恢复</div>
                </div>
                <input
                  type="checkbox"
                  checked={sysDraft.minimizeToTray}
                  onChange={(e) => {
                    setSavedNotice(null);
                    setSysDraft((prev) => ({ ...prev, minimizeToTray: e.target.checked }));
                  }}
                />
              </label>

              <label className="flex items-center justify-between p-3 rounded-xl border" style={{ borderColor: 'var(--vk-border)' }}>
                <div>
                  <div className="font-semibold">录音时展示置顶悬浮窗</div>
                  <div style={{ color: 'var(--vk-text-secondary)' }}>桌面上层胶囊展示状态，展开切换字幕/翻译</div>
                </div>
                <input
                  type="checkbox"
                  checked={sysDraft.showFloatingPill}
                  onChange={(e) => {
                    setSavedNotice(null);
                    setSysDraft((prev) => ({ ...prev, showFloatingPill: e.target.checked }));
                  }}
                />
              </label>

              <label className="block p-3 rounded-xl border space-y-1.5" style={{ borderColor: 'var(--vk-border)' }}>
                <span className="font-semibold">全局开始/停止录音快捷键</span>
                <input
                  type="text"
                  value={sysDraft.globalShortcut}
                  onChange={(e) => {
                    setSavedNotice(null);
                    setSysDraft((prev) => ({ ...prev, globalShortcut: e.target.value }));
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg border bg-transparent font-mono"
                  style={{ borderColor: 'var(--vk-border)' }}
                />
              </label>

              <label className="block p-3 rounded-xl border space-y-1.5" style={{ borderColor: 'var(--vk-border)' }}>
                <span className="font-semibold">界面外观模式</span>
                <select
                  value={sysDraft.theme}
                  onChange={(e) => {
                    setSavedNotice(null);
                    setSysDraft((prev) => ({
                      ...prev,
                      theme: e.target.value as 'system' | 'light' | 'dark',
                    }));
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg border bg-transparent"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <option value="system">跟随系统（自动浅色/深色）</option>
                  <option value="light">浅色 Apple 玻璃质感</option>
                  <option value="dark">深色 Pro 工作室</option>
                </select>
              </label>
            </div>
            {saveError && subTab === 'system' && (
              <div
                className="px-3 py-2 rounded-xl text-xs font-medium"
                style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
              >
                {saveError}
              </div>
            )}
            {savedNotice === 'system' && !isSysDirty && (
              <div
                className="px-3 py-2 rounded-xl text-xs font-medium"
                style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
              >
                ✓ 已确认并应用系统配置。
              </div>
            )}
          </div>
        )}

        {/* 版本信息与一键更新（桌面端 + Web 端通用） */}
        <div className="vk-card p-4 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="vk-section-title text-sm">版本与更新</h3>
              <p style={{ color: 'var(--vk-text-secondary)' }}>
                当前版本：<span className="font-mono font-semibold">v{getCurrentAppVersion()}</span>
                {bridge.isDesktop
                  ? '（桌面端支持检查 GitHub Releases 并一键下载安装包）'
                  : '（Web 版自动检测新部署版本并支持一键刷新加载）'}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={checkingUpdate || applyingManualUpdate}
                onClick={() => {
                  setCheckingUpdate(true);
                  setManualUpdateMsg(null);
                  void checkForAppUpdate()
                    .then((res) => {
                      setManualUpdateInfo(res);
                      setManualUpdateMsg(
                        res.hasUpdate
                          ? `发现新版本 v${res.latestVersion}！`
                          : `当前 v${res.currentVersion} 已是最新版本。`,
                      );
                    })
                    .catch((err) => {
                      setManualUpdateMsg(
                        `检查更新失败：${err instanceof Error ? err.message : String(err)}`,
                      );
                    })
                    .finally(() => setCheckingUpdate(false));
                }}
                className="vk-pressable px-3 py-1.5 rounded-xl font-medium border inline-flex items-center gap-1"
                style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                {checkingUpdate ? '检查中…' : '检查更新'}
              </button>

              {manualUpdateInfo?.hasUpdate && manualUpdateInfo.canOneClickUpdate && (
                <button
                  type="button"
                  disabled={
                    applyingManualUpdate ||
                    (recordingStatus !== 'idle' && manualUpdateInfo.source === 'desktop-github')
                  }
                  onClick={() => {
                    setApplyingManualUpdate(true);
                    setManualUpdateProgress(null);
                    void applyOneClickUpdate(manualUpdateInfo, (p) => setManualUpdateProgress(p))
                      .catch((err) => {
                        setManualUpdateMsg(
                          `更新失败：${err instanceof Error ? err.message : String(err)}`,
                        );
                        setApplyingManualUpdate(false);
                      });
                  }}
                  className="vk-pressable px-3 py-1.5 rounded-xl font-semibold text-white inline-flex items-center gap-1 disabled:opacity-50"
                  style={{ background: 'var(--vk-accent)' }}
                >
                  {applyingManualUpdate
                    ? manualUpdateInfo.source === 'desktop-github'
                      ? `下载中 ${manualUpdateProgress?.percent ?? 0}%`
                      : '正在刷新…'
                    : `一键更新到 v${manualUpdateInfo.latestVersion}`}
                </button>
              )}

              {manualUpdateInfo?.hasUpdate && manualUpdateInfo.releaseUrl && (
                <button
                  type="button"
                  onClick={() => void bridge.openExternalUrl(manualUpdateInfo.releaseUrl!)}
                  className="vk-pressable px-3 py-1.5 rounded-xl border"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  查看发布页
                </button>
              )}
            </div>
          </div>

          {manualUpdateMsg && (
            <div
              className="px-3 py-2 rounded-xl"
              style={{
                background: manualUpdateInfo?.hasUpdate ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
                color: manualUpdateInfo?.hasUpdate ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
              }}
            >
              {manualUpdateMsg}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
