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
}

interface InteractiveSnipPayload {
  sessionId: string;
  screenshotDataUrl: string;
  monitorWidth: number;
  monitorHeight: number;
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

export function SnipperOverlay() {
  const [payload, setPayload] = useState<InteractiveSnipPayload | null>(null);
  const [hoveredRect, setHoveredRect] = useState<NormRect | null>(null);
  const [dragRect, setDragRect] = useState<NormRect | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const dragRectRef = useRef<NormRect | null>(null);
  const downRef = useRef<{
    nx: number;
    ny: number;
    clientX: number;
    clientY: number;
    isDragging: boolean;
  } | null>(null);

  const updateDragRect = useCallback((next: NormRect | null) => {
    dragRectRef.current = next;
    setDragRect(next);
  }, []);

  const loadPayload = useCallback(async () => {
    setSubmitting(false);
    updateDragRect(null);
    setHoveredRect(null);
    downRef.current = null;
    try {
      const data = await invoke<InteractiveSnipPayload | null>('get_pending_snip_payload');
      if (!data) {
        setPayload(null);
        await invoke('cancel_interactive_snip').catch(() => {});
        return;
      }
      setPayload(data);
      if (data.rects.length > 0) {
        const fallback = data.rects[data.rects.length - 1];
        setHoveredRect({
          x: fallback.x,
          y: fallback.y,
          width: fallback.width,
          height: fallback.height,
          title: fallback.title,
        });
      }
    } catch {
      setPayload(null);
      await invoke('cancel_interactive_snip').catch(() => {});
    }
  }, [updateDragRect]);

  const handleCancel = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    downRef.current = null;
    updateDragRect(null);
    try {
      await invoke('cancel_interactive_snip');
    } catch {
      setSubmitting(false);
    }
  }, [submitting, updateDragRect]);

  const handleConfirm = useCallback(
    async (rect: NormRect) => {
      if (submitting) return;
      setSubmitting(true);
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
          setSubmitting(false);
        }
      }
    },
    [submitting],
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
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void handleCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleCancel]);

  const hitTestWindow = (nx: number, ny: number): NormRect | null => {
    if (!payload) return null;
    for (const r of payload.rects) {
      if (nx >= r.x && nx <= r.x + r.width && ny >= r.y && ny <= r.y + r.height) {
        return { x: r.x, y: r.y, width: r.width, height: r.height, title: r.title };
      }
    }
    return { x: 0, y: 0, width: 1, height: 1, title: '整个屏幕' };
  };

  const toNorm = (clientX: number, clientY: number) => {
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    return {
      nx: Math.max(0, Math.min(1, clientX / vw)),
      ny: Math.max(0, Math.min(1, clientY / vh)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (submitting) return;
    if (e.button === 2) {
      e.preventDefault();
      void handleCancel();
      return;
    }
    if (e.button !== 0) return;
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

  const handlePointerMove = (e: React.PointerEvent) => {
    if (submitting || !payload) return;
    const { nx, ny } = toNorm(e.clientX, e.clientY);
    const down = downRef.current;
    if (down) {
      const dist = Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY);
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
    setHoveredRect(hitTestWindow(nx, ny));
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (submitting || e.button !== 0) return;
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

    // 单击（未拖拽）：直接选定当前自动框选的窗口/元素
    const { nx, ny } = toNorm(e.clientX, e.clientY);
    const picked = hoveredRect ?? hitTestWindow(nx, ny) ?? { x: 0, y: 0, width: 1, height: 1 };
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
      style={{ cursor: 'crosshair', background: '#000' }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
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
          }}
        >
          <div
            className="absolute left-0 px-2 py-0.5 rounded-md text-[11px] font-mono font-medium text-white whitespace-nowrap max-w-[360px] truncate shadow-md"
            style={{
              top: hudInside ? 8 : -28,
              left: hudInside ? 8 : 0,
              background: 'rgba(20, 20, 24, 0.84)',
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

      {/* 顶部居中轻量操作提示胶囊 */}
      <div
        className="fixed top-4 left-1/2 -translate-x-1/2 px-3.5 py-1.5 rounded-full text-xs font-medium text-white pointer-events-none shadow-lg"
        style={{
          background: 'rgba(20, 20, 24, 0.78)',
          backdropFilter: 'blur(14px)',
          border: '1px solid rgba(255, 255, 255, 0.16)',
        }}
      >
        单击选定高亮窗口 · 按住拖拽自由截屏 · 右键 / Esc 取消
      </div>
    </div>
  );
}
