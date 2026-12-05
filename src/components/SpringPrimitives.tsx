import React, { useRef, useState } from 'react';
import { motion, useMotionValue, animate } from 'motion/react';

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

export function FreeBadge() {
  return (
    <span
      className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-semibold tracking-wide"
      style={{
        background: 'var(--vk-green-soft)',
        color: 'var(--vk-green)',
      }}
    >
      部分免费
    </span>
  );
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
      minX: -Math.max(120, w - pillW - 32),
      maxX: 16,
      minY: -Math.max(120, h - pillH - 96),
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
    animate(x, snapX, { ...APPLE_SPRING_MOMENTUM, velocity: vx });
    animate(y, snapY, { ...APPLE_SPRING_MOMENTUM, velocity: vy });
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
