import { useEffect, useState } from 'react';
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
} from '../../services/provider-registry';
import { getPlatformBridge } from '../../services/platform';
import { LLM_NATIVE_SEARCH_ID } from '../../services/ai/web-search';
import { useAppStore, type SettingsSubTab } from '../../store/app-store';
import { useRuntimeStore } from '../../store/runtime-store';
import { useProviderSlice } from '../../store/useProviderSlice';
import {
  APPLE_SPRING_CRISP,
  AppleSwitch,
  FallbackRoleBadge,
} from '../SpringPrimitives';
import {
  clearProviderManuallyRemoved,
  markProviderManuallyRemoved,
} from './useAutoVerify';

interface ChainItemView {
  key: string;
  name: string;
  subtitle: string;
  badge?: string;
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
  onRemoveItem?: (key: string) => void;
  onAppendItem?: (key: string) => void;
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
    onRemoveItem,
    onAppendItem,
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
    onRemoveItem?.(key);
    onReorder(chain.filter((c) => c.key !== key).map((c) => c.key));
  };

  const appendItem = (key: string) => {
    if (chain.some((c) => c.key === key)) return;
    onAppendItem?.(key);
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
            {disabled ? '已停用' : chain.length > 0 ? `${chain.length} 个节点` : '未配置'}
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
            管理服务商 →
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
              <span>Fallback 链为空；可从下方点选已就绪服务商加入，或前往配置。</span>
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
                        {item.badge && (
                          <span className="vk-badge-indigo px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0">
                            {item.badge}
                          </span>
                        )}
                        {item.hasError ? (
                          <span
                            title="连接检测失败，使用时会自动跳过，请到服务商页检查"
                            className="vk-badge-red inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                          >
                            <AlertCircle className="w-3 h-3" />
                            检测失败·运行时跳过
                          </span>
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
              <span style={{ color: 'var(--vk-text-tertiary)' }}>可加入 Fallback：</span>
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

  const slice = useProviderSlice();
  const { sttEnabled, sttFailoverChain, aiEnabled, aiFailoverChain, searchFailoverChain } = slice;
  const setSttEnabled = useAppStore((s) => s.setSttEnabled);
  const setSttFailoverChain = useAppStore((s) => s.setSttFailoverChain);
  const setAiEnabled = useAppStore((s) => s.setAiEnabled);
  const setAiFailoverChain = useAppStore((s) => s.setAiFailoverChain);
  const setSearchFailoverChain = useAppStore((s) => s.setSearchFailoverChain);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const summarizingSessionId = useRuntimeStore((s) => s.summarizingSessionId);
  const [liveChangeNotice, setLiveChangeNotice] = useState<string | null>(null);

  const isBusyRecording = recordingStatus !== 'idle';
  const isBusySummarizing = Boolean(summarizingSessionId);

  useEffect(() => {
    if (!isBusyRecording && !isBusySummarizing) {
      setLiveChangeNotice(null);
    }
  }, [isBusyRecording, isBusySummarizing]);

  const notifyIfBusy = (scope: 'stt' | 'ai' | 'search') => {
    if (isBusyRecording && isBusySummarizing) {
      setLiveChangeNotice('当前正在录音或生成总结，新的 Fallback 配置将在下次生效。');
    } else if (isBusyRecording) {
      setLiveChangeNotice(
        scope === 'stt'
          ? '当前正在录音，新的 STT Fallback 链将在下次录音时生效。'
          : '当前正在录音，新的 Fallback 配置将在下次生效。',
      );
    } else if (isBusySummarizing && scope !== 'stt') {
      setLiveChangeNotice('当前正在生成总结，新的 Fallback 配置将在下次总结时生效。');
    }
  };

  const handleReorderStt = (next: string[]) => {
    setSttFailoverChain(next);
    notifyIfBusy('stt');
  };
  const handleToggleStt = (val: boolean) => {
    setSttEnabled(val);
    notifyIfBusy('stt');
  };
  const handleReorderAi = (next: string[]) => {
    setAiFailoverChain(next);
    notifyIfBusy('ai');
  };
  const handleToggleAi = (val: boolean) => {
    setAiEnabled(val);
    notifyIfBusy('ai');
  };
  const handleReorderSearch = (next: string[]) => {
    setSearchFailoverChain(next);
    notifyIfBusy('search');
  };

  // STT chain & pool（Web 端过滤仅桌面端可用的节点）
  const allStt = listAllSttProviders(slice, bridge.isDesktop);
  const allowedSttKeys = new Set(allStt.map((e) => e.key));
  const sttChainItems: ChainItemView[] = sttFailoverChain
    .filter((key) => allowedSttKeys.has(key))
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
  const sttPoolItems: ChainItemView[] = allStt
    .filter((entry) => !sttInChain.has(entry.key) && isSttEntryFailoverEligible(entry, bridge.isDesktop))
    .map((entry) => ({
      key: entry.key,
      name: entry.name,
      subtitle: entry.config.model || '',
      verified: entry.config.verified,
    }));

  // AI chain & pool（Web 端过滤仅桌面端可用的节点）
  const allAi = listAllAiProviders(slice, bridge.isDesktop);
  const allowedAiKeys = new Set(allAi.map((e) => e.key));
  const translationPreferredKey = settings.translationAiProviderKey?.trim() || '';
  const translationPreferredEntry =
    translationPreferredKey && allowedAiKeys.has(translationPreferredKey)
      ? resolveAiProvider(slice, translationPreferredKey)
      : null;

  const aiChainItems: ChainItemView[] = aiFailoverChain
    .filter((key) => allowedAiKeys.has(key))
    .map((key) => resolveAiProvider(slice, key))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .map((entry) => {
      const baseModel = entry.config.model || entry.config.endpoint || '';
      const transModel = entry.config.translationModel?.trim();
      const subtitle =
        transModel && transModel !== entry.config.model
          ? `${baseModel} · 译：${transModel}`
          : baseModel;
      return {
        key: entry.key,
        name: entry.name,
        subtitle,
        badge: translationPreferredKey === entry.key ? '翻译首选' : undefined,
        verified: entry.config.verified,
        hasError: entry.config.verified === false,
      };
    });

  const aiInChain = new Set(aiChainItems.map((c) => c.key));
  const aiPoolItems: ChainItemView[] = allAi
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
          ? '使用当前大模型原生联网'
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
          ? '使用当前大模型原生联网'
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
      {liveChangeNotice && (
        <div
          className="px-3.5 py-2.5 rounded-2xl border text-xs font-medium flex items-center justify-between gap-2"
          style={{
            borderColor: 'color-mix(in srgb, var(--vk-orange) 35%, transparent)',
            background: 'var(--vk-orange-soft)',
            color: 'var(--vk-orange)',
          }}
        >
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            {liveChangeNotice}
          </span>
          <button
            type="button"
            onClick={() => setLiveChangeNotice(null)}
            aria-label="关闭提示"
            className="vk-pressable p-1 rounded-lg hover:opacity-75"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <FailoverLane
        title="STT Fallback"
        icon={Cpu}
        accentColor="var(--vk-accent)"
        softBg="var(--vk-accent-soft)"
        chain={sttChainItems}
        pool={sttPoolItems}
        onReorder={handleReorderStt}
        onRemoveItem={(key) => markProviderManuallyRemoved('stt', key)}
        onAppendItem={(key) => clearProviderManuallyRemoved('stt', key)}
        onGoConfigure={() => onNavigateTab('stt')}
        disabled={!sttEnabled}
        headerRight={
          <div
            onClick={() => handleToggleStt(!sttEnabled)}
            className="inline-flex items-center gap-2 text-xs cursor-pointer select-none"
          >
            <AppleSwitch
              size="sm"
              ariaLabel="启用 STT Fallback"
              checked={sttEnabled}
              onChange={handleToggleStt}
            />
            <span>启用</span>
          </div>
        }
        footer={
          <div
            className="pt-2 border-t flex items-center justify-between gap-2 text-xs"
            style={{ borderColor: 'var(--vk-border)' }}
          >
            <div
              onClick={() => {
                if (!sttEnabled) return;
                updateSettings({
                  liveStreamingSttEnabled: !(settings.liveStreamingSttEnabled ?? true),
                });
              }}
              className={`flex items-center gap-2.5 select-none ${
                sttEnabled ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'
              }`}
              aria-disabled={!sttEnabled}
            >
              <AppleSwitch
                size="sm"
                ariaLabel="流式 STT"
                checked={settings.liveStreamingSttEnabled ?? true}
                disabled={!sttEnabled}
                onChange={(val) => updateSettings({ liveStreamingSttEnabled: val })}
              />
              <span style={!sttEnabled ? { color: 'var(--vk-text-tertiary)' } : undefined}>
                {bridge.isDesktop
                  ? '流式 STT（Azure / Qwen-ASR / 本地 Whisper）'
                  : '流式 STT（Azure / Qwen-ASR）'}
              </span>
            </div>
            {!sttEnabled && (
              <span className="text-[11px] shrink-0" style={{ color: 'var(--vk-text-tertiary)' }}>
                已随总开关停用
              </span>
            )}
          </div>
        }
      />

      <FailoverLane
        title="Model Fallback"
        icon={Sparkles}
        accentColor="var(--vk-indigo)"
        softBg="var(--vk-indigo-soft)"
        chain={aiChainItems}
        pool={aiPoolItems}
        onReorder={handleReorderAi}
        onRemoveItem={(key) => markProviderManuallyRemoved('ai', key)}
        onAppendItem={(key) => clearProviderManuallyRemoved('ai', key)}
        onGoConfigure={() => onNavigateTab('ai')}
        disabled={!aiEnabled}
        headerRight={
          <div
            onClick={() => handleToggleAi(!aiEnabled)}
            className="inline-flex items-center gap-2 text-xs cursor-pointer select-none"
          >
            <AppleSwitch
              size="sm"
              ariaLabel="启用 Model Fallback"
              checked={aiEnabled}
              onChange={handleToggleAi}
            />
            <span>启用</span>
          </div>
        }
        footer={
          translationPreferredEntry ? (
            <div
              className={`pt-2 border-t flex flex-wrap items-center justify-between gap-2 text-xs ${
                !aiEnabled ? 'opacity-55' : ''
              }`}
              style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-text-secondary)' }}
            >
              <span className="truncate">
                实时翻译首选：
                <strong style={{ color: aiEnabled ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)' }}>
                  {translationPreferredEntry.name}
                  {translationPreferredEntry.config.translationModel?.trim()
                    ? ` · ${translationPreferredEntry.config.translationModel.trim()}`
                    : translationPreferredEntry.config.model
                      ? ` · ${translationPreferredEntry.config.model}`
                      : ''}
                </strong>
                {!aiEnabled && (
                  <span className="ml-1.5 text-[11px]" style={{ color: 'var(--vk-text-tertiary)' }}>
                    （已随总开关停用）
                  </span>
                )}
              </span>
              <button
                type="button"
                disabled={!aiEnabled}
                onClick={() => updateSettings({ translationAiProviderKey: '' })}
                className="text-[11px] hover:underline shrink-0 disabled:opacity-50 disabled:cursor-not-allowed disabled:no-underline"
                style={{ color: 'var(--vk-text-tertiary)' }}
              >
                恢复跟随主用
              </button>
            </div>
          ) : undefined
        }
      />

      <FailoverLane
        title="联网搜索 Fallback"
        icon={Globe}
        accentColor="var(--vk-green)"
        softBg="var(--vk-green-soft)"
        chain={searchChainItems}
        pool={searchPoolItems}
        onReorder={handleReorderSearch}
        onRemoveItem={(key) => markProviderManuallyRemoved('search', key)}
        onAppendItem={(key) => clearProviderManuallyRemoved('search', key)}
        onGoConfigure={() => onNavigateTab('search')}
      />
    </motion.div>
  );
}
