import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, Check, CheckCircle2, Eraser, ExternalLink, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { supportsNativeWebSearch } from '../../config/ai-providers';
import { getExternalSearchProviderMeta, LLM_NATIVE_SEARCH_ID } from '../../services/ai/web-search';
import { getPlatformBridge } from '../../services/platform';
import {
  getEffectiveAiChain,
  isLocalSearchProvider,
  listAllSearchProviders,
} from '../../services/provider-registry';
import { useAppStore } from '../../store/app-store';
import type { ExternalSearchProviderId, SearchProviderConfig } from '../../types/domain';
import {
  APPLE_SPRING_CRISP,
  AppleSelect,
  FallbackRoleBadge,
  LocalBadge,
} from '../SpringPrimitives';
import { clearProviderVerifyCache, useSearchAutoVerify } from './useAutoVerify';

export function SearchProvidersPanel() {
  const bridge = getPlatformBridge();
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
  const updateSearchConfig = useAppStore((s) => s.updateSearchConfig);
  const customSearchProviders = useAppStore((s) => s.customSearchProviders);
  const addCustomSearchProvider = useAppStore((s) => s.addCustomSearchProvider);
  const updateCustomSearchProvider = useAppStore((s) => s.updateCustomSearchProvider);
  const deleteCustomSearchProvider = useAppStore((s) => s.deleteCustomSearchProvider);
  const searchFailoverChain = useAppStore((s) => s.searchFailoverChain);
  const setSearchFailoverChain = useAppStore((s) => s.setSearchFailoverChain);
  const settings = useAppStore((s) => s.settings);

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

  const allProviders = listAllSearchProviders(slice, bridge.isDesktop);
  const [selectedKey, setSelectedKey] = useState<string>(
    searchFailoverChain[0] ?? LLM_NATIVE_SEARCH_ID,
  );

  useEffect(() => {
    if (!allProviders.some((p) => p.key === selectedKey)) {
      setSelectedKey(allProviders[0]?.key ?? LLM_NATIVE_SEARCH_ID);
    }
  }, [allProviders.length, selectedKey]);

  const current = allProviders.find((p) => p.key === selectedKey) ?? allProviders[0];
  const isNative = current.baseType === LLM_NATIVE_SEARCH_ID;
  const meta = getExternalSearchProviderMeta(
    isNative ? 'tavily' : (current.baseType as ExternalSearchProviderId),
  );
  const inChainIdx = searchFailoverChain.indexOf(current.key);
  const effectiveAiChain = getEffectiveAiChain(slice, bridge.isDesktop);
  const nativeCapableModels = effectiveAiChain.filter(
    (ai) => supportsNativeWebSearch(ai.baseId, ai.config.model).supported,
  );

  const { checking, recheckNow } = useSearchAutoVerify({
    providerKey: current.key,
    baseType: current.baseType,
    config: current.config,
    isCustom: current.isCustom,
  });

  const handlePatch = (patch: Partial<SearchProviderConfig>) => {
    if (isNative) return;
    const resetsVerify = 'apiKey' in patch || 'endpoint' in patch;
    const nextPatch: Partial<SearchProviderConfig> = resetsVerify
      ? {
          ...patch,
          verified: undefined,
          lastCheckMessage: undefined,
          lastCheckError: undefined,
        }
      : patch;
    if (current.isCustom) {
      updateCustomSearchProvider(current.key, { config: nextPatch });
    } else {
      updateSearchConfig(current.baseType as ExternalSearchProviderId, nextPatch);
    }
  };

  const toggleInChain = () => {
    if (inChainIdx >= 0) {
      setSearchFailoverChain(searchFailoverChain.filter((k) => k !== current.key));
    } else {
      setSearchFailoverChain([...searchFailoverChain, current.key]);
    }
  };

  const handleClearConfig = () => {
    if (isNative) return;
    const cleared: Partial<SearchProviderConfig> = {
      apiKey: '',
      endpoint: '',
      maxResults: 5,
      verified: undefined,
      verifiedAt: undefined,
      lastCheckMessage: undefined,
      lastCheckError: undefined,
    };
    if (current.isCustom) {
      updateCustomSearchProvider(current.key, { config: cleared });
    } else {
      updateSearchConfig(current.baseType as ExternalSearchProviderId, cleared);
    }
    clearProviderVerifyCache('search', current.key);
    if (inChainIdx >= 0) {
      setSearchFailoverChain(searchFailoverChain.filter((k) => k !== current.key));
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      {/* 左侧联网搜索提供商 */}
      <div className="lg:col-span-4 vk-card p-3 space-y-2">
        <div className="flex items-center justify-between px-1">
          <span className="text-xs font-semibold" style={{ color: 'var(--vk-text-secondary)' }}>
            搜索引擎 ({allProviders.length})
          </span>
          <button
            type="button"
            onClick={() => {
              const id = addCustomSearchProvider();
              setSelectedKey(id);
            }}
            className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-white"
            style={{ background: 'var(--vk-green)' }}
          >
            <Plus className="w-3.5 h-3.5" />
            添加自定义
          </button>
        </div>

        <div className="space-y-1">
          {allProviders.map((item) => {
            const isItemNative = item.baseType === LLM_NATIVE_SEARCH_ID;
            const sMeta = getExternalSearchProviderMeta(
              isItemNative ? 'tavily' : (item.baseType as ExternalSearchProviderId),
            );
            const isSelected = item.key === current.key;
            const chainIdx = searchFailoverChain.indexOf(item.key);
            const verified = item.config.verified;

            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setSelectedKey(item.key)}
                className="vk-pressable w-full text-left px-3 py-2.5 rounded-xl border transition-colors"
                style={{
                  background: isSelected ? 'var(--vk-green-soft)' : 'transparent',
                  borderColor: isSelected ? 'var(--vk-green)' : 'transparent',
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
                    {!item.isCustom && !isItemNative && isLocalSearchProvider(item.baseType) && (
                      <LocalBadge />
                    )}
                    {chainIdx >= 0 && <FallbackRoleBadge index={chainIdx} />}
                  </div>
                </div>
                <div className="text-[11px] truncate pl-4 mt-0.5" style={{ color: 'var(--vk-text-tertiary)' }}>
                  {isItemNative
                    ? '随当前大模型内置联网检索'
                    : item.isCustom
                      ? item.config.endpoint || '自定义搜索端点'
                      : sMeta.shortDesc}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 右侧独立配置卡片 */}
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
                aria-label="自定义搜索名称"
                value={current.name}
                onChange={(e) => updateCustomSearchProvider(current.key, { name: e.target.value })}
                className="px-2.5 py-1 rounded-lg border bg-transparent text-sm font-semibold"
                style={{ borderColor: 'var(--vk-border)' }}
              />
            ) : (
              <h3 className="vk-section-title text-sm">{current.name}</h3>
            )}

            {checking ? (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium"
                style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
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
            {!isNative && !current.isCustom && meta.docsUrl && (
              <button
                type="button"
                onClick={() => void bridge.openExternalUrl(meta.docsUrl!)}
                className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium"
                style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
                title={meta.requiresKey ? '前往服务商控制台获取密钥' : '前往项目文档'}
              >
                <ExternalLink className="w-3 h-3" />
                {meta.requiresKey ? '获取密钥' : '文档'}
              </button>
            )}
            {!isNative && (
              <button
                type="button"
                onClick={recheckNow}
                disabled={checking}
                title="立即重新检测搜索连通性"
                className="vk-pressable p-1.5 rounded-lg border disabled:opacity-50"
                style={{ borderColor: 'var(--vk-border)' }}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
              </button>
            )}
            {!isNative && (
              <button
                type="button"
                onClick={handleClearConfig}
                title="清空当前搜索配置并移出 Fallback 链"
                className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium border"
                style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
              >
                <Eraser className="w-3.5 h-3.5" />
                清空配置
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
              {inChainIdx >= 0 ? `应用中 (${inChainIdx === 0 ? 'main' : `fallback：${inChainIdx}`})` : '加入 Fallback'}
            </button>
            {current.isCustom && (
              <button
                type="button"
                onClick={() => {
                  deleteCustomSearchProvider(current.key);
                  setSelectedKey(LLM_NATIVE_SEARCH_ID);
                }}
                aria-label="删除自定义搜索"
                className="vk-pressable p-1.5 rounded-lg border"
                style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-red)' }}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {isNative ? (
          <div className="space-y-3 text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
            <p className="leading-relaxed">
              直接调用当前 AI 大模型自身的内置联网检索（支持 Google Gemini、OpenAI、Anthropic Claude、xAI Grok 与通义 Qwen-Omni 等），无需配置外部搜索 API Key。
            </p>
            <div
              className="px-3 py-2.5 rounded-xl border space-y-1.5"
              style={{ background: 'var(--vk-surface-subtle)', borderColor: 'var(--vk-border)' }}
            >
              <div className="font-semibold" style={{ color: 'var(--vk-text-primary)' }}>
                {nativeCapableModels.length > 0
                  ? `已就绪支持原生联网的模型 (${nativeCapableModels.length})：`
                  : '当前 AI 链路中暂无支持原生联网的已配置模型'}
              </div>
              {nativeCapableModels.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {nativeCapableModels.map((ai) => (
                    <span
                      key={ai.key}
                      className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                      style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
                    >
                      {ai.name} · {ai.config.model}
                    </span>
                  ))}
                </div>
              ) : (
                <div className="text-[11px]" style={{ color: 'var(--vk-text-tertiary)' }}>
                  可在「AI 大模型」配置 Gemini / OpenAI / Claude / xAI，或在 Fallback 链添加外置搜索引擎作为备选。
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <label className="block space-y-1">
              <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                API Key {current.isCustom || !meta.requiresKey ? '(可选)' : ''}
              </span>
              <input
                type="password"
                value={current.config.apiKey}
                onChange={(e) => handlePatch({ apiKey: e.target.value })}
                placeholder={current.isCustom ? '需要密钥时填写' : meta.keyPlaceholder}
                className="w-full px-3 py-2 rounded-xl border bg-transparent"
                style={{ borderColor: 'var(--vk-border)' }}
              />
            </label>

            <div className="block space-y-1">
              <span className="font-medium block" style={{ color: 'var(--vk-text-secondary)' }}>
                单次条数
              </span>
              <AppleSelect
                ariaLabel="单次条数"
                size="md"
                className="w-full"
                value={String(current.config.maxResults || 5)}
                options={[
                  { value: '3', label: '3 条' },
                  { value: '5', label: '5 条' },
                  { value: '8', label: '8 条' },
                ]}
                onChange={(val) => handlePatch({ maxResults: Number(val) || 5 })}
              />
            </div>

            <label className="block space-y-1 md:col-span-2">
              <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                搜索端点 {current.isCustom || current.baseType === 'searxng' ? '(必填)' : '(可选)'}
              </span>
              <input
                type="text"
                value={current.config.endpoint}
                onChange={(e) => handlePatch({ endpoint: e.target.value })}
                placeholder={
                  current.isCustom
                    ? '完整搜索 API 端点（支持 Tavily / 博查 / Brave / SearXNG URL）'
                    : meta.endpointPlaceholder
                }
                className="w-full px-3 py-2 rounded-xl border bg-transparent"
                style={{ borderColor: 'var(--vk-border)' }}
              />
            </label>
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
