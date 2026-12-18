import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';

interface ActiveTooltip {
  text: string;
  anchorRect: DOMRect;
  placement: 'top' | 'bottom';
}

interface PositionedTooltip {
  left: number;
  top: number;
  placement: 'top' | 'bottom';
  ready: boolean;
}

const OPEN_DELAY_MS = 260;
const WARM_DELAY_MS = 70;
const WARM_WINDOW_MS = 450;
const EDGE_MARGIN = 10;
const ANCHOR_GAP = 8;

function findTitleElement(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  const matched = node.closest('[title]');
  if (!(matched instanceof HTMLElement)) return null;
  const raw = matched.getAttribute('title');
  if (!raw || !raw.trim()) return null;
  return matched;
}

/**
 * 全局 Apple 风格毛玻璃 Tooltip 宿主：
 * - 自动接管页面与悬浮窗内所有原生 `title` 悬停提示，彻底替代 Windows 默认生硬灰框
 * - 悬停期间临时移除原生 `title` 防止双框，离开/点击/卸载时立即还原，不干扰 React 动态更新与无障碍测试
 * - 自动计算视口边缘避让（上/下自动翻转 + 左右边距钳位）与 macOS 级连续滑过零延迟体验
 */
export function AppleTooltipHost() {
  const [tooltip, setTooltip] = useState<ActiveTooltip | null>(null);
  const [pos, setPos] = useState<PositionedTooltip>({
    left: 0,
    top: 0,
    placement: 'top',
    ready: false,
  });

  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const activeElRef = useRef<HTMLElement | null>(null);
  const savedTitleRef = useRef<string | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastClosedAtRef = useRef<number>(0);

  useEffect(() => {
    const clearTimer = () => {
      if (openTimerRef.current) {
        clearTimeout(openTimerRef.current);
        openTimerRef.current = null;
      }
    };

    const restoreNativeTitle = () => {
      const el = activeElRef.current;
      const saved = savedTitleRef.current;
      if (el && saved !== null && el.isConnected && !el.hasAttribute('title')) {
        el.setAttribute('title', saved);
      }
      activeElRef.current = null;
      savedTitleRef.current = null;
    };

    const hide = (recordWarm = true) => {
      clearTimer();
      restoreNativeTitle();
      setTooltip((prev) => {
        if (prev && recordWarm) {
          lastClosedAtRef.current = Date.now();
        }
        return null;
      });
    };

    const activateElement = (el: HTMLElement) => {
      if (activeElRef.current === el) return;
      hide(false);

      const rawTitle = el.getAttribute('title');
      if (!rawTitle || !rawTitle.trim()) return;

      activeElRef.current = el;
      savedTitleRef.current = rawTitle;
      el.removeAttribute('title');

      const delay = Date.now() - lastClosedAtRef.current < WARM_WINDOW_MS
        ? WARM_DELAY_MS
        : OPEN_DELAY_MS;

      openTimerRef.current = setTimeout(() => {
        if (activeElRef.current !== el || !el.isConnected) return;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        setPos((p) => ({ ...p, ready: false }));
        setTooltip({
          text: rawTitle.trim(),
          anchorRect: rect,
          placement: rect.top < 56 ? 'bottom' : 'top',
        });
      }, delay);
    };

    const handlePointerOver = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const el = findTitleElement(e.target);
      if (el) {
        activateElement(el);
      } else if (activeElRef.current && e.target instanceof Node && !activeElRef.current.contains(e.target)) {
        hide(true);
      }
    };

    const handlePointerOut = (e: PointerEvent) => {
      const current = activeElRef.current;
      if (!current) return;
      const related = e.relatedTarget;
      if (related instanceof Node && current.contains(related)) return;
      hide(true);
    };

    const handleFocusIn = (e: FocusEvent) => {
      // 仅键盘导航聚焦时展示，避免鼠标点击触发焦点后再次弹出
      const el = findTitleElement(e.target);
      if (!el) return;
      try {
        if (!el.matches(':focus-visible')) return;
      } catch {
        return;
      }
      activateElement(el);
    };

    const handleDismiss = () => hide(false);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide(false);
    };

    document.addEventListener('pointerover', handlePointerOver, true);
    document.addEventListener('pointerout', handlePointerOut, true);
    document.addEventListener('pointerdown', handleDismiss, true);
    document.addEventListener('focusin', handleFocusIn, true);
    document.addEventListener('focusout', handleDismiss, true);
    document.addEventListener('scroll', handleDismiss, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleDismiss);

    return () => {
      clearTimer();
      restoreNativeTitle();
      document.removeEventListener('pointerover', handlePointerOver, true);
      document.removeEventListener('pointerout', handlePointerOut, true);
      document.removeEventListener('pointerdown', handleDismiss, true);
      document.removeEventListener('focusin', handleFocusIn, true);
      document.removeEventListener('focusout', handleDismiss, true);
      document.removeEventListener('scroll', handleDismiss, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleDismiss);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tooltip || !tooltipRef.current) return;
    const tipRect = tooltipRef.current.getBoundingClientRect();
    const anchor = tooltip.anchorRect;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let placement: 'top' | 'bottom' = 'top';
    let top = anchor.top - tipRect.height - ANCHOR_GAP;
    if (top < EDGE_MARGIN) {
      const belowTop = anchor.bottom + ANCHOR_GAP;
      if (belowTop + tipRect.height <= vh - EDGE_MARGIN || anchor.top < vh - anchor.bottom) {
        placement = 'bottom';
        top = belowTop;
      }
    }
    top = Math.max(EDGE_MARGIN, Math.min(top, vh - tipRect.height - EDGE_MARGIN));

    const idealLeft = anchor.left + anchor.width / 2 - tipRect.width / 2;
    const left = Math.max(EDGE_MARGIN, Math.min(idealLeft, vw - tipRect.width - EDGE_MARGIN));

    setPos({ left, top, placement, ready: true });
  }, [tooltip]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {tooltip && (
        <motion.div
          ref={tooltipRef}
          key={tooltip.text}
          role="tooltip"
          initial={{
            opacity: 0,
            y: pos.placement === 'top' ? 4 : -4,
            scale: 0.97,
          }}
          animate={{
            opacity: pos.ready ? 1 : 0,
            y: 0,
            scale: 1,
          }}
          exit={{ opacity: 0, scale: 0.98 }}
          transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
          className="vk-apple-tooltip fixed z-[9999] pointer-events-none select-none"
          style={{
            left: pos.left,
            top: pos.top,
          }}
        >
          {tooltip.text}
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
