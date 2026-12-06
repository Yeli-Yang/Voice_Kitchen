import { motion } from 'motion/react';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Cpu,
  Globe,
  Plus,
  Sparkles,
  X,
  AlertCircle,
} from 'lucide-react';
import {
  isAiEntryFailoverEligible,
  isSearchEntryFailoverEligible,
  isSttEntryFailoverEligible,
  listAllAiProviders,
  listAllSearchProviders,
  listAllSttProviders,
  resolveAiProvider,
  resolveSearchProvider,
  resolveSttProvider,
  type ProviderStoreSlice,
} from '../../services/provider-registry';
import { getPlatformBridge } from '../../services/platform';
import { LLM_NATIVE_SEARCH_ID } from '../../services/ai/web-search';
import { useAppStore, type SettingsSubTab } from '../../store/app-store';
import { APPLE_SPRING_CRISP, AppleSwitch, FallbackRoleBadge } from '../SpringPrimitives';

interface ChainItemView {
  key: string;
  name: string;
  subtitle: string;
  verified?: boolean;
  hasError?: boolean;
}

function FailoverLane(props: {
  title: string;
  icon: typeof Cpu;
  accentColor: string;
  softBg: string;
  chain: ChainItemView[];
  pool: ChainItemView[];
  onReorder: (nextKeys: string[]) => void;
  onGoConfigure: () => void;
  headerRight?: React.ReactNode;
  footer?: React.ReactNode;
  disabled?: boolean;
}) {
  const {
    title,
    icon: Icon,
    accentColor,
    softBg,
    chain,
    pool,
    onReorder,
    onGoConfigure,
    headerRight,
    footer,
    disabled,
  } = props;

  const moveItem = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= chain.length) return;
    const next = chain.map((c) => c.key);
    [next[idx], next[target]] = [next[target], next[idx]];
    onReorder(next);
  };

  const removeItem = (key: string) => {
    onReorder(chain.filter((c) => c.key !== key).map((c) => c.key));
  };

  const appendItem = (key: string) => {
    if (chain.some((c) => c.key === key)) return;
    onReorder([...chain.map((c) => c.key), key]);
  };

  return (
    <div className="vk-card p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div
            className="w-7 h-7 rounded-xl flex items-center justify-center shrink-0"
            style={{ background: softBg, color: accentColor }}
          >
            <Icon className="w-4 h-4" />
          </div>
          <h3 className="vk-section-title text-sm">{title}</h3>
          <span
            className="px-2 py-0.5 rounded-full text-[11px] font-medium"
            style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
          >
            {chain.length > 0 ? `${chain.length} 节点` : '未配置'}
          </span>
        </div>
        <div className="flex items-center gap-3">
          {headerRight}
          <button
            type="button"
            onClick={onGoConfigure}
            className="text-xs font-medium hover:underline"
            style={{ color: accentColor }}
          >
            管理提供商 →
          </button>
        </div>
      </div>

      {!disabled && (
        <>
          {chain.length === 0 ? (
            <div
              className="px-3.5 py-3 rounded-xl border border-dashed text-xs flex flex-wrap items-center justify-between gap-2"
              style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
            >
              <span>当前链路为空；可从下方点选已就绪提供商加入，或先去配置新提供商。</span>
              <button
                type="button"
                onClick={onGoConfigure}
                className="vk-pressable px-2.5 py-1 rounded-lg font-medium text-white shrink-0"
                style={{ background: accentColor }}
              >
                去配置
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              {chain.map((item, idx) => (
                <motion.div
                  key={item.key}
                  layout
                  transition={{ type: 'spring', bounce: 0, duration: 0.28 }}
                  className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border text-xs"
                  style={{
                    borderColor: idx === 0 ? accentColor : 'var(--vk-border)',
                    background: idx === 0 ? softBg : 'var(--vk-surface-solid)',
                  }}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <FallbackRoleBadge index={idx} />
                    <div className="min-w-0">
                      <div className="font-semibold truncate flex items-center gap-1.5">
                        <span className="truncate">{item.name}</span>
                        {item.hasError ? (
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-orange)' }} />
                        ) : item.verified ? (
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-green)' }} />
                        ) : null}
                      </div>
                      {item.subtitle && (
                        <div className="text-[11px] truncate opacity-75">{item.subtitle}</div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => moveItem(idx, -1)}
                      aria-label="上移优先级"
                      className="vk-pressable p-1.5 rounded-lg border disabled:opacity-30"
                      style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === chain.length - 1}
                      onClick={() => moveItem(idx, 1)}
                      aria-label="下移优先级"
                      className="vk-pressable p-1.5 rounded-lg border disabled:opacity-30"
                      style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeItem(item.key)}
                      aria-label="移出 Fallback 链"
                      className="vk-pressable p-1.5 rounded-lg border hover:opacity-80"
                      style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </motion.div>
              ))}
            </div>
          )}

          {pool.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
              <span style={{ color: 'var(--vk-text-tertiary)' }}>已就绪备选：</span>
              {pool.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => appendItem(item.key)}
                  className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1 rounded-full border font-medium"
                  style={{
                    borderColor: 'var(--vk-border)',
                    background: 'var(--vk-surface-subtle)',
                  }}
                >
                  <Plus className="w-3 h-3" style={{ color: accentColor }} />
                  {item.name}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {footer}
    </div>
  );
}

export function RoutingFailoverPanel(props: {
  onNavigateTab: (tab: SettingsSubTab) => void;
}) {
  const { onNavigateTab } = props;
  const bridge = getPlatformBridge();

  const sttEnabled = useAppStore((s) => s.sttEnabled);
  const setSttEnabled = useAppStore((s) => s.setSttEnabled);
  const activeSttId = useAppStore((s) => s.activeSttId);
  const sttConfigs = useAppStore((s) => s.sttConfigs);
  const customSttProviders = useAppStore((s) => s.customSttProviders);
  const sttFailoverChain = useAppStore((s) => s.sttFailoverChain);
  const setSttFailoverChain = useAppStore((s) => s.setSttFailoverChain);

  const aiEnabled = useAppStore((s) => s.aiEnabled);
  const setAiEnabled = useAppStore((s) => s.setAiEnabled);
  const activeAiId = useAppStore((s) => s.activeAiId);
  const aiConfigs = useAppStore((s) => s.aiConfigs);
  const customAiProviders = useAppStore((s) => s.customAiProviders);
  const aiFailoverChain = useAppStore((s) => s.aiFailoverChain);
  const setAiFailoverChain = useAppStore((s) => s.setAiFailoverChain);

  const searchConfigs = useAppStore((s) => s.searchConfigs);
  const customSearchProviders = useAppStore((s) => s.customSearchProviders);
  const searchFailoverChain = useAppStore((s) => s.searchFailoverChain);
  const setSearchFailoverChain = useAppStore((s) => s.setSearchFailoverChain);

  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const slice: ProviderStoreSlice = {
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

  // STT chain & pool
  const sttChainItems: ChainItemView[] = sttFailoverChain
    .map((key) => resolveSttProvider(slice, key))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .map((entry) => ({
      key: entry.key,
      name: entry.name,
      subtitle: entry.config.model || entry.config.endpoint || entry.config.region || '',
      verified: entry.config.verified,
      hasError: entry.config.verified === false,
    }));

  const sttInChain = new Set(sttChainItems.map((c) => c.key));
  const sttPoolItems: ChainItemView[] = listAllSttProviders(slice, bridge.isDesktop)
    .filter((entry) => !sttInChain.has(entry.key) && isSttEntryFailoverEligible(entry, bridge.isDesktop))
    .map((entry) => ({
      key: entry.key,
      name: entry.name,
      subtitle: entry.config.model || '',
      verified: entry.config.verified,
    }));

  // AI chain & pool
  const aiChainItems: ChainItemView[] = aiFailoverChain
    .map((key) => resolveAiProvider(slice, key))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .map((entry) => ({
      key: entry.key,
      name: entry.name,
      subtitle: entry.config.model || entry.config.endpoint || '',
      verified: entry.config.verified,
      hasError: entry.config.verified === false,
    }));

  const aiInChain = new Set(aiChainItems.map((c) => c.key));
  const aiPoolItems: ChainItemView[] = listAllAiProviders(slice, bridge.isDesktop)
    .filter((entry) => !aiInChain.has(entry.key) && isAiEntryFailoverEligible(entry, bridge.isDesktop))
    .map((entry) => ({
      key: entry.key,
      name: entry.name,
      subtitle: entry.config.model || '',
      verified: entry.config.verified,
    }));

  // Search chain & pool
  const searchChainItems: ChainItemView[] = searchFailoverChain
    .map((key) => resolveSearchProvider(slice, key, bridge.isDesktop))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .map((entry) => ({
      key: entry.key,
      name: entry.name,
      subtitle:
        entry.baseType === LLM_NATIVE_SEARCH_ID
          ? '随当前大模型内置联网检索'
          : entry.config.endpoint || '',
      verified: entry.config.verified,
      hasError: entry.config.verified === false,
    }));

  const searchInChain = new Set(searchChainItems.map((c) => c.key));
  const searchPoolItems: ChainItemView[] = listAllSearchProviders(slice, bridge.isDesktop)
    .filter(
      (entry) =>
        !searchInChain.has(entry.key) &&
        isSearchEntryFailoverEligible(entry, slice, bridge.isDesktop),
    )
    .map((entry) => ({
      key: entry.key,
      name: entry.name,
      subtitle:
        entry.baseType === LLM_NATIVE_SEARCH_ID
          ? '随当前大模型内置联网检索'
          : entry.config.endpoint || '',
      verified: entry.config.verified,
    }));

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING_CRISP}
      className="space-y-4"
    >
      <FailoverLane
        title="语音转写 (STT) Fallback 链"
        icon={Cpu}
        accentColor="var(--vk-accent)"
        softBg="var(--vk-accent-soft)"
        chain={sttChainItems}
        pool={sttPoolItems}
        onReorder={setSttFailoverChain}
        onGoConfigure={() => onNavigateTab('stt')}
        disabled={!sttEnabled}
        headerRight={
          <div
            onClick={() => setSttEnabled(!sttEnabled)}
            className="inline-flex items-center gap-2 text-xs cursor-pointer select-none"
          >
            <AppleSwitch
              size="sm"
              ariaLabel="启用语音转写 Fallback 链"
              checked={sttEnabled}
              onChange={setSttEnabled}
            />
            <span>启用</span>
          </div>
        }
        footer={
          <div
            className="pt-2 border-t grid grid-cols-1 md:grid-cols-2 gap-3 text-xs"
            style={{ borderColor: 'var(--vk-border)' }}
          >
            <div
              onClick={() =>
                updateSettings({
                  liveStreamingSttEnabled: !(settings.liveStreamingSttEnabled ?? true),
                })
              }
              className="flex items-center gap-2.5 cursor-pointer select-none"
            >
              <AppleSwitch
                size="sm"
                ariaLabel="流式逐字上屏"
                checked={settings.liveStreamingSttEnabled ?? true}
                onChange={(val) => updateSettings({ liveStreamingSttEnabled: val })}
              />
              <span>流式逐字上屏（支持 Azure 与内置本地 Whisper）</span>
            </div>
            <div
              onClick={() =>
                updateSettings({
                  offlineVoiceprintEnabled: !(settings.offlineVoiceprintEnabled ?? true),
                })
              }
              className="flex items-center gap-2.5 cursor-pointer select-none"
            >
              <AppleSwitch
                size="sm"
                ariaLabel="离线声纹说话人聚类"
                checked={settings.offlineVoiceprintEnabled ?? true}
                onChange={(val) => updateSettings({ offlineVoiceprintEnabled: val })}
              />
              <span>离线声纹说话人聚类</span>
            </div>
          </div>
        }
      />

      <FailoverLane
        title="AI 大模型 Fallback 链"
        icon={Sparkles}
        accentColor="var(--vk-indigo)"
        softBg="var(--vk-indigo-soft)"
        chain={aiChainItems}
        pool={aiPoolItems}
        onReorder={setAiFailoverChain}
        onGoConfigure={() => onNavigateTab('ai')}
        disabled={!aiEnabled}
        headerRight={
          <div
            onClick={() => setAiEnabled(!aiEnabled)}
            className="inline-flex items-center gap-2 text-xs cursor-pointer select-none"
          >
            <AppleSwitch
              size="sm"
              ariaLabel="启用 AI 大模型 Fallback 链"
              checked={aiEnabled}
              onChange={setAiEnabled}
            />
            <span>启用</span>
          </div>
        }
      />

      <FailoverLane
        title="联网搜索 Fallback 链"
        icon={Globe}
        accentColor="var(--vk-green)"
        softBg="var(--vk-green-soft)"
        chain={searchChainItems}
        pool={searchPoolItems}
        onReorder={setSearchFailoverChain}
        onGoConfigure={() => onNavigateTab('search')}
      />
    </motion.div>
  );
}
