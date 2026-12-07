import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Plus, ShieldCheck } from 'lucide-react';
import { getSttProviderMeta } from '../../config/stt-providers';
import { getPlatformBridge } from '../../services/platform';
import {
  isLocalSttProvider,
  listAllSttProviders,
} from '../../services/provider-registry';
import { normalizeAzureEndpoint } from '../../services/stt/azure';
import { useAppStore } from '../../store/app-store';
import { useRuntimeStore } from '../../store/runtime-store';
import { useProviderSlice } from '../../store/useProviderSlice';
import type { SttProviderConfig, SttProviderId } from '../../types/domain';
import {
  APPLE_SPRING_CRISP,
  AppleSelect,
  LocalBadge,
} from '../SpringPrimitives';
import { ProviderDetailHeader, ProviderListItem } from './ProviderShell';
import { clearProviderVerifyCache, useSttAutoVerify } from './useAutoVerify';

export function SttProvidersPanel() {
  const bridge = getPlatformBridge();
  const slice = useProviderSlice();
  const { activeSttId, sttFailoverChain } = slice;
  const updateSttConfig = useAppStore((s) => s.updateSttConfig);
  const addCustomSttProvider = useAppStore((s) => s.addCustomSttProvider);
  const updateCustomSttProvider = useAppStore((s) => s.updateCustomSttProvider);
  const deleteCustomSttProvider = useAppStore((s) => s.deleteCustomSttProvider);
  const setSttFailoverChain = useAppStore((s) => s.setSttFailoverChain);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);

  const allProviders = listAllSttProviders(slice, bridge.isDesktop);
  const [selectedKey, setSelectedKey] = useState<string>(sttFailoverChain[0] ?? activeSttId);
  const [cmdMsg, setCmdMsg] = useState<string | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);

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
    if (recordingStatus !== 'idle') {
      setFallbackNotice('当前正在录音，STT Fallback 链的调整将在下一次录音时生效。');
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
      if (recordingStatus !== 'idle') {
        setFallbackNotice('当前正在录音，STT Fallback 链的调整将在下一次录音时生效。');
      }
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
            return (
              <ProviderListItem
                key={item.key}
                name={item.name}
                subtitle={item.isCustom ? item.config.endpoint || '自定义 REST 接口' : pMeta.shortDesc}
                selected={item.key === current.key}
                verified={item.config.verified}
                chainIdx={sttFailoverChain.indexOf(item.key)}
                accentColor="var(--vk-accent)"
                softBg="var(--vk-accent-soft)"
                badges={!item.isCustom && isLocalSttProvider(item.baseId) ? <LocalBadge /> : undefined}
                onClick={() => {
                  setSelectedKey(item.key);
                  setCmdMsg(null);
                }}
              />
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
        <ProviderDetailHeader
          name={current.name}
          customNameValue={current.rawName}
          customNamePlaceholder="自定义 STT"
          isCustom={current.isCustom}
          customNameAriaLabel="自定义 STT 名称"
          onCustomNameChange={(name) => updateCustomSttProvider(current.key, { name })}
          checking={checking}
          verified={current.config.verified}
          checkingTone="accent"
          docsUrl={meta.docsUrl}
          docsLabel="获取密钥"
          docsTitle="前往服务商控制台获取密钥"
          onOpenDocs={meta.docsUrl ? () => void bridge.openExternalUrl(meta.docsUrl!) : undefined}
          recheckTitle="立即重新检测连通性"
          onRecheck={recheckNow}
          clearTitle="清空当前提供商配置并移出 Fallback 链"
          onClearConfig={handleClearConfig}
          inChainIdx={inChainIdx}
          onToggleChain={toggleInChain}
          deleteLabel="删除自定义 STT"
          onDeleteCustom={() => {
            const fallbackKey =
              allProviders.find((p) => p.key !== current.key)?.key ?? activeSttId;
            deleteCustomSttProvider(current.key);
            setSelectedKey(fallbackKey);
          }}
        />

        {fallbackNotice && (
          <div
            className="px-3 py-2 rounded-xl text-xs font-medium"
            style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
          >
            {fallbackNotice}
          </div>
        )}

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
