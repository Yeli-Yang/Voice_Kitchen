import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Plus, X } from 'lucide-react';
import { resolveAiNativeWebSearchDetail } from '../../config/ai-providers';
import { getExternalSearchProviderMeta, LLM_NATIVE_SEARCH_ID } from '../../services/ai/web-search';
import { getPlatformBridge } from '../../services/platform';
import {
  getEffectiveAiChain,
  inferCustomSearchBaseType,
  isLocalSearchProvider,
  isSearchConfigComplete,
  listAllSearchProviders,
} from '../../services/provider-registry';
import { useAppStore } from '../../store/app-store';
import { useRuntimeStore } from '../../store/runtime-store';
import { useProviderSlice } from '../../store/useProviderSlice';
import type { ExternalSearchProviderId, SearchProviderConfig } from '../../types/domain';
import {
  APPLE_SPRING_CRISP,
  AppleSelect,
  LocalBadge,
} from '../SpringPrimitives';
import { ProviderDetailHeader, ProviderListItem } from './ProviderShell';
import {
  clearProviderManuallyRemoved,
  clearProviderVerifyCache,
  markProviderManuallyRemoved,
  useSearchAutoVerify,
} from './useAutoVerify';

export function SearchProvidersPanel() {
  const bridge = getPlatformBridge();
  const slice = useProviderSlice();
  const { searchFailoverChain } = slice;
  const updateSearchConfig = useAppStore((s) => s.updateSearchConfig);
  const addCustomSearchProvider = useAppStore((s) => s.addCustomSearchProvider);
  const updateCustomSearchProvider = useAppStore((s) => s.updateCustomSearchProvider);
  const deleteCustomSearchProvider = useAppStore((s) => s.deleteCustomSearchProvider);
  const setSearchFailoverChain = useAppStore((s) => s.setSearchFailoverChain);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const summarizingSessionId = useRuntimeStore((s) => s.summarizingSessionId);

  const allProviders = listAllSearchProviders(slice, bridge.isDesktop);
  const [selectedKey, setSelectedKey] = useState<string>(
    () =>
      searchFailoverChain.find((k) => allProviders.some((p) => p.key === k)) ??
      allProviders[0]?.key ??
      LLM_NATIVE_SEARCH_ID,
  );
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);

  useEffect(() => {
    if (recordingStatus === 'idle' && !summarizingSessionId) {
      setFallbackNotice(null);
    }
  }, [recordingStatus, summarizingSessionId]);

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
    (ai) => resolveAiNativeWebSearchDetail(ai.baseId, ai.config).supported,
  );
  const isCurrentComplete =
    (!current.isCustom || Boolean(current.config.endpoint.trim())) &&
    isSearchConfigComplete(current.baseType, current.config, slice, bridge.isDesktop);
  const inferredCustomProtocol = current.isCustom
    ? inferCustomSearchBaseType(current.config.endpoint)
    : null;
  const searchProtocolLabel: Record<ExternalSearchProviderId, string> = {
    tavily: 'Tavily 协议',
    bocha: '博查协议',
    brave: 'Brave 协议',
    querit: 'Querit 协议',
    searxng: 'SearXNG 协议',
  };

  const { checking, recheckNow, flushAutoVerify } = useSearchAutoVerify({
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
      markProviderManuallyRemoved('search', current.key);
      setSearchFailoverChain(searchFailoverChain.filter((k) => k !== current.key));
    } else {
      if (!isCurrentComplete) return;
      clearProviderManuallyRemoved('search', current.key);
      setSearchFailoverChain([...searchFailoverChain, current.key]);
    }
    if (recordingStatus !== 'idle' || summarizingSessionId) {
      setFallbackNotice('当前正在录音或生成总结，联网搜索 Fallback 链的调整将在下次总结时生效。');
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
    clearProviderManuallyRemoved('search', current.key);
    if (inChainIdx >= 0) {
      setSearchFailoverChain(searchFailoverChain.filter((k) => k !== current.key));
      if (recordingStatus !== 'idle' || summarizingSessionId) {
        setFallbackNotice('当前正在录音或生成总结，联网搜索 Fallback 链的调整将在下次总结时生效。');
      }
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      {/* 左侧联网搜索提供商 */}
      <div className="lg:col-span-4 vk-card p-3 space-y-2">
        <div className="flex items-center justify-between px-1">
          <span className="text-xs font-semibold" style={{ color: 'var(--vk-text-secondary)' }}>
            联网搜索 ({allProviders.length})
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

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-1 gap-1.5 lg:gap-1 max-h-[200px] lg:max-h-[540px] overflow-y-auto pr-0.5">
          {allProviders.map((item) => {
            const isItemNative = item.baseType === LLM_NATIVE_SEARCH_ID;
            const sMeta = getExternalSearchProviderMeta(
              isItemNative ? 'tavily' : (item.baseType as ExternalSearchProviderId),
            );
            return (
              <ProviderListItem
                key={item.key}
                name={item.name}
                subtitle={
                  isItemNative
                    ? '使用当前大模型原生联网'
                    : item.isCustom
                      ? item.config.endpoint || '自定义 Endpoint'
                      : sMeta.shortDesc
                }
                selected={item.key === current.key}
                verified={item.config.verified}
                chainIdx={searchFailoverChain.indexOf(item.key)}
                accentColor="var(--vk-green)"
                softBg="var(--vk-green-soft)"
                badges={
                  !item.isCustom && !isItemNative && isLocalSearchProvider(item.baseType) ? (
                    <LocalBadge />
                  ) : undefined
                }
                onClick={() => setSelectedKey(item.key)}
              />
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
        className="lg:col-span-8 vk-card p-3.5 sm:p-5 space-y-4"
      >
        <ProviderDetailHeader
          name={current.name}
          customNameValue={current.rawName}
          customNamePlaceholder="自定义搜索"
          isCustom={current.isCustom}
          customNameAriaLabel="自定义搜索名称"
          onCustomNameChange={(name) => updateCustomSearchProvider(current.key, { name })}
          checking={checking}
          verified={current.config.verified}
          checkingTone="accent"
          extraBadges={
            current.isCustom && !isNative ? (
              <span
                className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
              >
                {searchProtocolLabel[current.baseType as ExternalSearchProviderId] ??
                  searchProtocolLabel[inferredCustomProtocol ?? 'searxng']}
              </span>
            ) : undefined
          }
          docsUrl={!isNative ? meta.docsUrl : undefined}
          docsLabel={meta.requiresKey ? '获取 API Key' : '文档'}
          docsTitle={meta.requiresKey ? '前往服务商控制台获取 API Key' : '查看文档'}
          onOpenDocs={
            !isNative && meta.docsUrl
              ? () => void bridge.openExternalUrl(meta.docsUrl!)
              : undefined
          }
          showRecheck={!isNative}
          recheckTitle="立即重新检测搜索连通性"
          onRecheck={recheckNow}
          showClearConfig={!isNative}
          clearTitle="清空当前搜索配置并移出 Fallback 链"
          onClearConfig={handleClearConfig}
          inChainIdx={inChainIdx}
          canAddToChain={isCurrentComplete}
          masterDisabled={isNative ? !slice.aiEnabled || nativeCapableModels.length === 0 : false}
          addDisabledReason={
            isNative
              ? '当前大模型 Fallback 链中暂无支持原生联网的模型'
              : current.isCustom && !current.config.endpoint.trim()
                ? '请先填写自定义搜索 Endpoint 后再加入 Fallback'
                : current.baseType === 'searxng'
                  ? '请先填写搜索 Endpoint 后再加入 Fallback'
                  : '请先填写 API Key 后再加入 Fallback'
          }
          onToggleChain={toggleInChain}
          deleteLabel="删除自定义搜索"
          onDeleteCustom={() => {
            const fallbackKey =
              allProviders.find((p) => p.key !== current.key)?.key ?? LLM_NATIVE_SEARCH_ID;
            clearProviderVerifyCache('search', current.key);
            clearProviderManuallyRemoved('search', current.key);
            deleteCustomSearchProvider(current.key);
            setSelectedKey(fallbackKey);
          }}
        />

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

        {isNative ? (
          <div className="space-y-3 text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
            <p className="leading-relaxed">
              直接调用当前大模型原生联网检索（Gemini / OpenAI / Claude / xAI / DeepSeek Flash / 通义 Qwen-Omni / Groq gpt-oss），无需额外配置 API Key。
            </p>
            <div
              className="px-3 py-2.5 rounded-xl border space-y-1.5"
              style={{ background: 'var(--vk-surface-subtle)', borderColor: 'var(--vk-border)' }}
            >
              <div className="font-semibold" style={{ color: 'var(--vk-text-primary)' }}>
                {nativeCapableModels.length > 0
                  ? `已就绪支持原生联网的模型 (${nativeCapableModels.length})：`
                  : '当前大模型 Fallback 链中暂无支持原生联网的已配置模型'}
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
                  可在「服务配置 → 大模型」配置支持原生联网的模型，或在 Fallback 链中添加外置搜索引擎。
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <label className="block space-y-1">
              <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                API Key {current.isCustom || !meta.requiresKey ? '（可选）' : ''}
              </span>
              <input
                type="password"
                value={current.config.apiKey}
                onChange={(e) => handlePatch({ apiKey: e.target.value })}
                placeholder={current.isCustom ? '需要 API Key 时填写' : meta.keyPlaceholder}
                className="vk-input w-full px-3 py-2 rounded-xl"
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
                Endpoint {current.isCustom || current.baseType === 'searxng' ? '（必填）' : '（可选）'}
              </span>
              <input
                type="text"
                value={current.config.endpoint}
                onChange={(e) => handlePatch({ endpoint: e.target.value })}
                onBlur={flushAutoVerify}
                placeholder={
                  current.isCustom
                    ? '完整搜索 Endpoint（支持 Querit / Tavily / 博查 / Brave / SearXNG）'
                    : meta.endpointPlaceholder
                }
                className="vk-input w-full px-3 py-2 rounded-xl"
              />
            </label>

            {current.isCustom && (
              <div className="block space-y-1 md:col-span-2">
                <span className="font-medium block" style={{ color: 'var(--vk-text-secondary)' }}>
                  接口协议（随 Endpoint 自动识别，也可手动指定）
                </span>
                <AppleSelect
                  ariaLabel="自定义搜索接口协议"
                  size="md"
                  className="w-full"
                  value={current.baseType}
                  options={[
                    { value: 'querit', label: 'Querit（POST JSON · { query, count }）' },
                    { value: 'tavily', label: 'Tavily（POST JSON · { query, max_results }）' },
                    { value: 'bocha', label: '博查（POST JSON · { query, count }）' },
                    { value: 'brave', label: 'Brave（GET · ?q=...&count=...）' },
                    { value: 'searxng', label: 'SearXNG（GET · ?q=...&format=json）' },
                  ]}
                  onChange={(val) =>
                    updateCustomSearchProvider(current.key, {
                      baseType: val as ExternalSearchProviderId,
                      config: {
                        verified: undefined,
                        lastCheckMessage: undefined,
                        lastCheckError: undefined,
                      },
                    })
                  }
                />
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
