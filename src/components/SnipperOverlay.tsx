import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

interface DetectedWindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  title: string;
  windowZ?: number;
}

interface InteractiveSnipPayload {
  sessionId: string;
  screenshotDataUrl: string;
  monitorWidth: number;
  monitorHeight: number;
  initialCursorX?: number;
  initialCursorY?: number;
  rects: DetectedWindowRect[];
}

interface NormRect {
  x: number;
  y: number;
  width: number;
  height: number;
  title?: string;
}

const DRAG_THRESHOLD_PX = 6;
const MIN_DRAG_PX = 12;

function getCandidateRectsAtPoint(
  rects: DetectedWindowRect[],
  nx: number,
  ny: number,
): DetectedWindowRect[] {
  let bestZ = Infinity;
  for (const r of rects) {
    if (nx >= r.x && nx <= r.x + r.width && ny >= r.y && ny <= r.y + r.height) {
      const z = r.windowZ ?? 0;
      if (z < bestZ) bestZ = z;
    }
  }
  if (!Number.isFinite(bestZ)) return [];

  const sameWindowHits = rects
    .filter(
      (r) =>
        (r.windowZ ?? 0) === bestZ &&
        nx >= r.x &&
        nx <= r.x + r.width &&
        ny >= r.y &&
        ny <= r.y + r.height,
    )
    .sort((a, b) => a.width * a.height - b.width * b.height);

  // 追加最底层整屏兜底，支持滚轮向上放大直到整个屏幕
  const screenFallback = rects[rects.length - 1];
  if (screenFallback && !sameWindowHits.includes(screenFallback)) {
    sameWindowHits.push(screenFallback);
  }
  return sameWindowHits;
}

function hitTestElement(
  rects: DetectedWindowRect[],
  nx: number,
  ny: number,
  depthOffset = 0,
): { rect: NormRect; totalLevels: number; clampedDepth: number } {
  const candidates = getCandidateRectsAtPoint(rects, nx, ny);
  if (candidates.length === 0) {
    return {
      rect: { x: 0, y: 0, width: 1, height: 1, title: '整个屏幕' },
      totalLevels: 1,
      clampedDepth: 0,
    };
  }
  const clamped = Math.max(0, Math.min(candidates.length - 1, depthOffset));
  const picked = candidates[clamped];
  return {
    rect: {
      x: picked.x,
      y: picked.y,
      width: picked.width,
      height: picked.height,
      title: picked.title,
    },
    totalLevels: candidates.length,
    clampedDepth: clamped,
  };
}

export function SnipperOverlay() {
  const [payload, setPayload] = useState<InteractiveSnipPayload | null>(null);
  const [hoveredRect, setHoveredRect] = useState<NormRect | null>(null);
  const [dragRect, setDragRect] = useState<NormRect | null>(null);
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);

  const payloadRef = useRef<InteractiveSnipPayload | null>(null);
  const submittingRef = useRef(false);
  const hoveredRectRef = useRef<NormRect | null>(null);
  const dragRectRef = useRef<NormRect | null>(null);
  const depthOffsetRef = useRef(0);
  const lastCursorRef = useRef<{ clientX: number; clientY: number } | null>(null);

  // 直接操纵 DOM Transform 实现 120fps 零延迟 1:1 跟随十字准星与全屏引导线
  const guideHRef = useRef<HTMLDivElement | null>(null);
  const guideVRef = useRef<HTMLDivElement | null>(null);
  const reticleRef = useRef<HTMLDivElement | null>(null);
  const coordHudRef = useRef<HTMLDivElement | null>(null);

  const downRef = useRef<{
    nx: number;
    ny: number;
    clientX: number;
    clientY: number;
    isDragging: boolean;
  } | null>(null);

  const setSubmittingSync = useCallback((next: boolean) => {
    submittingRef.current = next;
  }, []);

  const updateHoveredRect = useCallback((next: NormRect | null) => {
    hoveredRectRef.current = next;
    setHoveredRect(next);
  }, []);

  const updateDragRect = useCallback((next: NormRect | null) => {
    dragRectRef.current = next;
    setDragRect(next);
  }, []);

  const positionCrosshairAt = useCallback((clientX: number, clientY: number) => {
    lastCursorRef.current = { clientX, clientY };
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    if (guideHRef.current) {
      guideHRef.current.style.opacity = '1';
      guideHRef.current.style.transform = `translate3d(0, ${clientY}px, 0)`;
    }
    if (guideVRef.current) {
      guideVRef.current.style.opacity = '1';
      guideVRef.current.style.transform = `translate3d(${clientX}px, 0, 0)`;
    }
    if (reticleRef.current) {
      reticleRef.current.style.opacity = '1';
      reticleRef.current.style.transform = `translate3d(${clientX - 16}px, ${clientY - 16}px, 0)`;
    }
    if (coordHudRef.current) {
      const p = payloadRef.current;
      const monW = p?.monitorWidth ?? vw;
      const monH = p?.monitorHeight ?? vh;
      const px = Math.round((clientX / vw) * monW);
      const py = Math.round((clientY / vh) * monH);
      const offsetX = clientX > vw - 110 ? -96 : 16;
      const offsetY = clientY > vh - 42 ? -30 : 16;
      coordHudRef.current.style.opacity = '1';
      coordHudRef.current.style.transform = `translate3d(${clientX + offsetX}px, ${clientY + offsetY}px, 0)`;
      coordHudRef.current.textContent = `${px}, ${py}`;
    }
  }, []);

  const toNorm = useCallback((clientX: number, clientY: number) => {
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    return {
      nx: Math.max(0, Math.min(1, clientX / vw)),
      ny: Math.max(0, Math.min(1, clientY / vh)),
    };
  }, []);

  const loadPayload = useCallback(async () => {
    setSubmittingSync(false);
    updateDragRect(null);
    updateHoveredRect(null);
    downRef.current = null;
    depthOffsetRef.current = 0;
    try {
      const data = await invoke<InteractiveSnipPayload | null>('get_pending_snip_payload');
      if (!data) {
        payloadRef.current = null;
        setPayload(null);
        await invoke('cancel_interactive_snip').catch(() => {});
        return;
      }
      payloadRef.current = data;
      setPayload(data);

      const initNx =
        typeof data.initialCursorX === 'number' && Number.isFinite(data.initialCursorX)
          ? Math.max(0, Math.min(1, data.initialCursorX))
          : 0.5;
      const initNy =
        typeof data.initialCursorY === 'number' && Number.isFinite(data.initialCursorY)
          ? Math.max(0, Math.min(1, data.initialCursorY))
          : 0.5;
      const initX = initNx * Math.max(1, window.innerWidth);
      const initY = initNy * Math.max(1, window.innerHeight);
      requestAnimationFrame(() => {
        positionCrosshairAt(initX, initY);
      });
      if (data.rects.length > 0) {
        const hit = hitTestElement(data.rects, initNx, initNy, 0);
        updateHoveredRect(hit.rect);
      }
    } catch {
      payloadRef.current = null;
      setPayload(null);
      await invoke('cancel_interactive_snip').catch(() => {});
    }
  }, [positionCrosshairAt, setSubmittingSync, updateDragRect, updateHoveredRect]);

  const handleCancel = useCallback(async () => {
    if (submittingRef.current) return;
    setSubmittingSync(true);
    downRef.current = null;
    updateDragRect(null);
    try {
      await invoke('cancel_interactive_snip');
    } catch {
      setSubmittingSync(false);
    }
  }, [setSubmittingSync, updateDragRect]);

  const handleConfirm = useCallback(
    async (rect: NormRect) => {
      if (submittingRef.current) return;
      setSubmittingSync(true);
      downRef.current = null;
      try {
        await invoke('confirm_interactive_snip', {
          normX: rect.x,
          normY: rect.y,
          normW: rect.width,
          normH: rect.height,
        });
      } catch {
        try {
          await invoke('cancel_interactive_snip');
        } catch {
          setSubmittingSync(false);
        }
      }
    },
    [setSubmittingSync],
  );

  useEffect(() => {
    void loadPayload();
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen('vk-snip-start', () => {
      void loadPayload();
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [loadPayload]);

  useEffect(() => {
    const handleMoveClient = (clientX: number, clientY: number) => {
      positionCrosshairAt(clientX, clientY);
      if (submittingRef.current || !payloadRef.current) return;

      const { nx, ny } = toNorm(clientX, clientY);
      const down = downRef.current;
      if (down) {
        const dist = Math.hypot(clientX - down.clientX, clientY - down.clientY);
        if (down.isDragging || dist >= DRAG_THRESHOLD_PX) {
          down.isDragging = true;
          const x = Math.min(down.nx, nx);
          const y = Math.min(down.ny, ny);
          const width = Math.abs(nx - down.nx);
          const height = Math.abs(ny - down.ny);
          updateDragRect({ x, y, width, height });
        }
        return;
      }

      depthOffsetRef.current = 0;
      const hit = hitTestElement(payloadRef.current.rects, nx, ny, 0);
      const prev = hoveredRectRef.current;
      if (
        !prev ||
        Math.abs(prev.x - hit.rect.x) > 0.0005 ||
        Math.abs(prev.y - hit.rect.y) > 0.0005 ||
        Math.abs(prev.width - hit.rect.width) > 0.0005 ||
        Math.abs(prev.height - hit.rect.height) > 0.0005
      ) {
        updateHoveredRect(hit.rect);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      handleMoveClient(e.clientX, e.clientY);
    };
    const onMouseMove = (e: MouseEvent) => {
      const last = lastCursorRef.current;
      if (last && last.clientX === e.clientX && last.clientY === e.clientY) return;
      handleMoveClient(e.clientX, e.clientY);
    };
    const onWheel = (e: WheelEvent) => {
      if (submittingRef.current || !payloadRef.current || downRef.current?.isDragging) return;
      const cur = lastCursorRef.current;
      if (!cur) return;
      e.preventDefault();
      const { nx, ny } = toNorm(cur.clientX, cur.clientY);
      const delta = e.deltaY < 0 ? 1 : -1;
      const hit = hitTestElement(
        payloadRef.current.rects,
        nx,
        ny,
        depthOffsetRef.current + delta,
      );
      depthOffsetRef.current = hit.clampedDepth;
      updateHoveredRect(hit.rect);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void handleCancel();
      }
    };

    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('wheel', onWheel, { passive: false, capture: true });
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('mousemove', onMouseMove, true);
      window.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [handleCancel, positionCrosshairAt, toNorm, updateDragRect, updateHoveredRect]);

  const handlePointerDown = (e: React.PointerEvent) => {
    if (submittingRef.current) return;
    if (e.button === 2) {
      e.preventDefault();
      void handleCancel();
      return;
    }
    if (e.button !== 0) return;
    positionCrosshairAt(e.clientX, e.clientY);
    e.currentTarget.setPointerCapture(e.pointerId);
    const { nx, ny } = toNorm(e.clientX, e.clientY);
    downRef.current = {
      nx,
      ny,
      clientX: e.clientX,
      clientY: e.clientY,
      isDragging: false,
    };
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (submittingRef.current || e.button !== 0) return;
    const down = downRef.current;
    downRef.current = null;
    if (!down) return;

    if (down.isDragging) {
      const currentDrag = dragRectRef.current;
      if (currentDrag) {
        const pxW = currentDrag.width * window.innerWidth;
        const pxH = currentDrag.height * window.innerHeight;
        if (pxW >= MIN_DRAG_PX && pxH >= MIN_DRAG_PX) {
          void handleConfirm(currentDrag);
          return;
        }
      }
      updateDragRect(null);
      return;
    }

    const { nx, ny } = toNorm(e.clientX, e.clientY);
    const picked =
      hoveredRectRef.current ??
      (payloadRef.current ? hitTestElement(payloadRef.current.rects, nx, ny, 0).rect : null) ?? {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
      };
    void handleConfirm(picked);
  };

  const activeRect = dragRect ?? hoveredRect;
  const monW = payload?.monitorWidth ?? window.innerWidth;
  const monH = payload?.monitorHeight ?? window.innerHeight;
  const pixelW = activeRect ? Math.max(1, Math.round(activeRect.width * monW)) : 0;
  const pixelH = activeRect ? Math.max(1, Math.round(activeRect.height * monH)) : 0;
  const hudInside = activeRect ? activeRect.y * window.innerHeight < 36 : false;

  return (
    <div
      className="fixed inset-0 overflow-hidden select-none"
      style={{ cursor: 'none', background: '#000' }}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onContextMenu={(e) => {
        e.preventDefault();
        void handleCancel();
      }}
    >
      {payload && (
        <img
          src={payload.screenshotDataUrl}
          alt=""
          draggable={false}
          onError={() => {
            void invoke('cancel_interactive_snip').catch(() => {});
          }}
          className="fixed inset-0 w-full h-full pointer-events-none"
          style={{ objectFit: 'fill' }}
        />
      )}

      {/* 暗色遮罩与高亮框选区 */}
      {activeRect ? (
        <div
          className="fixed pointer-events-none"
          style={{
            left: `${activeRect.x * 100}%`,
            top: `${activeRect.y * 100}%`,
            width: `${activeRect.width * 100}%`,
            height: `${activeRect.height * 100}%`,
            boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.42)',
            border: '2px solid #0A84FF',
            borderRadius: dragRect ? '2px' : '6px',
            transition: dragRect
              ? 'none'
              : 'left 65ms ease-out, top 65ms ease-out, width 65ms ease-out, height 65ms ease-out',
          }}
        >
          <div
            className="absolute left-0 px-2 py-0.5 rounded-md text-[11px] font-mono font-medium text-white whitespace-nowrap max-w-[380px] truncate shadow-md"
            style={{
              top: hudInside ? 8 : -28,
              left: hudInside ? 8 : 0,
              background: 'rgba(20, 20, 24, 0.86)',
              backdropFilter: 'blur(12px)',
            }}
          >
            {pixelW} × {pixelH}
            {!dragRect && activeRect.title ? ` · ${activeRect.title}` : ''}
          </div>
        </div>
      ) : (
        <div
          className="fixed inset-0 pointer-events-none"
          style={{ background: 'rgba(0, 0, 0, 0.42)' }}
        />
      )}

      {/* 1:1 实时跟随全屏十字引导线 */}
      <div
        ref={guideHRef}
        className="fixed left-0 top-0 w-full pointer-events-none"
        style={{
          height: '1px',
          opacity: 0,
          background: 'rgba(255, 255, 255, 0.55)',
          boxShadow: '0 0 2px rgba(0, 0, 0, 0.85)',
          willChange: 'transform',
        }}
      />
      <div
        ref={guideVRef}
        className="fixed left-0 top-0 h-full pointer-events-none"
        style={{
          width: '1px',
          opacity: 0,
          background: 'rgba(255, 255, 255, 0.55)',
          boxShadow: '0 0 2px rgba(0, 0, 0, 0.85)',
          willChange: 'transform',
        }}
      />

      {/* 高对比度自定义 ➕ 十字准星 */}
      <div
        ref={reticleRef}
        className="fixed left-0 top-0 w-8 h-8 pointer-events-none z-30"
        style={{ opacity: 0, willChange: 'transform' }}
      >
        <svg viewBox="0 0 32 32" className="w-8 h-8 overflow-visible" aria-hidden="true">
          <line x1="16" y1="2" x2="16" y2="12" stroke="#000" strokeWidth="3.5" strokeLinecap="round" />
          <line x1="16" y1="20" x2="16" y2="30" stroke="#000" strokeWidth="3.5" strokeLinecap="round" />
          <line x1="2" y1="16" x2="12" y2="16" stroke="#000" strokeWidth="3.5" strokeLinecap="round" />
          <line x1="20" y1="16" x2="30" y2="16" stroke="#000" strokeWidth="3.5" strokeLinecap="round" />
          <line x1="16" y1="2" x2="16" y2="12" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
          <line x1="16" y1="20" x2="16" y2="30" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
          <line x1="2" y1="16" x2="12" y2="16" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
          <line x1="20" y1="16" x2="30" y2="16" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="16" cy="16" r="2.2" fill="#0A84FF" stroke="#fff" strokeWidth="1" />
        </svg>
      </div>

      {/* 随光标移动的实时像素坐标 HUD */}
      <div
        ref={coordHudRef}
        className="fixed left-0 top-0 pointer-events-none z-30 px-1.5 py-0.5 rounded text-[10px] font-mono text-white/95 shadow"
        style={{
          opacity: 0,
          background: 'rgba(20, 20, 24, 0.78)',
          border: '0.5px solid rgba(255, 255, 255, 0.16)',
          willChange: 'transform',
        }}
      />

      {/* 底部极简悬浮操作提示 */}
      <div
        className="fixed bottom-5 left-1/2 -translate-x-1/2 z-20 px-4 py-1.5 rounded-full text-xs text-white/95 pointer-events-none shadow-lg whitespace-nowrap"
        style={{
          background: 'rgba(20, 20, 24, 0.82)',
          backdropFilter: 'blur(18px)',
          border: '0.5px solid rgba(255, 255, 255, 0.16)',
        }}
      >
        {isMac
          ? '单击自动框选窗口 · 按住拖拽自由裁剪 · 滚轮切换层级 · Esc / 右键取消'
          : '单击自动框选元素 · 按住拖拽自由裁剪 · 滚轮切换层级 · Esc / 右键取消'}
      </div>
    </div>
  );
}
