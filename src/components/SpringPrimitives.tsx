import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useMotionValue, animate } from 'motion/react';
import { AudioLines, Check, ChevronDown, Globe, Image as ImageIcon } from 'lucide-react';

export const APPLE_SPRING_CRISP = {
  type: 'spring' as const,
  bounce: 0,
  duration: 0.34,
};

export const APPLE_SPRING_MOMENTUM = {
  type: 'spring' as const,
  bounce: 0.2,
  duration: 0.4,
};

/**
 * Apple WWDC 2018 指数衰减动量投影函数
 */
export function projectMomentum(initialVelocityPxPerSec: number, decelerationRate = 0.998): number {
  return ((initialVelocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

/**
 * Apple 边缘橡皮筋阻力函数
 */
export function rubberband(overshoot: number, dimension: number, constant = 0.55): number {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

export function LocalBadge() {
  return (
    <span
      className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-semibold tracking-wide border"
      style={{
        background: 'var(--vk-surface-subtle)',
        color: 'var(--vk-text-secondary)',
        borderColor: 'var(--vk-border)',
      }}
    >
      本地
    </span>
  );
}

export function WebSearchBadge() {
  return (
    <span
      className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-semibold tracking-wide"
      style={{
        background: 'var(--vk-accent-soft)',
        color: 'var(--vk-accent)',
      }}
    >
      联网搜索
    </span>
  );
}

export function FallbackRoleBadge({ index }: { index: number }) {
  const isMain = index === 0;
  return (
    <span
      className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold tracking-wide shrink-0"
      style={
        isMain
          ? { background: 'var(--vk-accent)', color: '#ffffff' }
          : { background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }
      }
    >
      {isMain ? '主用' : `Fallback ${index}`}
    </span>
  );
}

export function MultimodalBadge() {
  return (
    <span
      className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-semibold"
      style={{
        background: 'var(--vk-indigo-soft)',
        color: 'var(--vk-indigo)',
      }}
    >
      音频多模态
    </span>
  );
}

export interface AiCapabilityItemState {
  supported: boolean;
  source?: 'endpoint' | 'probe' | 'override' | 'rule';
  detail?: string;
  interactive?: boolean;
  onToggle?: () => void;
}

export interface AiCapabilityIconsProps {
  vision: AiCapabilityItemState;
  audio: AiCapabilityItemState;
  webSearch: AiCapabilityItemState;
  variant?: 'compact' | 'detail';
  checking?: boolean;
}

const CAPABILITY_SOURCE_LABEL: Record<'endpoint' | 'probe' | 'override' | 'rule', string> = {
  endpoint: '接口声明',
  probe: '实测确认',
  override: '手动覆盖',
  rule: '规则推断',
};

/**
 * 极简 Apple 风格三能力微图标条（图片理解 / 音频直传 / 原生联网）：
 * - compact 模式（左侧列表）：仅展示已支持项的微图标，总宽 <= 62px，零文字占位；
 * - detail 模式（右侧标题栏）：固定 3 枚胶囊，支持项亮色着色、不支持项低对比淡灰，悬停由 AppleTooltipHost 展示详情；
 * - 对于支持手动覆盖的网关（Wanwu / Ollama / 自定义 API），图片与音频图标可直接点击切换。
 */
export function AiCapabilityIcons({
  vision,
  audio,
  webSearch,
  variant = 'detail',
  checking = false,
}: AiCapabilityIconsProps) {
  const buildTip = (
    name: string,
    item: AiCapabilityItemState,
    supportedHint: string,
    unsupportedHint: string,
  ): string => {
    const srcText = item.source ? `（${CAPABILITY_SOURCE_LABEL[item.source]}）` : '';
    const base = item.supported
      ? `${name}：支持${srcText} · ${item.detail || supportedHint}`
      : `${name}：不支持${srcText} · ${item.detail || unsupportedHint}`;
    if (item.interactive) {
      return `${base}（点击可手动切换）`;
    }
    return base;
  };

  const items = [
    {
      key: 'vision',
      label: '图片理解',
      Icon: ImageIcon,
      state: vision,
      softBg: 'var(--vk-indigo-soft)',
      color: 'var(--vk-indigo)',
      tip: buildTip('图片理解', vision, '可用于一键抓屏实时分析', '抓屏时将自动跳过或切换备选模型'),
    },
    {
      key: 'audio',
      label: '音频直传',
      Icon: AudioLines,
      state: audio,
      softBg: 'var(--vk-accent-soft)',
      color: 'var(--vk-accent)',
      tip: buildTip('音频直传', audio, '可用于慢轨原声校准', '实时精炼将自动使用纯文本快轨'),
    },
    {
      key: 'webSearch',
      label: '原生联网',
      Icon: Globe,
      state: webSearch,
      softBg: 'var(--vk-green-soft)',
      color: 'var(--vk-green)',
      tip: buildTip('原生联网', webSearch, '总结时可直接联网核验', '可在联网搜索页配置外置检索'),
    },
  ];

  if (variant === 'compact') {
    const supportedItems = items.filter((item) => item.state.supported);
    if (supportedItems.length === 0) return null;
    return (
      <span className="inline-flex items-center gap-1 shrink-0" aria-label="模型支持能力">
        {supportedItems.map(({ key, label, Icon, softBg, color, tip }) => (
          <span
            key={key}
            title={tip}
            aria-label={label}
            className="w-[18px] h-[18px] rounded-md inline-flex items-center justify-center shrink-0"
            style={{ background: softBg, color }}
          >
            <Icon className="w-[11px] h-[11px]" />
          </span>
        ))}
      </span>
    );
  }

  return (
    <div
      className={`inline-flex items-center gap-0.5 p-0.5 rounded-full border shrink-0 ${
        checking ? 'animate-pulse motion-reduce:animate-none' : ''
      }`}
      style={{
        background: 'var(--vk-surface-subtle)',
        borderColor: 'var(--vk-border)',
      }}
      role="group"
      aria-label="模型能力检测状态"
    >
      {items.map(({ key, label, Icon, state, softBg, color, tip }) => {
        const isManualOverride = state.source === 'override';
        const style: React.CSSProperties = state.supported
          ? {
              background: softBg,
              color,
              ...(isManualOverride ? { boxShadow: `inset 0 0 0 1px ${color}` } : {}),
            }
          : {
              background: 'transparent',
              color: 'var(--vk-text-tertiary)',
              ...(isManualOverride ? { boxShadow: 'inset 0 0 0 1px var(--vk-border)' } : {}),
            };
        const commonClass = `w-[22px] h-[22px] rounded-full inline-flex items-center justify-center transition-all ${
          state.supported ? 'opacity-100' : 'opacity-35'
        }`;

        if (state.interactive && state.onToggle) {
          return (
            <button
              key={key}
              type="button"
              onClick={state.onToggle}
              aria-label={`切换${label}能力`}
              aria-pressed={state.supported}
              title={tip}
              className={`vk-pressable ${commonClass} hover:opacity-100 cursor-pointer`}
              style={style}
            >
              <Icon className="w-3 h-3" />
            </button>
          );
        }

        return (
          <span
            key={key}
            title={tip}
            aria-label={`${label}${state.supported ? '已支持' : '不支持'}`}
            className={commonClass}
            style={style}
          >
            <Icon className="w-3 h-3" />
          </span>
        );
      })}
    </div>
  );
}

export interface AppleSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  size?: 'sm' | 'md';
}

/**
 * Apple 风格弹簧开关（替代原生 checkbox）：临界阻尼滑块 + 胶囊轨道 + 无障碍 switch 语义。
 */
export function AppleSwitch({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  size = 'md',
}: AppleSwitchProps) {
  const isSm = size === 'sm';
  const trackClass = isSm ? 'w-8 h-[18px]' : 'w-9 h-5';
  const thumbSize = isSm ? 14 : 16;
  const travel = isSm ? 14 : 16;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange(!checked);
      }}
      className={`vk-pressable relative inline-flex items-center rounded-full p-0.5 shrink-0 transition-colors disabled:opacity-45 ${trackClass}`}
      style={{
        background: checked ? 'var(--vk-accent)' : 'var(--vk-border)',
      }}
    >
      <motion.span
        animate={{ x: checked ? travel : 0 }}
        transition={APPLE_SPRING_CRISP}
        className="block rounded-full bg-white shadow-sm pointer-events-none"
        style={{ width: thumbSize, height: thumbSize }}
      />
    </button>
  );
}

export interface AppleSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface AppleSelectProps {
  value: string;
  options: AppleSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  variant?: 'outlined' | 'embedded';
  size?: 'sm' | 'md';
  className?: string;
  menuClassName?: string;
}

/**
 * Apple 风格毛玻璃圆角下拉菜单（替代系统原生方形 select 弹窗）：
 * - Portal 渲染防裁剪，锚定触发器边缘并自动上下翻转
 * - 临界阻尼弹簧展开、选中项蓝色勾选、完整键盘导航（↑/↓/Enter/Esc）
 */
export function AppleSelect({
  value,
  options,
  onChange,
  placeholder = '请选择',
  disabled = false,
  ariaLabel,
  variant = 'outlined',
  size = 'sm',
  className = '',
  menuClassName = '',
}: AppleSelectProps) {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [pos, setPos] = useState<{
    top: number;
    left: number;
    minWidth: number;
    openUp: boolean;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedOption = options.find((opt) => opt.value === value);

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const estimatedH = Math.min(260, options.length * 34 + 12);
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < estimatedH + 12 && rect.top > estimatedH + 12;
    const minWidth = Math.max(rect.width, 136);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - minWidth - 8));
    setPos({
      top: openUp ? rect.top - 6 : rect.bottom + 6,
      left,
      minWidth,
      openUp,
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const curIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    setHighlightIdx(curIdx >= 0 ? curIdx : 0);
  }, [open, value, options.length]);

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === 'Tab') {
        setOpen(false);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((i) => {
          for (let step = 1; step <= options.length; step++) {
            const next = (i + step + options.length) % options.length;
            if (!options[next]?.disabled) return next;
          }
          return i;
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((i) => {
          for (let step = 1; step <= options.length; step++) {
            const next = (i - step + options.length) % options.length;
            if (!options[next]?.disabled) return next;
          }
          return i;
        });
      } else if (e.key === 'Enter' || e.key === ' ') {
        if (highlightIdx >= 0 && options[highlightIdx] && !options[highlightIdx].disabled) {
          e.preventDefault();
          onChange(options[highlightIdx].value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };
    const onReposition = () => updatePosition();

    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, options, highlightIdx, onChange]);

  const paddingClass =
    variant === 'embedded'
      ? 'pl-1 pr-0.5 py-0'
      : size === 'md'
        ? 'px-3 py-2'
        : 'px-2.5 py-1.5';

  const triggerBaseClass =
    variant === 'embedded'
      ? `vk-pressable inline-flex items-center justify-between gap-1.5 rounded-lg text-xs font-medium bg-transparent disabled:opacity-50 ${paddingClass} ${className}`
      : `vk-pressable inline-flex items-center justify-between gap-2 rounded-xl border text-xs font-medium disabled:opacity-50 ${paddingClass} ${className}`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        className={triggerBaseClass}
        style={
          variant === 'outlined'
            ? {
                borderColor: open ? 'var(--vk-accent)' : 'var(--vk-border)',
                background: 'var(--vk-surface-subtle)',
                color: 'var(--vk-text-primary)',
              }
            : {
                color: 'var(--vk-text-primary)',
              }
        }
      >
        <span className="truncate">{selectedOption ? selectedOption.label : placeholder}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
          style={{ color: 'var(--vk-text-tertiary)' }}
        />
      </button>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {open && pos && (
              <motion.div
                ref={menuRef}
                role="listbox"
                aria-label={ariaLabel}
                initial={{ opacity: 0, scale: 0.96, y: pos.openUp ? 4 : -4 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: pos.openUp ? 4 : -4 }}
                transition={APPLE_SPRING_CRISP}
                className={`fixed z-[120] vk-glass-popover rounded-2xl p-1.5 overflow-y-auto ${menuClassName}`}
                style={{
                  top: pos.openUp ? undefined : pos.top,
                  bottom: pos.openUp ? window.innerHeight - pos.top : undefined,
                  left: pos.left,
                  minWidth: pos.minWidth,
                  maxWidth: 'min(320px, calc(100vw - 16px))',
                  maxHeight: '260px',
                  transformOrigin: pos.openUp ? 'bottom center' : 'top center',
                }}
              >
                {options.length === 0 ? (
                  <div
                    className="px-2.5 py-2 text-xs text-center"
                    style={{ color: 'var(--vk-text-tertiary)' }}
                  >
                    {placeholder}
                  </div>
                ) : (
                  options.map((opt, idx) => {
                    const isSelected = opt.value === value;
                    const isHighlighted = idx === highlightIdx;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        disabled={opt.disabled}
                        onMouseEnter={() => setHighlightIdx(idx)}
                        onClick={() => {
                          if (opt.disabled) return;
                          onChange(opt.value);
                          setOpen(false);
                          triggerRef.current?.focus();
                        }}
                        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl text-xs text-left transition-colors disabled:opacity-40"
                        style={{
                          background: isSelected
                            ? 'var(--vk-accent-soft)'
                            : isHighlighted
                              ? 'var(--vk-surface-subtle)'
                              : 'transparent',
                          color: isSelected ? 'var(--vk-accent)' : 'var(--vk-text-primary)',
                          fontWeight: isSelected ? 600 : 500,
                        }}
                      >
                        <span className="truncate">{opt.label}</span>
                        {isSelected && (
                          <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--vk-accent)' }} />
                        )}
                      </button>
                    );
                  })
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
}

interface DraggablePillShellProps {
  children: React.ReactNode;
  className?: string;
}

/**
 * Web 端降级内置悬浮胶囊：1:1 Pointer Events 跟踪、抓取偏移保留、速度交接与边缘橡皮筋回弹。
 */
export function DraggablePillShell({ children, className = '' }: DraggablePillShellProps) {
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragState = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    history: Array<{ x: number; y: number; t: number }>;
  } | null>(null);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, input, label, select')) return;
    x.stop();
    y.stop();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    dragState.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: x.get(),
      originY: y.get(),
      history: [{ x: e.clientX, y: e.clientY, t: performance.now() }],
    };
  };

  const getViewportBounds = () => {
    const w = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const h = typeof window !== 'undefined' ? window.innerHeight : 800;
    const rect = containerRef.current?.getBoundingClientRect();
    const pillW = rect && rect.width > 40 ? rect.width : 300;
    const pillH = rect && rect.height > 24 ? rect.height : 64;
    return {
      minX: -Math.max(0, w - pillW - 16),
      maxX: 16,
      minY: -Math.max(0, h - pillH - 96),
      maxY: 72,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragState.current) return;
    const rawX = dragState.current.originX + (e.clientX - dragState.current.startX);
    const rawY = dragState.current.originY + (e.clientY - dragState.current.startY);
    const b = getViewportBounds();
    const boundedX =
      rawX < b.minX
        ? b.minX - rubberband(b.minX - rawX, 160)
        : rawX > b.maxX
          ? b.maxX + rubberband(rawX - b.maxX, 160)
          : rawX;
    const boundedY =
      rawY < b.minY
        ? b.minY - rubberband(b.minY - rawY, 160)
        : rawY > b.maxY
          ? b.maxY + rubberband(rawY - b.maxY, 160)
          : rawY;
    x.set(boundedX);
    y.set(boundedY);
    dragState.current.history.push({ x: e.clientX, y: e.clientY, t: performance.now() });
    if (dragState.current.history.length > 5) dragState.current.history.shift();
  };

  const handlePointerUp = () => {
    if (!dragState.current) return;
    const h = dragState.current.history;
    let vx = 0;
    let vy = 0;
    if (h.length >= 2) {
      const first = h[0];
      const last = h[h.length - 1];
      const dt = Math.max(16, last.t - first.t) / 1000;
      vx = (last.x - first.x) / dt;
      vy = (last.y - first.y) / dt;
    }
    const b = getViewportBounds();
    const projX = x.get() + projectMomentum(vx, 0.998) * 0.12;
    const projY = y.get() + projectMomentum(vy, 0.998) * 0.12;
    // 吸附至最近屏幕四角，并保留速度连续性
    const midX = (b.minX + b.maxX) / 2;
    const midY = (b.minY + b.maxY) / 2;
    const snapX = projX < midX ? b.minX : b.maxX;
    const snapY = projY < midY ? b.minY : b.maxY;
    const reduceMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) {
      animate(x, snapX, { duration: 0.16 });
      animate(y, snapY, { duration: 0.16 });
    } else {
      animate(x, snapX, { ...APPLE_SPRING_MOMENTUM, velocity: vx });
      animate(y, snapY, { ...APPLE_SPRING_MOMENTUM, velocity: vy });
    }
    dragState.current = null;
    setDragging(false);
  };

  return (
    <motion.div
      ref={containerRef}
      style={{ x, y, cursor: dragging ? 'grabbing' : 'grab', touchAction: 'none' }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export interface AppleConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * 统一 Apple 风格确认弹窗（替代阻塞式 window.confirm）：
 * 支持深浅色材质、Esc 关闭、点击遮罩取消及无障碍 dialog 语义。
 */
export function AppleConfirmDialog({
  open,
  title,
  description,
  message,
  confirmLabel = '确认',
  cancelLabel = '取消',
  destructive = false,
  onConfirm,
  onCancel,
}: AppleConfirmDialogProps) {
  const bodyText = description ?? message ?? '';
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const dialogPanelRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (destructive) {
      cancelBtnRef.current?.focus();
    } else {
      confirmBtnRef.current?.focus();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
        return;
      }
      if (e.key === 'Tab' && dialogPanelRef.current) {
        const focusables = Array.from(
          dialogPanelRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !dialogPanelRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialogPanelRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open, destructive, onCancel]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          onClick={onCancel}
          className="fixed inset-0 z-[10000] flex items-center justify-center p-4"
          style={{ background: 'rgba(0, 0, 0, 0.36)', backdropFilter: 'blur(4px)' }}
          role="dialog"
          aria-modal="true"
          aria-label={title}
        >
          <motion.div
            ref={dialogPanelRef}
            initial={{ opacity: 0, scale: 0.96, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 4 }}
            transition={APPLE_SPRING_CRISP}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border p-5 space-y-4 shadow-2xl"
            style={{
              background: 'var(--vk-surface-solid)',
              borderColor: 'var(--vk-border)',
              color: 'var(--vk-text-primary)',
            }}
          >
            <div className="space-y-1.5">
              <h4 className="vk-section-title text-sm">{title}</h4>
              <p
                className="text-xs leading-relaxed whitespace-pre-line"
                style={{ color: 'var(--vk-text-secondary)' }}
              >
                {bodyText}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                ref={cancelBtnRef}
                type="button"
                onClick={onCancel}
                className="vk-pressable vk-btn-secondary px-3.5 py-1.5 rounded-xl text-xs font-medium"
              >
                {cancelLabel}
              </button>
              <button
                ref={confirmBtnRef}
                type="button"
                onClick={onConfirm}
                className="vk-pressable px-3.5 py-1.5 rounded-xl text-xs font-semibold text-white"
                style={{
                  background: destructive ? 'var(--vk-red)' : 'var(--vk-accent)',
                }}
              >
                {confirmLabel}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
