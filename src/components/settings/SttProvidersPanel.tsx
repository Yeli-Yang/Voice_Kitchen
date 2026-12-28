import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, DownloadCloud, Loader2, Plus, ShieldCheck, Trash2, X } from 'lucide-react';
import { AZURE_SPEECH_REGIONS, getSttProviderMeta } from '../../config/stt-providers';
import { getPlatformBridge } from '../../services/platform';
import {
  isLocalSttProvider,
  isSttConfigComplete,
  listAllSttProviders,
} from '../../services/provider-registry';
import { normalizeAzureEndpoint } from '../../services/stt/azure';
import { useAppStore } from '../../store/app-store';
import { useRuntimeStore } from '../../store/runtime-store';
import { useProviderSlice } from '../../store/useProviderSlice';
import type { SttProviderConfig, SttProviderId } from '../../types/domain';
import {
  APPLE_SPRING_CRISP,
  AppleConfirmDialog,
  AppleSelect,
  LocalBadge,
} from '../SpringPrimitives';
import { ProviderDetailHeader, ProviderListItem } from './ProviderShell';
import {
  clearProviderManuallyRemoved,
  clearProviderVerifyCache,
  markProviderManuallyRemoved,
  useSttAutoVerify,
} from './useAutoVerify';

export function SttProvidersPanel() {
  const bridge = getPlatformBridge();
  const slice = useProviderSlice();
  const { activeSttId, sttEnabled, sttFailoverChain } = slice;
  const setSttEnabled = useAppStore((s) => s.setSttEnabled);
  const updateSttConfig = useAppStore((s) => s.updateSttConfig);
  const addCustomSttProvider = useAppStore((s) => s.addCustomSttProvider);
  const updateCustomSttProvider = useAppStore((s) => s.updateCustomSttProvider);
  const deleteCustomSttProvider = useAppStore((s) => s.deleteCustomSttProvider);
  const setSttFailoverChain = useAppStore((s) => s.setSttFailoverChain);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const retranscribingSessionId = useRuntimeStore((s) => s.retranscribingSessionId);

  const allProviders = listAllSttProviders(slice, bridge.isDesktop);
  const [selectedKey, setSelectedKey] = useState<string>(
    () =>
      sttFailoverChain.find((k) => allProviders.some((p) => p.key === k)) ??
      allProviders[0]?.key ??
      activeSttId,
  );
  const [cmdMsg, setCmdMsg] = useState<string | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [confirmUninstallWhisper, setConfirmUninstallWhisper] = useState(false);
  const [whisperStatus, setWhisperStatus] = useState<{
    installed: boolean;
    binaryReady: boolean;
    modelReady: boolean;
    models: string[];
    installDir: string;
  } | null>(null);
  const [whisperInstalling, setWhisperInstalling] = useState(false);
  const [whisperProgress, setWhisperProgress] = useState<{ percent: number; message: string } | null>(null);
  const [customRegionOpen, setCustomRegionOpen] = useState(false);

  useEffect(() => {
    if (recordingStatus === 'idle') {
      setFallbackNotice(null);
    }
  }, [recordingStatus]);

  useEffect(() => {
    if (!bridge.isDesktop || !bridge.getLocalWhisperStatus) return;
    void bridge
      .getLocalWhisperStatus()
      .then((st) => {
        setWhisperStatus(st);
        const store = useAppStore.getState();
        if (st.installed && st.models.length > 0) {
          const existingModel = store.sttConfigs['local-whisper']?.model?.trim() ?? '';
          const keptModel = st.models.includes(existingModel) ? existingModel : st.models[0];
          store.updateSttConfig('local-whisper', {
            cachedModels: st.models.map((m) => ({ id: m, source: 'local', isSpeechModel: true })),
            model: keptModel,
            verified: true,
          });
        } else {
          store.updateSttConfig('local-whisper', {
            cachedModels: undefined,
            verified: undefined,
            lastCheckMessage: undefined,
            lastCheckError: undefined,
          });
          if (store.sttFailoverChain.includes('local-whisper')) {
            store.setSttFailoverChain(store.sttFailoverChain.filter((k) => k !== 'local-whisper'));
          }
        }
      })
      .catch(() => {});
  }, [bridge]);

  useEffect(() => {
    if (!allProviders.some((p) => p.key === selectedKey)) {
      setSelectedKey(allProviders[0]?.key ?? activeSttId);
    }
  }, [allProviders.length, selectedKey, activeSttId]);

  const current = allProviders.find((p) => p.key === selectedKey) ?? allProviders[0];
  const meta = getSttProviderMeta(current.baseId);
  const inChainIdx = sttFailoverChain.indexOf(current.key);
  const isCurrentComplete = isSttConfigComplete(current.baseId, current.config, bridge.isDesktop);
  const canUninstallWhisper =
    !whisperInstalling && recordingStatus === 'idle' && !retranscribingSessionId;

  const { checking, discovering, discoverNote, recheckNow, flushAutoVerify } = useSttAutoVerify({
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
      markProviderManuallyRemoved('stt', current.key);
      setSttFailoverChain(sttFailoverChain.filter((k) => k !== current.key));
    } else {
      if (!isCurrentComplete) return;
      clearProviderManuallyRemoved('stt', current.key);
      setSttFailoverChain([...sttFailoverChain, current.key]);
    }
    if (recordingStatus !== 'idle') {
      setFallbackNotice('当前正在录音，STT Fallback 链的调整将在下次录音时生效。');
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
    clearProviderManuallyRemoved('stt', current.key);
    if (inChainIdx >= 0) {
      setSttFailoverChain(sttFailoverChain.filter((k) => k !== current.key));
      if (recordingStatus !== 'idle') {
        setFallbackNotice('当前正在录音，STT Fallback 链的调整将在下次录音时生效。');
      }
    }
  };

  const handleUninstallWhisper = () => {
    setConfirmUninstallWhisper(false);
    if (!bridge.uninstallLocalWhisper) return;
    void bridge
      .uninstallLocalWhisper()
      .then((st) => {
        setWhisperStatus(st);
        updateSttConfig('local-whisper', {
          cachedModels: undefined,
          verified: undefined,
          lastCheckMessage: undefined,
          lastCheckError: undefined,
        });
        clearProviderVerifyCache('stt', 'local-whisper');
        clearProviderManuallyRemoved('stt', 'local-whisper');
        const latestChain = useAppStore.getState().sttFailoverChain;
        setSttFailoverChain(latestChain.filter((k) => k !== 'local-whisper'));
        setCmdMsg('已卸载本地 Whisper 引擎与模型。');
      })
      .catch((err) => setCmdMsg(err instanceof Error ? err.message : String(err)));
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
            STT 服务商 ({allProviders.length})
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

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-1 gap-1.5 lg:gap-1 max-h-[200px] lg:max-h-[540px] overflow-y-auto pr-0.5">
          {allProviders.map((item) => {
            const pMeta = getSttProviderMeta(item.baseId);
            return (
              <ProviderListItem
                key={item.key}
                name={item.name}
                subtitle={item.isCustom ? item.config.endpoint || '自定义 Endpoint' : pMeta.shortDesc}
                selected={item.key === current.key}
                verified={item.config.verified}
                chainIdx={sttFailoverChain.indexOf(item.key)}
                accentColor="var(--vk-accent)"
                softBg="var(--vk-accent-soft)"
                badges={!item.isCustom && isLocalSttProvider(item.baseId) ? <LocalBadge /> : undefined}
                onClick={() => {
                  setSelectedKey(item.key);
                  setCmdMsg(null);
                  setCustomRegionOpen(false);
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
        className="lg:col-span-8 vk-card p-3.5 sm:p-5 space-y-4"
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
          docsLabel="获取 API Key"
          docsTitle="前往服务商控制台获取 API Key"
          onOpenDocs={meta.docsUrl ? () => void bridge.openExternalUrl(meta.docsUrl!) : undefined}
          recheckTitle="立即重新检测连通性"
          onRecheck={recheckNow}
          clearTitle="清空当前服务商配置并移出 Fallback 链"
          onClearConfig={handleClearConfig}
          inChainIdx={inChainIdx}
          canAddToChain={isCurrentComplete}
          addDisabledReason={
            current.baseId === 'local-whisper'
              ? '请先完成本地 Whisper 下载安装后再加入 Fallback'
              : '请先填写完整的必要配置后再加入 Fallback'
          }
          masterDisabled={!sttEnabled}
          onToggleChain={toggleInChain}
          deleteLabel="删除自定义 STT"
          onDeleteCustom={() => {
            const fallbackKey =
              allProviders.find((p) => p.key !== current.key)?.key ?? activeSttId;
            clearProviderVerifyCache('stt', current.key);
            clearProviderManuallyRemoved('stt', current.key);
            deleteCustomSttProvider(current.key);
            setSelectedKey(fallbackKey);
          }}
        />

        {!sttEnabled && (
          <div
            className="px-3 py-2 rounded-xl text-xs font-medium flex flex-wrap items-center justify-between gap-2"
            style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
          >
            <span className="inline-flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              STT 总开关已停用，当前配置不会在录音时生效。
            </span>
            <button
              type="button"
              onClick={() => setSttEnabled(true)}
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
                    className="vk-input w-full px-3 py-2 rounded-xl text-xs"
                  />
                </div>
              );
            }

            if (
              field.key === 'region' &&
              (current.baseId === 'azure-china' || current.baseId === 'azure-global')
            ) {
              const regionOptions = AZURE_SPEECH_REGIONS[current.baseId];
              const trimmedRegion = current.config.region.trim();
              const isPreset = regionOptions.some((opt) => opt.value === trimmedRegion);
              const showCustomInput = customRegionOpen || (Boolean(trimmedRegion) && !isPreset);
              return (
                <div key={field.key} className="block text-xs space-y-1">
                  <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                    {field.label}
                  </span>
                  <AppleSelect
                    ariaLabel="Azure 语音服务区域"
                    size="md"
                    className="w-full"
                    placeholder="选择 Azure 区域"
                    value={showCustomInput ? '__custom__' : trimmedRegion}
                    options={[
                      ...regionOptions,
                      { value: '__custom__', label: '自定义区域…' },
                    ]}
                    onChange={(val) => {
                      if (val === '__custom__') {
                        setCustomRegionOpen(true);
                        return;
                      }
                      setCustomRegionOpen(false);
                      handlePatch({ region: val });
                    }}
                  />
                  {showCustomInput && (
                    <input
                      type="text"
                      value={current.config.region}
                      onChange={(e) => handlePatch({ region: e.target.value })}
                      placeholder={field.placeholder}
                      className="vk-input w-full px-3 py-2 rounded-xl text-xs mt-1.5"
                    />
                  )}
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
                  onBlur={field.key === 'endpoint' ? flushAutoVerify : undefined}
                  placeholder={field.placeholder}
                  className="vk-input w-full px-3 py-2 rounded-xl text-xs"
                />
              </label>
            );
          })}
        </div>

        {current.baseId === 'local-whisper' && bridge.isDesktop && (
          <div
            className="p-3.5 rounded-xl border text-xs space-y-2.5"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <div className="font-semibold">
                  {whisperStatus?.installed
                    ? '本地 Whisper 已就绪（离线可用）'
                    : '本地 Whisper 尚未安装（按需一键下载）'}
                </div>
                <div style={{ color: 'var(--vk-text-secondary)' }}>
                  {whisperStatus?.installed
                    ? `已检测模型：${whisperStatus.models.join('、') || 'ggml-base-q5_1'}`
                    : '将自动下载 Whisper 推理引擎与 Base 模型（约 57 MB，支持 HuggingFace 与国内镜像自动切换）。'}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {whisperStatus?.installed ? (
                  <button
                    type="button"
                    disabled={!canUninstallWhisper}
                    title={
                      !canUninstallWhisper
                        ? '录音或重新转写进行中，暂不可卸载本地 Whisper'
                        : undefined
                    }
                    onClick={() => setConfirmUninstallWhisper(true)}
                    className="vk-pressable inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border font-medium disabled:opacity-45"
                    style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-red)' }}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    卸载
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={whisperInstalling}
                    onClick={() => {
                      if (!bridge.installLocalWhisper) return;
                      setWhisperInstalling(true);
                      setCmdMsg(null);
                      setWhisperProgress({ percent: 2, message: '准备下载本地 Whisper…' });
                      void bridge
                        .installLocalWhisper((prog) => {
                          setWhisperProgress({ percent: prog.percent, message: prog.message });
                        })
                        .then((st) => {
                          setWhisperStatus(st);
                          if (st.installed) {
                            updateSttConfig('local-whisper', {
                              model: st.models[0] || 'ggml-base-q5_1',
                              cachedModels: st.models.map((m) => ({
                                id: m,
                                source: 'local',
                                isSpeechModel: true,
                              })),
                              verified: true,
                              lastCheckMessage: '本地 Whisper 安装完成并已就绪',
                              lastCheckError: undefined,
                            });
                            clearProviderManuallyRemoved('stt', 'local-whisper');
                            const latestChain = useAppStore.getState().sttFailoverChain;
                            if (!latestChain.includes('local-whisper')) {
                              setSttFailoverChain([...latestChain, 'local-whisper']);
                            }
                            setCmdMsg('本地 Whisper 安装成功，已自动加入 Fallback 链。');
                          }
                        })
                        .catch((err) =>
                          setCmdMsg(`安装失败：${err instanceof Error ? err.message : String(err)}`),
                        )
                        .finally(() => {
                          setWhisperInstalling(false);
                          setWhisperProgress(null);
                        });
                    }}
                    className="vk-pressable inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl font-semibold text-white disabled:opacity-50"
                    style={{ background: 'var(--vk-accent)' }}
                  >
                    {whisperInstalling ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <DownloadCloud className="w-3.5 h-3.5" />
                    )}
                    {whisperInstalling ? '正在下载安装…' : '一键下载安装'}
                  </button>
                )}
              </div>
            </div>
            {whisperProgress && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--vk-accent)' }}>
                  <span>{whisperProgress.message}</span>
                  <span className="font-mono tabular-nums">{whisperProgress.percent}%</span>
                </div>
                <div
                  className="h-1.5 rounded-full overflow-hidden"
                  style={{ background: 'var(--vk-border)' }}
                >
                  <div
                    className="h-full rounded-full transition-all duration-200"
                    style={{ width: `${whisperProgress.percent}%`, background: 'var(--vk-accent)' }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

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
            已自动将 Azure 令牌地址转换为语音识别 Endpoint：<code>{azurePreview.baseUrl}</code>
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

      <AppleConfirmDialog
        open={confirmUninstallWhisper}
        title="卸载本地 Whisper"
        message="将删除本地 Whisper 推理引擎与已下载的模型文件，并从 STT Fallback 链中移出，后续可随时重新下载。"
        confirmLabel="卸载"
        destructive
        onConfirm={handleUninstallWhisper}
        onCancel={() => setConfirmUninstallWhisper(false)}
      />
    </div>
  );
}
