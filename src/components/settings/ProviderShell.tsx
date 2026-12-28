import type React from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Eraser,
  ExternalLink,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { FallbackRoleBadge } from '../SpringPrimitives';

export function VerifyStatusBadge(props: {
  checking: boolean;
  verified?: boolean;
  checkingTone?: 'accent' | 'indigo';
}) {
  const { checking, verified, checkingTone = 'accent' } = props;
  if (checking) {
    return (
      <span
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${
          checkingTone === 'indigo' ? 'vk-badge-indigo' : 'vk-badge-accent'
        }`}
      >
        <Loader2 className="w-3 h-3 animate-spin" />
        自动检测中…
      </span>
    );
  }
  if (verified === true) {
    return (
      <span className="vk-badge-green inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium">
        <CheckCircle2 className="w-3 h-3" />
        已就绪
      </span>
    );
  }
  if (verified === false) {
    return (
      <span className="vk-badge-red inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium">
        <AlertCircle className="w-3 h-3" />
        连通失败
      </span>
    );
  }
  return null;
}

export function ProviderListItem(props: {
  name: string;
  subtitle: string;
  selected: boolean;
  verified?: boolean;
  chainIdx: number;
  accentColor: string;
  softBg: string;
  badges?: React.ReactNode;
  wrapBadges?: boolean;
  onClick: () => void;
}) {
  const {
    name,
    subtitle,
    selected,
    verified,
    chainIdx,
    accentColor,
    softBg,
    badges,
    wrapBadges = false,
    onClick,
  } = props;

  return (
    <button
      type="button"
      onClick={onClick}
      className="vk-pressable w-full text-left px-2.5 py-2 sm:px-3 sm:py-2.5 rounded-xl border transition-colors"
      style={{
        background: selected ? softBg : 'transparent',
        borderColor: selected ? accentColor : 'transparent',
      }}
    >
      <div className="flex items-center justify-between gap-1.5 sm:gap-2">
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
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
          <span className="text-xs font-semibold line-clamp-2 sm:line-clamp-none sm:truncate leading-snug">
            {name}
          </span>
        </div>
        <div
          className={`flex items-center gap-1 shrink-0 ${wrapBadges ? 'flex-wrap justify-end' : ''}`}
        >
          {badges}
          {chainIdx >= 0 && <FallbackRoleBadge index={chainIdx} />}
        </div>
      </div>
      <div className="hidden sm:block vk-text-tertiary text-[11px] truncate pl-4 mt-0.5">{subtitle}</div>
    </button>
  );
}

export function ProviderDetailHeader(props: {
  name: string;
  customNameValue?: string;
  customNamePlaceholder?: string;
  isCustom: boolean;
  customNameAriaLabel: string;
  onCustomNameChange: (name: string) => void;
  checking: boolean;
  verified?: boolean;
  checkingTone?: 'accent' | 'indigo';
  extraBadges?: React.ReactNode;
  docsUrl?: string;
  docsLabel?: string;
  docsTitle?: string;
  onOpenDocs?: () => void;
  showRecheck?: boolean;
  recheckTitle?: string;
  onRecheck?: () => void;
  showClearConfig?: boolean;
  clearTitle?: string;
  onClearConfig?: () => void;
  inChainIdx: number;
  canAddToChain?: boolean;
  addDisabledReason?: string;
  masterDisabled?: boolean;
  onToggleChain: () => void;
  deleteLabel?: string;
  onDeleteCustom?: () => void;
}) {
  const {
    name,
    customNameValue,
    customNamePlaceholder = '输入名称',
    isCustom,
    customNameAriaLabel,
    onCustomNameChange,
    checking,
    verified,
    checkingTone = 'accent',
    extraBadges,
    docsUrl,
    docsLabel = '获取 API Key',
    docsTitle = '前往服务商控制台获取 API Key',
    onOpenDocs,
    showRecheck = true,
    recheckTitle = '立即重新检测连通性',
    onRecheck,
    showClearConfig = true,
    clearTitle = '清空当前配置并移出 Fallback 链',
    onClearConfig,
    inChainIdx,
    canAddToChain = true,
    addDisabledReason = '请先完成必要配置后再加入 Fallback',
    masterDisabled = false,
    onToggleChain,
    deleteLabel = '删除自定义配置',
    onDeleteCustom,
  } = props;

  const addBlocked = inChainIdx < 0 && !canAddToChain;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2 flex-wrap">
        {isCustom ? (
          <input
            type="text"
            aria-label={customNameAriaLabel}
            value={customNameValue ?? name}
            placeholder={customNamePlaceholder}
            onChange={(e) => onCustomNameChange(e.target.value)}
            className="vk-input px-2.5 py-1 rounded-lg text-sm font-semibold"
          />
        ) : (
          <h3 className="vk-section-title text-sm">{name}</h3>
        )}
        {extraBadges}
        <VerifyStatusBadge checking={checking} verified={verified} checkingTone={checkingTone} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {!isCustom && docsUrl && onOpenDocs && (
          <button
            type="button"
            onClick={onOpenDocs}
            className="vk-pressable vk-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium"
            title={docsTitle}
          >
            <ExternalLink className="w-3 h-3" />
            {docsLabel}
          </button>
        )}
        {showRecheck && onRecheck && (
          <button
            type="button"
            onClick={onRecheck}
            disabled={checking}
            title={recheckTitle}
            aria-label={recheckTitle}
            className="vk-pressable p-1.5 rounded-lg border disabled:opacity-50"
            style={{ borderColor: 'var(--vk-border)' }}
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`}
            />
          </button>
        )}
        {showClearConfig && onClearConfig && (
          <button
            type="button"
            onClick={onClearConfig}
            title={clearTitle}
            className="vk-pressable vk-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium"
          >
            <Eraser className="w-3.5 h-3.5" />
            清空配置
          </button>
        )}
        <button
          type="button"
          disabled={addBlocked}
          title={
            addBlocked
              ? addDisabledReason
              : inChainIdx >= 0
                ? '点击移出 Fallback 链'
                : undefined
          }
          onClick={onToggleChain}
          className="vk-pressable inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-semibold border disabled:opacity-45"
          style={{
            borderColor:
              inChainIdx >= 0
                ? masterDisabled
                  ? 'var(--vk-border)'
                  : 'var(--vk-green)'
                : 'var(--vk-border)',
            background:
              inChainIdx >= 0
                ? masterDisabled
                  ? 'var(--vk-surface-subtle)'
                  : 'var(--vk-green-soft)'
                : 'var(--vk-surface-solid)',
            color:
              inChainIdx >= 0
                ? masterDisabled
                  ? 'var(--vk-text-secondary)'
                  : 'var(--vk-green)'
                : 'var(--vk-text-primary)',
          }}
        >
          {inChainIdx >= 0 ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
          {inChainIdx >= 0
            ? masterDisabled
              ? '已入链（已停用）'
              : `已启用（${inChainIdx === 0 ? '主用' : `Fallback ${inChainIdx}`}）`
            : '加入 Fallback'}
        </button>
        {isCustom && onDeleteCustom && (
          <button
            type="button"
            onClick={onDeleteCustom}
            aria-label={deleteLabel}
            className="vk-pressable p-1.5 rounded-lg border"
            style={{ borderColor: 'var(--vk-border)', color: 'var(--vk-red)' }}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}
