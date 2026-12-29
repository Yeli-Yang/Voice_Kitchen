import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, Plus, X } from 'lucide-react';
import {
  getAiProviderMeta,
  resolveAiAudioMultimodal,
  resolveAiAudioMultimodalDetail,
  resolveAiNativeWebSearchDetail,
  resolveAiVision,
  resolveAiVisionDetail,
} from '../../config/ai-providers';
import { inspectOllamaModelCapabilities } from '../../services/ai/model-discovery';
import { getPlatformBridge } from '../../services/platform';
import {
  inferCustomAiFormat,
  isAiConfigComplete,
  isLocalAiProvider,
  listAllAiProviders,
} from '../../services/provider-registry';
import { useAppStore } from '../../store/app-store';
import { useRuntimeStore } from '../../store/runtime-store';
import { useProviderSlice } from '../../store/useProviderSlice';
import type { AiProviderConfig, AiProviderId } from '../../types/domain';
import {
  APPLE_SPRING_CRISP,
  AiCapabilityIcons,
  AppleSelect,
  AppleSwitch,
  LocalBadge,
} from '../SpringPrimitives';
import { ProviderDetailHeader, ProviderListItem } from './ProviderShell';
import {
  clearProviderManuallyRemoved,
  clearProviderVerifyCache,
  markProviderManuallyRemoved,
  useAiAutoVerify,
} from './useAutoVerify';

export function AiProvidersPanel() {
  const bridge = getPlatformBridge();
  const slice = useProviderSlice();
  const { activeAiId, aiEnabled, aiFailoverChain } = slice;
  const setAiEnabled = useAppStore((s) => s.setAiEnabled);
  const updateAiConfig = useAppStore((s) => s.updateAiConfig);
  const addCustomAiProvider = useAppStore((s) => s.addCustomAiProvider);
  const updateCustomAiProvider = useAppStore((s) => s.updateCustomAiProvider);
  const deleteCustomAiProvider = useAppStore((s) => s.deleteCustomAiProvider);
  const setAiFailoverChain = useAppStore((s) => s.setAiFailoverChain);
  const translationAiProviderKey = useAppStore((s) => s.settings.translationAiProviderKey ?? '');
  const visionAiProviderKey = useAppStore((s) => s.settings.visionAiProviderKey ?? '');
  const updateSettings = useAppStore((s) => s.updateSettings);
  const setSettingsSubTab = useAppStore((s) => s.setSettingsSubTab);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const summarizingSessionId = useRuntimeStore((s) => s.summarizingSessionId);

  const allProviders = listAllAiProviders(slice, bridge.isDesktop);
  const [selectedKey, setSelectedKey] = useState<string>(
    () =>
      aiFailoverChain.find((k) => allProviders.some((p) => p.key === k)) ??
      allProviders[0]?.key ??
      activeAiId,
  );
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const ollamaInspectSeqRef = useRef(0);

  useEffect(() => {
    if (recordingStatus === 'idle' && !summarizingSessionId) {
      setFallbackNotice(null);
    }
  }, [recordingStatus, summarizingSessionId]);

  useEffect(() => {
    if (!allProviders.some((p) => p.key === selectedKey)) {
      setSelectedKey(allProviders[0]?.key ?? activeAiId);
    }
  }, [allProviders.length, selectedKey, activeAiId]);

  const current = allProviders.find((p) => p.key === selectedKey) ?? allProviders[0];
  const meta = getAiProviderMeta(current.baseId);
  const inChainIdx = aiFailoverChain.indexOf(current.key);
  const isCurrentComplete = isAiConfigComplete(current.baseId, current.config, bridge.isDesktop);
  const inferredCustomFormat = current.isCustom ? inferCustomAiFormat(current.config.endpoint) : null;

  const { checking, discovering, discoverNote, recheckNow, flushAutoVerify } = useAiAutoVerify({
    providerKey: current.key,
    baseId: current.baseId,
    config: current.config,
    isCustom: current.isCustom,
  });

  const handlePatch = (patch: Partial<AiProviderConfig>) => {
    const resetsVerify =
      'apiKey' in patch || 'endpoint' in patch || 'model' in patch || 'customFormat' in patch;
    const nextPatch: Partial<AiProviderConfig> = resetsVerify
      ? {
          ...patch,
          verified: undefined,
          lastCheckMessage: undefined,
          lastCheckError: undefined,
        }
      : patch;
    if (current.isCustom) {
      updateCustomAiProvider(current.key, { config: nextPatch });
    } else {
      updateAiConfig(current.baseId as AiProviderId, nextPatch);
    }
  };

  const handleSelectModel = async (selectedId: string) => {
    if (!selectedId) return;
    const found = current.config.cachedModels?.find((m) => m.id === selectedId);
    handlePatch({
      model: selectedId,
      detectedNativeWebSearch: undefined,
      detectedNativeWebSearchModel: undefined,
      detectedNativeWebSearchSource: undefined,
      ...(found && found.source === 'endpoint' && typeof found.supportsAudio === 'boolean'
        ? {
            detectedAudioMultimodal: found.supportsAudio,
            detectedAudioMultimodalModel: selectedId,
            detectedAudioMultimodalSource: 'endpoint' as const,
            ...(meta.allowMultimodalToggle
              ? { supportsAudioMultimodalOverride: found.supportsAudio }
              : {}),
          }
        : {
            detectedAudioMultimodal: undefined,
            detectedAudioMultimodalModel: undefined,
            detectedAudioMultimodalSource: undefined,
          }),
      ...(found && found.source === 'endpoint' && typeof found.supportsVision === 'boolean'
        ? {
            detectedVision: found.supportsVision,
            detectedVisionModel: selectedId,
            detectedVisionSource: 'endpoint' as const,
            ...(meta.allowMultimodalToggle
              ? { supportsVisionOverride: found.supportsVision }
              : {}),
          }
        : {
            detectedVision: undefined,
            detectedVisionModel: undefined,
            detectedVisionSource: undefined,
          }),
    });

    if (current.baseId === 'ollama') {
      const targetKey = current.key;
      const mySeq = ++ollamaInspectSeqRef.current;
      const ollamaCaps = await inspectOllamaModelCapabilities(
        current.config,
        selectedId,
        bridge,
      ).catch(() => null);
      if (ollamaInspectSeqRef.current !== mySeq) return;
      if (ollamaCaps) {
        const store = useAppStore.getState();
        const latestCfg = current.isCustom
          ? store.customAiProviders.find((p) => p.id === targetKey)?.config
          : store.aiConfigs[current.baseId];
        if (!latestCfg || latestCfg.model.trim() !== selectedId.trim()) return;
        const patch: Partial<AiProviderConfig> = {};
        if (typeof ollamaCaps.supportsAudio === 'boolean') {
          patch.detectedAudioMultimodal = ollamaCaps.supportsAudio;
          patch.detectedAudioMultimodalModel = selectedId;
          patch.detectedAudioMultimodalSource = 'endpoint';
          patch.supportsAudioMultimodalOverride = ollamaCaps.supportsAudio;
        }
        if (typeof ollamaCaps.supportsVision === 'boolean') {
          patch.detectedVision = ollamaCaps.supportsVision;
          patch.detectedVisionModel = selectedId;
          patch.detectedVisionSource = 'endpoint';
          patch.supportsVisionOverride = ollamaCaps.supportsVision;
        }
        if (Object.keys(patch).length > 0) {
          handlePatch(patch);
        }
      }
    }
  };

  const toggleInChain = () => {
    if (inChainIdx >= 0) {
      markProviderManuallyRemoved('ai', current.key);
      setAiFailoverChain(aiFailoverChain.filter((k) => k !== current.key));
    } else {
      if (!isCurrentComplete) return;
      clearProviderManuallyRemoved('ai', current.key);
      setAiFailoverChain([...aiFailoverChain, current.key]);
    }
    if (recordingStatus !== 'idle' || summarizingSessionId) {
      setFallbackNotice('当前正在录音或生成总结，大模型 Fallback 链的调整将在下次生效。');
    }
  };

  const handleClearConfig = () => {
    const cleared: Partial<AiProviderConfig> = {
      apiKey: '',
      endpoint:
        current.isCustom || current.baseId === 'ollama' ? '' : (meta.defaultEndpoint ?? ''),
      model: '',
      translationModel: '',
      summaryThinkingEnabled: false,
      translationThinkingEnabled: false,
      supportsAudioMultimodalOverride: meta.supportsAudioMultimodal,
      cachedModels: undefined,
      verified: undefined,
      verifiedAt: undefined,
      lastCheckMessage: undefined,
      lastCheckError: undefined,
      detectedAudioMultimodal: undefined,
      detectedAudioMultimodalModel: undefined,
      detectedAudioMultimodalSource: undefined,
      supportsVisionOverride: undefined,
      detectedVision: undefined,
      detectedVisionModel: undefined,
      detectedVisionSource: undefined,
      detectedNativeWebSearch: undefined,
      detectedNativeWebSearchModel: undefined,
      detectedNativeWebSearchSource: undefined,
    };
    if (current.isCustom) {
      updateCustomAiProvider(current.key, { config: cleared });
    } else {
      updateAiConfig(current.baseId as AiProviderId, cleared);
    }
    clearProviderVerifyCache('ai', current.key);
    clearProviderManuallyRemoved('ai', current.key);
    if (inChainIdx >= 0) {
      setAiFailoverChain(aiFailoverChain.filter((k) => k !== current.key));
      if (recordingStatus !== 'idle' || summarizingSessionId) {
        setFallbackNotice('当前正在录音或生成总结，大模型 Fallback 链的调整将在下次生效。');
      }
    }
    const clearedSettingsPatch: {
      translationAiProviderKey?: string;
      visionAiProviderKey?: string;
    } = {};
    if (translationAiProviderKey === current.key) {
      clearedSettingsPatch.translationAiProviderKey = '';
    }
    if (visionAiProviderKey === current.key) {
      clearedSettingsPatch.visionAiProviderKey = '';
    }
    if (Object.keys(clearedSettingsPatch).length > 0) {
      updateSettings(clearedSettingsPatch);
    }
  };

  const multimodalDetail = resolveAiAudioMultimodalDetail(current.baseId, current.config);
  const visionDetail = resolveAiVisionDetail(current.baseId, current.config);
  const webSearchDetail = resolveAiNativeWebSearchDetail(current.baseId, current.config);

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      {/* 左侧 AI 提供商列表 */}
      <div className="lg:col-span-4 vk-card p-3 space-y-2">
        <div className="flex items-center justify-between gap-1 px-1">
          <span className="vk-text-secondary text-xs font-semibold">
            大模型 ({allProviders.length})
          </span>
          <button
            type="button"
            onClick={() => {
              const id = addCustomAiProvider();
              setSelectedKey(id);
            }}
            className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-white"
            style={{ background: 'var(--vk-indigo)' }}
          >
            <Plus className="w-3.5 h-3.5" />
            添加自定义
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-1 gap-1.5 lg:gap-1 max-h-[200px] lg:max-h-[540px] overflow-y-auto pr-0.5">
          {allProviders.map((item) => {
            const pMeta = getAiProviderMeta(item.baseId);
            return (
              <ProviderListItem
                key={item.key}
                name={item.name}
                subtitle={
                  item.isCustom ? item.config.model || item.config.endpoint || '自定义 Endpoint' : pMeta.shortDesc
                }
                selected={item.key === current.key}
                verified={item.config.verified}
                chainIdx={aiFailoverChain.indexOf(item.key)}
                accentColor="var(--vk-indigo)"
                softBg="var(--vk-indigo-soft)"
                wrapBadges
                badges={
                  <>
                    {!item.isCustom && isLocalAiProvider(item.baseId) && <LocalBadge />}
                    {translationAiProviderKey === item.key && (
                      <span
                        title="实时翻译首选服务商"
                        className="vk-badge-indigo inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-semibold"
                      >
                        译
                      </span>
                    )}
                    {pMeta.format !== 'mcp' && (
                      <AiCapabilityIcons
                        variant="compact"
                        vision={resolveAiVisionDetail(item.baseId, item.config)}
                        audio={resolveAiAudioMultimodalDetail(item.baseId, item.config)}
                        webSearch={resolveAiNativeWebSearchDetail(item.baseId, item.config)}
                      />
                    )}
                  </>
                }
                onClick={() => setSelectedKey(item.key)}
              />
            );
          })}
        </div>
      </div>

      {/* 右侧详情配置 */}
      <motion.div
        key={current.key}
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={APPLE_SPRING_CRISP}
        className="lg:col-span-8 vk-card p-3.5 sm:p-5 space-y-4"
      >
        <ProviderDetailHeader
          name={current.name}
          customNameValue={current.rawName}
          customNamePlaceholder="自定义大模型"
          isCustom={current.isCustom}
          customNameAriaLabel="自定义大模型名称"
          onCustomNameChange={(name) => updateCustomAiProvider(current.key, { name })}
          checking={checking}
          verified={current.config.verified}
          checkingTone="indigo"
          extraBadges={
            meta.format !== 'mcp' ? (
              <>
                <AiCapabilityIcons
                  variant="detail"
                  checking={checking}
                  vision={{
                    supported: visionDetail.supported,
                    source: visionDetail.source,
                    interactive: Boolean(meta.allowMultimodalToggle),
                    onToggle: meta.allowMultimodalToggle
                      ? () =>
                          handlePatch({
                            supportsVisionOverride: !visionDetail.supported,
                            detectedVision: undefined,
                            detectedVisionModel: undefined,
                            detectedVisionSource: undefined,
                          })
                      : undefined,
                  }}
                  audio={{
                    supported: multimodalDetail.supported,
                    source: multimodalDetail.source,
                    interactive: Boolean(meta.allowMultimodalToggle),
                    onToggle: meta.allowMultimodalToggle
                      ? () =>
                          handlePatch({
                            supportsAudioMultimodalOverride: !multimodalDetail.supported,
                            detectedAudioMultimodal: undefined,
                            detectedAudioMultimodalModel: undefined,
                            detectedAudioMultimodalSource: undefined,
                          })
                      : undefined,
                  }}
                  webSearch={{
                    supported: webSearchDetail.supported,
                    source: webSearchDetail.source,
                    detail: webSearchDetail.label,
                  }}
                />
                {inferredCustomFormat && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                    style={{ background: 'var(--vk-indigo-soft)', color: 'var(--vk-indigo)' }}
                  >
                    {inferredCustomFormat === 'claude' ? 'Claude' : 'OpenAI'}
                  </span>
                )}
              </>
            ) : undefined
          }
          docsUrl={meta.docsUrl}
          docsLabel={meta.requiresKey ? '获取 API Key' : '官网'}
          docsTitle={meta.requiresKey ? '前往服务商控制台获取 API Key' : '前往官网查看安装说明'}
          onOpenDocs={meta.docsUrl ? () => void bridge.openExternalUrl(meta.docsUrl!) : undefined}
          showRecheck={meta.format !== 'mcp'}
          recheckTitle="立即重新检测连通性与图片/语音/联网能力"
          onRecheck={recheckNow}
          showClearConfig={meta.format !== 'mcp'}
          clearTitle="清空当前配置并移出 Fallback 链"
          onClearConfig={handleClearConfig}
          inChainIdx={inChainIdx}
          canAddToChain={isCurrentComplete}
          addDisabledReason="请先填写 API Key（或本地 Endpoint）与总结模型后再加入 Fallback"
          masterDisabled={!aiEnabled}
          onToggleChain={toggleInChain}
          deleteLabel="删除自定义大模型"
          onDeleteCustom={() => {
            const fallbackKey =
              allProviders.find((p) => p.key !== current.key)?.key ?? activeAiId;
            clearProviderVerifyCache('ai', current.key);
            clearProviderManuallyRemoved('ai', current.key);
            deleteCustomAiProvider(current.key);
            setSelectedKey(fallbackKey);
          }}
        />

        {!aiEnabled && (
          <div
            className="px-3 py-2 rounded-xl text-xs font-medium flex flex-wrap items-center justify-between gap-2"
            style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
          >
            <span className="inline-flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              大模型总开关已停用，实时翻译与 AI 总结不会调用此处配置。
            </span>
            <button
              type="button"
              onClick={() => setAiEnabled(true)}
              className="vk-pressable px-2.5 py-1 rounded-lg font-semibold text-white shrink-0"
              style={{ background: 'var(--vk-orange)' }}
            >
              立即启用
            </button>
          </div>
        )}

        {fallbackNotice && (
          <div
            className="px-3 py-2 rounded-xl text-xs font-medium flex items-center justify-between gap-2"
            style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
          >
            <span>{fallbackNotice}</span>
            <button
              type="button"
              onClick={() => setFallbackNotice(null)}
              aria-label="关闭提示"
              className="vk-pressable p-0.5 rounded-md hover:opacity-75 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {meta.format === 'mcp' ? (
          <div className="text-xs space-y-2.5" style={{ color: 'var(--vk-text-secondary)' }}>
            <p>通过本地 MCP 协议联动本机 Claude Code 或其他 Agent。</p>
            <button
              type="button"
              onClick={() => setSettingsSubTab('mcp')}
              className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-semibold text-white"
              style={{ background: 'var(--vk-indigo)' }}
            >
              打开 Agent 联动向导
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {meta.requiresKey && (
                <label className="block text-xs space-y-1">
                  <span className="vk-text-secondary font-medium">API Key</span>
                  <input
                    type="password"
                    value={current.config.apiKey}
                    onChange={(e) => handlePatch({ apiKey: e.target.value })}
                    placeholder="sk-..."
                    className="vk-input w-full px-3 py-2 rounded-xl text-xs"
                  />
                </label>
              )}

              <label
                className={`block text-xs space-y-1 ${meta.requiresKey ? '' : 'md:col-span-2'}`}
              >
                <span className="vk-text-secondary font-medium">Endpoint</span>
                <input
                  type="text"
                  value={current.config.endpoint}
                  onChange={(e) => handlePatch({ endpoint: e.target.value })}
                  onBlur={flushAutoVerify}
                  placeholder={
                    current.isCustom
                      ? '完整 Endpoint，如 https://api.openai.com/v1/chat/completions'
                      : meta.defaultEndpoint
                  }
                  className="vk-input w-full px-3 py-2 rounded-xl text-xs"
                />
              </label>
            </div>

            {/* 总结模型与实时翻译模型分开配置，各自独立思考模式开关 */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {/* 总结模型 */}
              <div
                className="p-3 rounded-xl border space-y-2 text-xs"
                style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">总结模型</span>
                  {discovering ? (
                    <span className="text-[11px]" style={{ color: 'var(--vk-indigo)' }}>
                      拉取中…
                    </span>
                  ) : discoverNote ? (
                    <span
                      className="text-[11px]"
                      style={{
                        color: /无法|未获取|失败/.test(discoverNote)
                          ? 'var(--vk-orange)'
                          : 'var(--vk-text-tertiary)',
                      }}
                    >
                      {discoverNote}
                    </span>
                  ) : null}
                </div>
                {current.config.cachedModels && current.config.cachedModels.length > 0 && (
                  <AppleSelect
                    ariaLabel="总结模型列表"
                    size="md"
                    className="w-full"
                    placeholder={`选择模型 (${current.config.cachedModels.length})`}
                    value={
                      current.config.cachedModels.some((m) => m.id === current.config.model)
                        ? current.config.model
                        : ''
                    }
                    options={current.config.cachedModels.map((m) => {
                      const hasVision =
                        m.supportsVision === true ||
                        (m.supportsVision == null &&
                          resolveAiVision(current.baseId, { model: m.id }));
                      const hasAudio =
                        m.supportsAudio === true ||
                        (m.supportsAudio == null &&
                          resolveAiAudioMultimodal(current.baseId, { model: m.id }));
                      const caps: string[] = [];
                      if (hasVision) caps.push('图');
                      if (hasAudio) caps.push('音');
                      const tag = caps.length > 0 ? ` [${caps.join('/')}]` : '';
                      return { value: m.id, label: `${m.id}${tag}` };
                    })}
                    onChange={(val) => void handleSelectModel(val)}
                  />
                )}
                <input
                  type="text"
                  aria-label="总结模型名称"
                  value={current.config.model}
                  onChange={(e) => {
                    const val = e.target.value;
                    const trimmed = val.trim();
                    handlePatch({
                      model: val,
                      ...(current.config.detectedAudioMultimodalModel &&
                      current.config.detectedAudioMultimodalModel !== trimmed
                        ? {
                            detectedAudioMultimodal: undefined,
                            detectedAudioMultimodalModel: undefined,
                            detectedAudioMultimodalSource: undefined,
                          }
                        : {}),
                      ...(current.config.detectedVisionModel &&
                      current.config.detectedVisionModel !== trimmed
                        ? {
                            detectedVision: undefined,
                            detectedVisionModel: undefined,
                            detectedVisionSource: undefined,
                          }
                        : {}),
                      ...(current.config.detectedNativeWebSearchModel &&
                      current.config.detectedNativeWebSearchModel !== trimmed
                        ? {
                            detectedNativeWebSearch: undefined,
                            detectedNativeWebSearchModel: undefined,
                            detectedNativeWebSearchSource: undefined,
                          }
                        : {}),
                    });
                  }}
                  placeholder={meta.defaultModel ? `如 ${meta.defaultModel}` : '输入总结模型'}
                  className="vk-input w-full px-3 py-2 rounded-xl text-xs"
                  style={{ background: 'var(--vk-surface-solid)' }}
                />
                <div
                  onClick={() =>
                    handlePatch({
                      summaryThinkingEnabled: !current.config.summaryThinkingEnabled,
                    })
                  }
                  className="flex items-center justify-between pt-1 cursor-pointer select-none"
                >
                  <span className="vk-text-secondary">思考模式</span>
                  <AppleSwitch
                    size="sm"
                    ariaLabel="总结思考模式"
                    checked={Boolean(current.config.summaryThinkingEnabled)}
                    onChange={(val) => handlePatch({ summaryThinkingEnabled: val })}
                  />
                </div>
              </div>

              {/* 实时翻译模型 */}
              <div
                className="p-3 rounded-xl border space-y-2 text-xs"
                style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">实时翻译模型</span>
                  <button
                    type="button"
                    disabled={
                      translationAiProviderKey !== current.key &&
                      !isAiConfigComplete(current.baseId, current.config, bridge.isDesktop)
                    }
                    onClick={() =>
                      updateSettings({
                        translationAiProviderKey:
                          translationAiProviderKey === current.key ? '' : current.key,
                      })
                    }
                    className="vk-pressable px-2 py-0.5 rounded-full text-[11px] font-medium border disabled:opacity-45 disabled:cursor-not-allowed"
                    style={{
                      borderColor:
                        translationAiProviderKey === current.key
                          ? 'var(--vk-indigo)'
                          : 'var(--vk-border)',
                      background:
                        translationAiProviderKey === current.key
                          ? 'var(--vk-indigo-soft)'
                          : 'var(--vk-surface-solid)',
                      color:
                        translationAiProviderKey === current.key
                          ? 'var(--vk-indigo)'
                          : 'var(--vk-text-secondary)',
                    }}
                    title={
                      translationAiProviderKey !== current.key && !isCurrentComplete
                        ? '请先完成必要配置后再设为翻译首选'
                        : '指定此服务商优先处理实时翻译（未启用则跟随主用大模型）'
                    }
                  >
                    {translationAiProviderKey === current.key ? '翻译首选' : '设为翻译首选'}
                  </button>
                </div>
                {current.config.cachedModels && current.config.cachedModels.length > 0 && (
                  <AppleSelect
                    ariaLabel="实时翻译模型列表"
                    size="md"
                    className="w-full"
                    placeholder="复用总结模型（或单独选择）"
                    value={
                      current.config.cachedModels.some(
                        (m) => m.id === (current.config.translationModel ?? ''),
                      )
                        ? (current.config.translationModel ?? '')
                        : ''
                    }
                    options={[
                      { value: '', label: '复用总结模型' },
                      ...current.config.cachedModels.map((m) => ({
                        value: m.id,
                        label: m.id,
                      })),
                    ]}
                    onChange={(val) => handlePatch({ translationModel: val })}
                  />
                )}
                <input
                  type="text"
                  aria-label="实时翻译模型名称"
                  value={current.config.translationModel ?? ''}
                  onChange={(e) => handlePatch({ translationModel: e.target.value })}
                  placeholder="留空则复用总结模型"
                  className="vk-input w-full px-3 py-2 rounded-xl text-xs"
                  style={{ background: 'var(--vk-surface-solid)' }}
                />
                <div
                  onClick={() =>
                    handlePatch({
                      translationThinkingEnabled: !current.config.translationThinkingEnabled,
                    })
                  }
                  className="flex items-center justify-between pt-1 cursor-pointer select-none"
                >
                  <span className="vk-text-secondary">思考模式</span>
                  <AppleSwitch
                    size="sm"
                    ariaLabel="实时翻译思考模式"
                    checked={Boolean(current.config.translationThinkingEnabled)}
                    onChange={(val) => handlePatch({ translationThinkingEnabled: val })}
                  />
                </div>
              </div>
            </div>

          </div>
        )}

        {(current.config.lastCheckMessage || current.config.lastCheckError) && (
          <div
            className="px-3 py-2 rounded-xl text-xs"
            style={{
              background: current.config.verified ? 'var(--vk-green-soft)' : 'var(--vk-red-soft)',
              color: current.config.verified ? 'var(--vk-green)' : 'var(--vk-red)',
            }}
          >
            {current.config.verified ? current.config.lastCheckMessage : current.config.lastCheckError}
          </div>
        )}
      </motion.div>
    </div>
  );
}
