import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Check, CheckCircle2, AlertCircle, Eraser, ExternalLink, Loader2, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { getSttProviderMeta } from '../../config/stt-providers';
import { getPlatformBridge } from '../../services/platform';
import {
  isLocalSttProvider,
  listAllSttProviders,
} from '../../services/provider-registry';
import { normalizeAzureEndpoint } from '../../services/stt/azure';
import { useAppStore } from '../../store/app-store';
import type { SttProviderConfig, SttProviderId } from '../../types/domain';
import {
  APPLE_SPRING_CRISP,
  AppleSelect,
  FallbackRoleBadge,
  LocalBadge,
} from '../SpringPrimitives';
import { clearProviderVerifyCache, useSttAutoVerify } from './useAutoVerify';

export function SttProvidersPanel() {
  const bridge = getPlatformBridge();
  const sttEnabled = useAppStore((s) => s.sttEnabled);
  const activeSttId = useAppStore((s) => s.activeSttId);
  const sttConfigs = useAppStore((s) => s.sttConfigs);
  const updateSttConfig = useAppStore((s) => s.updateSttConfig);
  const customSttProviders = useAppStore((s) => s.customSttProviders);
  const addCustomSttProvider = useAppStore((s) => s.addCustomSttProvider);
  const updateCustomSttProvider = useAppStore((s) => s.updateCustomSttProvider);
  const deleteCustomSttProvider = useAppStore((s) => s.deleteCustomSttProvider);
  const sttFailoverChain = useAppStore((s) => s.sttFailoverChain);
  const setSttFailoverChain = useAppStore((s) => s.setSttFailoverChain);
  const aiEnabled = useAppStore((s) => s.aiEnabled);
  const activeAiId = useAppStore((s) => s.activeAiId);
  const aiConfigs = useAppStore((s) => s.aiConfigs);
  const customAiProviders = useAppStore((s) => s.customAiProviders);
  const aiFailoverChain = useAppStore((s) => s.aiFailoverChain);
  const searchConfigs = useAppStore((s) => s.searchConfigs);
  const customSearchProviders = useAppStore((s) => s.customSearchProviders);
  const searchFailoverChain = useAppStore((s) => s.searchFailoverChain);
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

  const allProviders = listAllSttProviders(slice, bridge.isDesktop);
  const [selectedKey, setSelectedKey] = useState<string>(sttFailoverChain[0] ?? activeSttId);
  const [cmdMsg, setCmdMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!allProviders.some((p) => p.key === selectedKey)) {
      setSelectedKey(allProviders[0]?.key ?? activeSttId);
    }
  }, [allProviders.length, selectedKey, activeSttId]);

  const current = allProviders.find((p) => p.key === selectedKey) ?? allProviders[0];
  const meta = getSttProviderMeta(current.baseId);
  const inChainIdx = sttFailoverChain.indexOf(current.key);

  const { checking, discovering, discoverNote, recheckNow } = useSttAutoVerify({
    providerKey: current.key,
    baseId: current.baseId,
    config: current.config,
    isCustom: current.isCustom,
  });

  const handlePatch = (patch: Partial<SttProviderConfig>) => {
    setCmdMsg(null);
    const nextPatch: Partial<SttProviderConfig> = {
      ...patch,
      verified: undefined,
      lastCheckMessage: undefined,
      lastCheckError: undefined,
    };
    if (current.isCustom) {
      updateCustomSttProvider(current.key, { config: nextPatch });
    } else {
      updateSttConfig(current.baseId as SttProviderId, nextPatch);
    }
  };

  const toggleInChain = () => {
    if (inChainIdx >= 0) {
      setSttFailoverChain(sttFailoverChain.filter((k) => k !== current.key));
    } else {
      setSttFailoverChain([...sttFailoverChain, current.key]);
    }
  };

  const handleClearConfig = () => {
    setCmdMsg(null);
    const cleared: Partial<SttProviderConfig> = {
      apiKey: '',
      appId: '',
      apiSecret: '',
      region: current.baseId === 'azure-china' ? 'chinaeast2' : current.baseId === 'azure-global' ? 'eastus' : '',
      endpoint: current.isCustom ? '' : (meta.defaultEndpoint ?? ''),
      model: current.baseId === 'local-whisper' ? (meta.defaultModel ?? 'ggml-base-q5_1') : '',
      command: '',
      cachedModels: undefined,
      verified: undefined,
      verifiedAt: undefined,
      lastCheckMessage: undefined,
      lastCheckError: undefined,
    };
    if (current.isCustom) {
      updateCustomSttProvider(current.key, { config: cleared });
    } else {
      updateSttConfig(current.baseId as SttProviderId, cleared);
    }
    clearProviderVerifyCache('stt', current.key);
    if (inChainIdx >= 0) {
      setSttFailoverChain(sttFailoverChain.filter((k) => k !== current.key));
    }
  };

  const azurePreview =
    current.baseId === 'azure-china' || current.baseId === 'azure-global'
      ? normalizeAzureEndpoint(current.baseId, current.config.region, current.config.endpoint)
      : null;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      {/* 左侧提供商列表 */}
      <div className="lg:col-span-4 vk-card p-3 space-y-2">
        <div className="flex items-center justify-between px-1">
          <span className="text-xs font-semibold" style={{ color: 'var(--vk-text-secondary)' }}>
            STT 提供商 ({allProviders.length})
          </span>
          <button
            type="button"
            onClick={() => {
              const id = addCustomSttProvider();
              setSelectedKey(id);
            }}
            className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-white"
            style={{ background: 'var(--vk-accent)' }}
          >
            <Plus className="w-3.5 h-3.5" />
            添加自定义
          </button>
        </div>

        <div className="space-y-1 max-h-[540px] overflow-y-auto pr-0.5">
          {allProviders.map((item) => {
            const pMeta = getSttProviderMeta(item.baseId);
            const isSelected = item.key === current.key;
            const chainIdx = sttFailoverChain.indexOf(item.key);
            const verified = item.config.verified;

            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setSelectedKey(item.key);
                  setCmdMsg(null);
                }}
                className="vk-pressable w-full text-left px-3 py-2.5 rounded-xl border transition-colors"
                style={{
                  background: isSelected ? 'var(--vk-accent-soft)' : 'transparent',
                  borderColor: isSelected ? 'var(--vk-accent)' : 'transparent',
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
                    {!item.isCustom && isLocalSttProvider(item.baseId) && <LocalBadge />}
                    {chainIdx >= 0 && <FallbackRoleBadge index={chainIdx} />}
                  </div>
                </div>
                <div className="text-[11px] truncate pl-4 mt-0.5" style={{ color: 'var(--vk-text-tertiary)' }}>
                  {item.isCustom ? item.config.endpoint || '自定义 REST 接口' : pMeta.shortDesc}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 右侧详细配置（自动保存 + 自动检测） */}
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
                aria-label="自定义 STT 名称"
                value={current.name}
                onChange={(e) => updateCustomSttProvider(current.key, { name: e.target.value })}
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
            {!current.isCustom && meta.docsUrl && (
              <button
                type="button"
                onClick={() => void bridge.openExternalUrl(meta.docsUrl!)}
                className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium"
                style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
                title="前往服务商控制台获取密钥"
              >
                <ExternalLink className="w-3 h-3" />
                获取密钥
              </button>
            )}
            <button
              type="button"
              onClick={recheckNow}
              disabled={checking}
              title="立即重新检测连通性"
              className="vk-pressable p-1.5 rounded-lg border disabled:opacity-50"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={handleClearConfig}
              title="清空当前提供商配置并移出 Fallback 链"
              className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium border"
              style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
            >
              <Eraser className="w-3.5 h-3.5" />
              清空配置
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
              {inChainIdx >= 0 ? `应用中 (${inChainIdx === 0 ? 'main' : `fallback：${inChainIdx}`})` : '加入 Fallback'}
            </button>
            {current.isCustom && (
              <button
                type="button"
                onClick={() => {
                  const fallbackKey =
                    allProviders.find((p) => p.key !== current.key)?.key ?? activeSttId;
                  deleteCustomSttProvider(current.key);
                  setSelectedKey(fallbackKey);
                }}
                aria-label="删除自定义 STT"
                className="vk-pressable p-1.5 rounded-lg border"
                style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-red)' }}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {meta.fields.map((field) => {
            if (field.key === 'model' && meta.supportsModelDiscovery) {
              return (
                <div key={field.key} className="block text-xs space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                      {field.label}
                    </span>
                    {discovering && (
                      <span className="text-[11px]" style={{ color: 'var(--vk-accent)' }}>
                        正在扫描模型…
                      </span>
                    )}
                    {!discovering && discoverNote && (
                      <span className="text-[11px]" style={{ color: 'var(--vk-text-tertiary)' }}>
                        {discoverNote}
                      </span>
                    )}
                  </div>
                  {current.config.cachedModels && current.config.cachedModels.length > 0 && (
                    <AppleSelect
                      ariaLabel="可用语音模型列表"
                      size="md"
                      className="w-full mb-1.5"
                      placeholder={`选择模型 (${current.config.cachedModels.length})`}
                      value={
                        current.config.cachedModels.some((m) => m.id === current.config.model)
                          ? current.config.model
                          : ''
                      }
                      options={current.config.cachedModels.map((m) => ({
                        value: m.id,
                        label: `${m.id}${m.source === 'local' ? ' [本地]' : m.isSpeechModel ? ' [语音]' : ''}`,
                      }))}
                      onChange={(val) => {
                        if (val) handlePatch({ model: val });
                      }}
                    />
                  )}
                  <input
                    type="text"
                    value={current.config.model}
                    onChange={(e) => handlePatch({ model: e.target.value })}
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
                  value={current.config[field.key]}
                  onChange={(e) => handlePatch({ [field.key]: e.target.value })}
                  placeholder={field.placeholder}
                  className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                  style={{ borderColor: 'var(--vk-border)' }}
                />
              </label>
            );
          })}
        </div>

        {current.baseId === 'local-command' && bridge.isDesktop && (
          <div className="flex items-center justify-between gap-2 text-xs">
            <span style={{ color: 'var(--vk-text-secondary)' }}>
              本地命令行模板需经过系统安全弹窗授权方可运行。
            </span>
            <button
              type="button"
              onClick={() => {
                void bridge
                  .saveLocalSttCommand(current.config.command)
                  .then((ok) =>
                    setCmdMsg(ok ? '已授权该本地执行命令。' : '已取消授权本地命令。'),
                  )
                  .catch((err) => setCmdMsg(err instanceof Error ? err.message : String(err)));
              }}
              className="vk-pressable inline-flex items-center gap-1 px-3 py-1.5 rounded-xl font-semibold text-white shrink-0"
              style={{ background: 'var(--vk-accent)' }}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              授权命令
            </button>
          </div>
        )}

        {cmdMsg && (
          <div
            className="px-3 py-2 rounded-xl text-xs"
            style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
          >
            {cmdMsg}
          </div>
        )}

        {azurePreview?.autoCorrectedFrom === 'sts-issuetoken' && (
          <div
            className="px-3 py-2 rounded-xl text-xs"
            style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
          >
            已自动转换 Azure 令牌端点为语音识别端点：<code>{azurePreview.baseUrl}</code>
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
