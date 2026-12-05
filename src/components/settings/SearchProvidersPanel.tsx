import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, Check, CheckCircle2, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { EXTERNAL_SEARCH_PROVIDERS, getExternalSearchProviderMeta } from '../../services/ai/web-search';
import { listAllSearchProviders, resolveSearchProvider } from '../../services/provider-registry';
import { useAppStore } from '../../store/app-store';
import type { ExternalSearchProviderId, SearchProviderConfig } from '../../types/domain';
import { APPLE_SPRING_CRISP } from '../SpringPrimitives';
import { useSearchAutoVerify } from './useAutoVerify';

export function SearchProvidersPanel() {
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

  const allProviders = listAllSearchProviders(slice);
  const [selectedKey, setSelectedKey] = useState<string>(
    searchFailoverChain[0] ?? settings.webSearch.externalProvider ?? 'tavily',
  );

  useEffect(() => {
    if (!allProviders.some((p) => p.key === selectedKey)) {
      setSelectedKey(allProviders[0]?.key ?? 'tavily');
    }
  }, [allProviders.length, selectedKey]);

  const current = resolveSearchProvider(slice, selectedKey) ?? allProviders[0];
  const meta = getExternalSearchProviderMeta(current.baseType);
  const inChainIdx = searchFailoverChain.indexOf(current.key);

  const { checking, recheckNow } = useSearchAutoVerify({
    providerKey: current.key,
    baseType: current.baseType,
    config: current.config,
    isCustom: current.isCustom,
  });

  const handlePatch = (patch: Partial<SearchProviderConfig>) => {
    if (current.isCustom) {
      updateCustomSearchProvider(current.key, { config: patch });
    } else {
      updateSearchConfig(current.baseType, patch);
    }
  };

  const toggleInChain = () => {
    if (inChainIdx >= 0) {
      setSearchFailoverChain(searchFailoverChain.filter((k) => k !== current.key));
    } else {
      setSearchFailoverChain([...searchFailoverChain, current.key]);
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
              const id = addCustomSearchProvider('searxng');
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
            const sMeta = getExternalSearchProviderMeta(item.baseType);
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
                  {chainIdx >= 0 && (
                    <span
                      className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                      style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
                    >
                      {chainIdx === 0 ? '主用' : `备#${chainIdx + 1}`}
                    </span>
                  )}
                </div>
                <div className="text-[11px] truncate pl-4 mt-0.5" style={{ color: 'var(--vk-text-tertiary)' }}>
                  {item.isCustom ? item.config.endpoint || sMeta.name : sMeta.shortDesc}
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
                  deleteCustomSearchProvider(current.key);
                  setSelectedKey('tavily');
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

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          {current.isCustom && (
            <label className="block space-y-1 md:col-span-2">
              <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                兼容协议类型
              </span>
              <select
                value={current.baseType}
                onChange={(e) =>
                  updateCustomSearchProvider(current.key, {
                    baseType: e.target.value as ExternalSearchProviderId,
                  })
                }
                className="w-full px-3 py-2 rounded-xl border bg-transparent"
                style={{ borderColor: 'var(--vk-border)' }}
              >
                {EXTERNAL_SEARCH_PROVIDERS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="block space-y-1">
            <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
              API Key {!meta.requiresKey ? '(可选)' : ''}
            </span>
            <input
              type="password"
              value={current.config.apiKey}
              onChange={(e) => handlePatch({ apiKey: e.target.value })}
              placeholder={meta.keyPlaceholder}
              className="w-full px-3 py-2 rounded-xl border bg-transparent"
              style={{ borderColor: 'var(--vk-border)' }}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
              单次条数
            </span>
            <select
              value={current.config.maxResults || 5}
              onChange={(e) => handlePatch({ maxResults: Number(e.target.value) || 5 })}
              className="w-full px-3 py-2 rounded-xl border bg-transparent"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <option value={3}>3 条</option>
              <option value={5}>5 条</option>
              <option value={8}>8 条</option>
            </select>
          </label>

          <label className="block space-y-1 md:col-span-2">
            <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
              搜索端点 {current.baseType === 'searxng' ? '(必填)' : '(可选)'}
            </span>
            <input
              type="text"
              value={current.config.endpoint}
              onChange={(e) => handlePatch({ endpoint: e.target.value })}
              placeholder={meta.endpointPlaceholder}
              className="w-full px-3 py-2 rounded-xl border bg-transparent"
              style={{ borderColor: 'var(--vk-border)' }}
            />
          </label>
        </div>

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
