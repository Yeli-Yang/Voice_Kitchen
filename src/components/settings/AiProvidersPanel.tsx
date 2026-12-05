import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, Check, CheckCircle2, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import {
  getAiProviderMeta,
  resolveAiAudioMultimodal,
  resolveAiAudioMultimodalDetail,
} from '../../config/ai-providers';
import { inspectOllamaModelAudioSupport } from '../../services/ai/model-discovery';
import { getPlatformBridge } from '../../services/platform';
import { listAllAiProviders, resolveAiProvider } from '../../services/provider-registry';
import { useAppStore } from '../../store/app-store';
import type { AiProviderConfig, AiProviderId, CustomApiFormat } from '../../types/domain';
import { APPLE_SPRING_CRISP, FreeBadge, MultimodalBadge } from '../SpringPrimitives';
import { useAiAutoVerify } from './useAutoVerify';

export function AiProvidersPanel() {
  const bridge = getPlatformBridge();
  const sttEnabled = useAppStore((s) => s.sttEnabled);
  const activeSttId = useAppStore((s) => s.activeSttId);
  const sttConfigs = useAppStore((s) => s.sttConfigs);
  const customSttProviders = useAppStore((s) => s.customSttProviders);
  const sttFailoverChain = useAppStore((s) => s.sttFailoverChain);
  const aiEnabled = useAppStore((s) => s.aiEnabled);
  const activeAiId = useAppStore((s) => s.activeAiId);
  const aiConfigs = useAppStore((s) => s.aiConfigs);
  const updateAiConfig = useAppStore((s) => s.updateAiConfig);
  const customAiProviders = useAppStore((s) => s.customAiProviders);
  const addCustomAiProvider = useAppStore((s) => s.addCustomAiProvider);
  const updateCustomAiProvider = useAppStore((s) => s.updateCustomAiProvider);
  const deleteCustomAiProvider = useAppStore((s) => s.deleteCustomAiProvider);
  const aiFailoverChain = useAppStore((s) => s.aiFailoverChain);
  const setAiFailoverChain = useAppStore((s) => s.setAiFailoverChain);
  const searchConfigs = useAppStore((s) => s.searchConfigs);
  const customSearchProviders = useAppStore((s) => s.customSearchProviders);
  const searchFailoverChain = useAppStore((s) => s.searchFailoverChain);
  const settings = useAppStore((s) => s.settings);
  const setActiveTab = useAppStore((s) => s.setActiveTab);

  const slice = {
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

  const allProviders = listAllAiProviders(slice, bridge.isDesktop);
  const [selectedKey, setSelectedKey] = useState<string>(aiFailoverChain[0] ?? activeAiId);

  useEffect(() => {
    if (!allProviders.some((p) => p.key === selectedKey)) {
      setSelectedKey(allProviders[0]?.key ?? activeAiId);
    }
  }, [allProviders.length, selectedKey, activeAiId]);

  const current = resolveAiProvider(slice, selectedKey) ?? allProviders[0];
  const meta = getAiProviderMeta(current.baseId);
  const inChainIdx = aiFailoverChain.indexOf(current.key);

  const { checking, discovering, discoverNote, recheckNow } = useAiAutoVerify({
    providerKey: current.key,
    baseId: current.baseId,
    config: current.config,
    isCustom: current.isCustom,
  });

  const handlePatch = (patch: Partial<AiProviderConfig>) => {
    if (current.isCustom) {
      updateCustomAiProvider(current.key, { config: patch });
    } else {
      updateAiConfig(current.baseId as AiProviderId, patch);
    }
  };

  const handleSelectModel = async (selectedId: string) => {
    if (!selectedId) return;
    const found = current.config.cachedModels?.find((m) => m.id === selectedId);
    handlePatch({
      model: selectedId,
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
    });

    if (current.baseId === 'ollama') {
      const ollamaAudio = await inspectOllamaModelAudioSupport(current.config, selectedId, bridge).catch(
        () => null,
      );
      if (typeof ollamaAudio === 'boolean') {
        handlePatch({
          detectedAudioMultimodal: ollamaAudio,
          detectedAudioMultimodalModel: selectedId,
          detectedAudioMultimodalSource: 'endpoint',
          supportsAudioMultimodalOverride: ollamaAudio,
        });
      }
    }
  };

  const toggleInChain = () => {
    if (inChainIdx >= 0) {
      setAiFailoverChain(aiFailoverChain.filter((k) => k !== current.key));
    } else {
      setAiFailoverChain([...aiFailoverChain, current.key]);
    }
  };

  const multimodalDetail = resolveAiAudioMultimodalDetail(current.baseId, current.config);
  const multimodalSourceLabel: Record<typeof multimodalDetail.source, string> = {
    endpoint: '端点声明',
    probe: '实测确认',
    override: '手动指定',
    rule: '规则推断',
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      {/* 左侧 AI 提供商列表 */}
      <div className="lg:col-span-4 vk-card p-3 space-y-2">
        <div className="flex items-center justify-between gap-1 px-1">
          <span className="text-xs font-semibold" style={{ color: 'var(--vk-text-secondary)' }}>
            大模型 ({allProviders.length})
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                const id = addCustomAiProvider('openai');
                setSelectedKey(id);
              }}
              className="vk-pressable inline-flex items-center gap-0.5 px-2 py-1 rounded-lg text-[11px] font-semibold text-white"
              style={{ background: 'var(--vk-indigo)' }}
            >
              <Plus className="w-3 h-3" />
              OpenAI
            </button>
            <button
              type="button"
              onClick={() => {
                const id = addCustomAiProvider('claude');
                setSelectedKey(id);
              }}
              className="vk-pressable inline-flex items-center gap-0.5 px-2 py-1 rounded-lg text-[11px] font-semibold border"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <Plus className="w-3 h-3" />
              Claude
            </button>
          </div>
        </div>

        <div className="space-y-1 max-h-[540px] overflow-y-auto pr-0.5">
          {allProviders.map((item) => {
            const pMeta = getAiProviderMeta(item.baseId);
            const isSelected = item.key === current.key;
            const chainIdx = aiFailoverChain.indexOf(item.key);
            const verified = item.config.verified;

            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setSelectedKey(item.key)}
                className="vk-pressable w-full text-left px-3 py-2.5 rounded-xl border transition-colors"
                style={{
                  background: isSelected ? 'var(--vk-indigo-soft)' : 'transparent',
                  borderColor: isSelected ? 'var(--vk-indigo)' : 'transparent',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{
                        background:
                          verified === true
                            ? 'var(--vk-green)'
                            : verified === false
                              ? 'var(--vk-red)'
                              : 'var(--vk-border)',
                      }}
                    />
                    <span className="text-xs font-semibold truncate">{item.name}</span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {!item.isCustom && pMeta.isFree && <FreeBadge />}
                    {item.aiMultimodal && <MultimodalBadge />}
                    {chainIdx >= 0 && (
                      <span
                        className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold"
                        style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
                      >
                        {chainIdx === 0 ? '主用' : `备#${chainIdx + 1}`}
                      </span>
                    )}
                  </div>
                </div>
                <div className="text-[11px] truncate pl-4 mt-0.5" style={{ color: 'var(--vk-text-tertiary)' }}>
                  {item.isCustom ? item.config.model || item.config.endpoint || '自定义接口' : pMeta.shortDesc}
                </div>
              </button>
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
        className="lg:col-span-8 vk-card p-5 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            {current.isCustom ? (
              <input
                type="text"
                aria-label="自定义大模型名称"
                value={current.name}
                onChange={(e) => updateCustomAiProvider(current.key, { name: e.target.value })}
                className="px-2.5 py-1 rounded-lg border bg-transparent text-sm font-semibold"
                style={{ borderColor: 'var(--vk-border)' }}
              />
            ) : (
              <h3 className="vk-section-title text-sm">{current.name}</h3>
            )}

            {meta.format !== 'mcp' && (
              <span
                className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
              >
                {multimodalDetail.supported ? '音频直传' : '纯文本'} · {multimodalSourceLabel[multimodalDetail.source]}
              </span>
            )}

            {checking ? (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium"
                style={{ background: 'var(--vk-indigo-soft)', color: 'var(--vk-indigo)' }}
              >
                <Loader2 className="w-3 h-3 animate-spin" />
                自动检测中…
              </span>
            ) : current.config.verified === true ? (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium"
                style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
              >
                <CheckCircle2 className="w-3 h-3" />
                已就绪
              </span>
            ) : current.config.verified === false ? (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium"
                style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
              >
                <AlertCircle className="w-3 h-3" />
                连通失败
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            {meta.format !== 'mcp' && (
              <button
                type="button"
                onClick={recheckNow}
                disabled={checking}
                title="立即重新检测连通性与音频能力"
                className="vk-pressable p-1.5 rounded-lg border disabled:opacity-50"
                style={{ borderColor: 'var(--vk-border)' }}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
              </button>
            )}
            <button
              type="button"
              onClick={toggleInChain}
              className="vk-pressable inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-semibold border"
              style={{
                borderColor: inChainIdx >= 0 ? 'var(--vk-green)' : 'var(--vk-border)',
                background: inChainIdx >= 0 ? 'var(--vk-green-soft)' : 'var(--vk-surface-solid)',
                color: inChainIdx >= 0 ? 'var(--vk-green)' : 'var(--vk-text-primary)',
              }}
            >
              {inChainIdx >= 0 ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              {inChainIdx >= 0 ? `容灾链中 (${inChainIdx === 0 ? '主用' : `备#${inChainIdx + 1}`})` : '加入容灾链'}
            </button>
            {current.isCustom && (
              <button
                type="button"
                onClick={() => {
                  deleteCustomAiProvider(current.key);
                  setSelectedKey(activeAiId);
                }}
                aria-label="删除自定义大模型"
                className="vk-pressable p-1.5 rounded-lg border"
                style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-red)' }}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {meta.format === 'mcp' ? (
          <div className="text-xs space-y-2.5" style={{ color: 'var(--vk-text-secondary)' }}>
            <p>通过本地 MCP 协议联动本机 Claude Code 或其他 Agent。</p>
            <button
              type="button"
              onClick={() => setActiveTab('mcp')}
              className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-semibold text-white"
              style={{ background: 'var(--vk-indigo)' }}
            >
              打开 Agent 联动向导
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {current.isCustom && (
              <label className="block text-xs space-y-1 md:col-span-2">
                <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                  协议格式
                </span>
                <select
                  value={current.config.customFormat}
                  onChange={(e) =>
                    updateCustomAiProvider(current.key, {
                      format: e.target.value as CustomApiFormat,
                    })
                  }
                  className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <option value="openai">OpenAI Chat Completions 兼容</option>
                  <option value="claude">Anthropic Claude Messages</option>
                </select>
              </label>
            )}

            {meta.requiresKey && (
              <label className="block text-xs space-y-1">
                <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                  API Key
                </span>
                <input
                  type="password"
                  value={current.config.apiKey}
                  onChange={(e) => handlePatch({ apiKey: e.target.value })}
                  placeholder="sk-..."
                  className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                  style={{ borderColor: 'var(--vk-border)' }}
                />
              </label>
            )}

            <div className="block text-xs space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                  模型名称
                </span>
                {discovering && (
                  <span className="text-[11px]" style={{ color: 'var(--vk-indigo)' }}>
                    正在拉取模型…
                  </span>
                )}
                {!discovering && discoverNote && (
                  <span className="text-[11px]" style={{ color: 'var(--vk-text-tertiary)' }}>
                    {discoverNote}
                  </span>
                )}
              </div>
              {current.config.cachedModels && current.config.cachedModels.length > 0 && (
                <select
                  aria-label="已发现大模型列表"
                  value={
                    current.config.cachedModels.some((m) => m.id === current.config.model)
                      ? current.config.model
                      : ''
                  }
                  onChange={(e) => void handleSelectModel(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs mb-1.5"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <option value="">选择模型 ({current.config.cachedModels.length})</option>
                  {current.config.cachedModels.map((m) => {
                    const tag =
                      m.supportsAudio === true
                        ? ' [音频]'
                        : m.supportsAudio === false
                          ? ' [文本]'
                          : resolveAiAudioMultimodal(current.baseId, { model: m.id })
                            ? ' [音频]'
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
                value={current.config.model}
                onChange={(e) => {
                  const val = e.target.value;
                  handlePatch({
                    model: val,
                    ...(current.config.detectedAudioMultimodalModel &&
                    current.config.detectedAudioMultimodalModel !== val.trim()
                      ? {
                          detectedAudioMultimodal: undefined,
                          detectedAudioMultimodalModel: undefined,
                          detectedAudioMultimodalSource: undefined,
                        }
                      : {}),
                  });
                }}
                placeholder={meta.defaultModel ? `如 ${meta.defaultModel}` : '输入模型名称'}
                className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                style={{ borderColor: 'var(--vk-border)' }}
              />
            </div>

            <label className="block text-xs space-y-1 md:col-span-2">
              <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                API 端点
              </span>
              <input
                type="text"
                value={current.config.endpoint}
                onChange={(e) => handlePatch({ endpoint: e.target.value })}
                placeholder={meta.defaultEndpoint}
                className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                style={{ borderColor: 'var(--vk-border)' }}
              />
            </label>

            {meta.allowMultimodalToggle && (
              <label className="inline-flex items-center gap-2 text-xs md:col-span-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(current.config.supportsAudioMultimodalOverride)}
                  onChange={(e) =>
                    handlePatch({ supportsAudioMultimodalOverride: e.target.checked })
                  }
                />
                支持直接输入 WAV 语音多模态
              </label>
            )}

            {meta.multimodalModelHint && (
              <div
                className="md:col-span-2 text-[11px] px-3 py-2 rounded-xl"
                style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
              >
                {meta.multimodalModelHint}
              </div>
            )}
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
