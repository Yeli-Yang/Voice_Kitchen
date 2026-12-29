import { useCallback, useEffect, useRef, useState } from 'react';
import { Maximize2, X } from 'lucide-react';
import { useRuntimeStore } from '../store/runtime-store';

interface NormRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MIN_DRAG_PX = 14;

/**
 * Web / 移动端全屏交互式截图裁剪覆盖层：
 * - 鼠标/触控在画面上按住拖拽即可精准框选局部区域并立即分析；
 * - 支持一键「截取整张画面」与 Esc / 右键静默取消。
 */
export function WebSnipperModal() {
  const req = useRuntimeStore((s) => s.webSnipRequest);
  const [dragRect, setDragRect] = useState<NormRect | null>(null);
  const dragRectRef = useRef<NormRect | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const reticleRef = useRef<HTMLDivElement | null>(null);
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

  const cancel = useCallback(() => {
    downRef.current = null;
    updateDragRect(null);
    useRuntimeStore.getState().webSnipRequest?.resolve(null);
  }, [updateDragRect]);

  const confirm = useCallback(
    (rect: NormRect) => {
      downRef.current = null;
      updateDragRect(null);
      useRuntimeStore.getState().webSnipRequest?.resolve(rect);
    },
    [updateDragRect],
  );

  useEffect(() => {
    if (!req) {
      downRef.current = null;
      updateDragRect(null);
      return;
    }
    try {
      window.focus();
    } catch {
      // ignore browser focus restrictions
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [req, cancel, updateDragRect]);

  if (!req) return null;

  const toStageNorm = (clientX: number, clientY: number) => {
    const box = stageRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || box.height <= 0) {
      return { nx: 0, ny: 0, boxW: 1, boxH: 1 };
    }
    return {
      nx: Math.max(0, Math.min(1, (clientX - box.left) / box.width)),
      ny: Math.max(0, Math.min(1, (clientY - box.top) / box.height)),
      boxW: box.width,
      boxH: box.height,
    };
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (reticleRef.current && e.pointerType === 'mouse') {
      const box = stageRef.current?.getBoundingClientRect();
      if (box) {
        if (stageRef.current && stageRef.current.style.cursor !== 'none') {
          stageRef.current.style.cursor = 'none';
        }
        const lx = e.clientX - box.left;
        const ly = e.clientY - box.top;
        reticleRef.current.style.opacity = '1';
        reticleRef.current.style.transform = `translate3d(${lx - 14}px, ${ly - 14}px, 0)`;
      }
    } else if (stageRef.current && stageRef.current.style.cursor !== 'crosshair') {
      stageRef.current.style.cursor = 'crosshair';
    }
    const down = downRef.current;
    if (!down) return;
    const { nx, ny } = toStageNorm(e.clientX, e.clientY);
    const dist = Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY);
    if (down.isDragging || dist >= 6) {
      down.isDragging = true;
      updateDragRect({
        x: Math.min(down.nx, nx),
        y: Math.min(down.ny, ny),
        width: Math.abs(nx - down.nx),
        height: Math.abs(ny - down.ny),
      });
    }
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button === 2) {
      e.preventDefault();
      cancel();
      return;
    }
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const { nx, ny } = toStageNorm(e.clientX, e.clientY);
    downRef.current = {
      nx,
      ny,
      clientX: e.clientX,
      clientY: e.clientY,
      isDragging: false,
    };
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    const down = downRef.current;
    downRef.current = null;
    if (!down) return;
    const { boxW, boxH } = toStageNorm(e.clientX, e.clientY);
    const cur = dragRectRef.current;
    if (down.isDragging && cur && cur.width * boxW >= MIN_DRAG_PX && cur.height * boxH >= MIN_DRAG_PX) {
      confirm(cur);
      return;
    }
    updateDragRect(null);
  };

  const pixelW = dragRect ? Math.max(1, Math.round(dragRect.width * req.width)) : req.width;
  const pixelH = dragRect ? Math.max(1, Math.round(dragRect.height * req.height)) : req.height;

  return (
    <div
      className="fixed inset-0 z-[120] flex flex-col items-center justify-center p-3 sm:p-6 select-none"
      style={{ background: 'rgba(10, 10, 14, 0.88)', backdropFilter: 'blur(12px)' }}
      onContextMenu={(e) => {
        e.preventDefault();
        cancel();
      }}
    >
      {/* 顶部操作胶囊 */}
      <div
        className="mb-3 px-3 sm:px-4 py-2 rounded-2xl flex flex-wrap items-center justify-center gap-2 sm:gap-3 text-xs text-white shadow-xl"
        style={{
          background: 'rgba(28, 28, 34, 0.92)',
          border: '0.5px solid rgba(255, 255, 255, 0.16)',
        }}
      >
        <span className="text-white/85">在画面上拖拽框选重点区域，或直接分析整张画面</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => confirm({ x: 0, y: 0, width: 1, height: 1 })}
            className="vk-pressable inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl font-semibold text-white"
            style={{ background: 'var(--vk-accent)' }}
          >
            <Maximize2 className="w-3.5 h-3.5" />
            截取整张画面
          </button>
          <button
            type="button"
            onClick={cancel}
            className="vk-pressable inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl font-medium text-white/85 hover:text-white"
            style={{ background: 'rgba(255, 255, 255, 0.12)' }}
          >
            <X className="w-3.5 h-3.5" />
            取消
          </button>
        </div>
      </div>

      {/* 裁剪画布舞台 */}
      <div
        ref={stageRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={() => {
          if (reticleRef.current) reticleRef.current.style.opacity = '0';
          if (stageRef.current) stageRef.current.style.cursor = 'crosshair';
        }}
        className="relative max-w-full max-h-[82vh] rounded-xl overflow-hidden shadow-2xl border border-white/15"
        style={{ touchAction: 'none', cursor: 'crosshair' }}
      >
        <img
          src={req.screenshotDataUrl}
          alt="待裁剪画面"
          draggable={false}
          className="block max-w-[94vw] max-h-[80vh] w-auto h-auto pointer-events-none"
        />

        {dragRect && (
          <div
            className="absolute pointer-events-none"
            style={{
              left: `${dragRect.x * 100}%`,
              top: `${dragRect.y * 100}%`,
              width: `${dragRect.width * 100}%`,
              height: `${dragRect.height * 100}%`,
              boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.48)',
              border: '2px solid #0A84FF',
              borderRadius: '3px',
            }}
          >
            <div
              className="absolute left-1 top-1 px-2 py-0.5 rounded-md text-[11px] font-mono text-white whitespace-nowrap shadow"
              style={{ background: 'rgba(20, 20, 24, 0.85)' }}
            >
              {pixelW} × {pixelH}
            </div>
          </div>
        )}

        {/* 桌面鼠标高精度 ➕ 准星 */}
        <div
          ref={reticleRef}
          className="absolute left-0 top-0 w-7 h-7 pointer-events-none z-20"
          style={{ opacity: 0, willChange: 'transform', filter: 'drop-shadow(0 1px 2px rgba(0, 0, 0, 0.45))' }}
        >
          <svg viewBox="0 0 28 28" className="w-7 h-7 overflow-visible" aria-hidden="true">
            <line x1="14" y1="2" x2="14" y2="10" stroke="#000" strokeWidth="3" strokeLinecap="round" />
            <line x1="14" y1="18" x2="14" y2="26" stroke="#000" strokeWidth="3" strokeLinecap="round" />
            <line x1="2" y1="14" x2="10" y2="14" stroke="#000" strokeWidth="3" strokeLinecap="round" />
            <line x1="18" y1="14" x2="26" y2="14" stroke="#000" strokeWidth="3" strokeLinecap="round" />
            <line x1="14" y1="2" x2="14" y2="10" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
            <line x1="14" y1="18" x2="14" y2="26" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
            <line x1="2" y1="14" x2="10" y2="14" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
            <line x1="18" y1="14" x2="26" y2="14" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
            <circle cx="14" cy="14" r="2" fill="#0A84FF" stroke="#fff" strokeWidth="0.9" />
          </svg>
        </div>
      </div>
    </div>
  );
}
