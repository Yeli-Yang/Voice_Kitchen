import { useEffect, useRef } from 'react';
import { isTauriEnvironment } from '../services/platform/platform-bridge';
import { useRuntimeStore } from '../store/runtime-store';

interface WaveformVisualizerProps {
  micLevel?: number;
  sysLevel?: number;
  active: boolean;
  compact?: boolean;
  subscribeRuntime?: boolean;
  subscribeOverlayLevels?: boolean;
}

const SILENCE_EPS = 0.005;

/**
 * 基于 Canvas + requestAnimationFrame 的真实双轨电平条形波形：
 * - 当 subscribeRuntime=true 时直接订阅 runtime-store，不经过 React state，彻底避免父组件高频重渲染。
 * - 当 subscribeOverlayLevels=true 且处于 Tauri 环境时，直接监听 vk-overlay-levels 事件写入 ref，零 React setState。
 * - 适配 prefers-reduced-motion（降低刷新频率/静态电平指示）、全静音稳态暂停 rAF、跨屏 DPR 变化自动重算分辨率。
 */
export function WaveformVisualizer({
  micLevel = 0,
  sysLevel = 0,
  active,
  compact = false,
  subscribeRuntime = false,
  subscribeOverlayLevels = false,
}: WaveformVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const micRef = useRef(micLevel);
  const sysRef = useRef(sysLevel);
  const wakeRef = useRef<(() => void) | null>(null);
  const halfCount = compact ? 6 : 14;
  const barWidth = compact ? 3 : 4;
  const barGap = compact ? 4 : 6;
  const heightPx = compact ? 20 : 64;
  const widthPx = halfCount * 2 * barWidth + (halfCount * 2 - 1) * barGap;

  useEffect(() => {
    if (!subscribeRuntime && !subscribeOverlayLevels) {
      micRef.current = micLevel;
      sysRef.current = sysLevel;
      if (micLevel > SILENCE_EPS || sysLevel > SILENCE_EPS) {
        wakeRef.current?.();
      }
    }
  }, [micLevel, sysLevel, subscribeRuntime, subscribeOverlayLevels]);

  useEffect(() => {
    if (!subscribeRuntime) return;
    const initial = useRuntimeStore.getState();
    micRef.current = initial.micLevel;
    sysRef.current = initial.sysLevel;
    if (initial.micLevel > SILENCE_EPS || initial.sysLevel > SILENCE_EPS) {
      wakeRef.current?.();
    }
    return useRuntimeStore.subscribe((state) => {
      micRef.current = state.micLevel;
      sysRef.current = state.sysLevel;
      if (state.micLevel > SILENCE_EPS || state.sysLevel > SILENCE_EPS) {
        wakeRef.current?.();
      }
    });
  }, [subscribeRuntime]);

  useEffect(() => {
    if (!subscribeOverlayLevels || !isTauriEnvironment()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void import('@tauri-apps/api/event')
      .then(async ({ listen }) => {
        const fn = await listen<{ micLevel: number; sysLevel: number }>(
          'vk-overlay-levels',
          (ev) => {
            const nextMic =
              typeof ev.payload?.micLevel === 'number' && Number.isFinite(ev.payload.micLevel)
                ? ev.payload.micLevel
                : 0;
            const nextSys =
              typeof ev.payload?.sysLevel === 'number' && Number.isFinite(ev.payload.sysLevel)
                ? ev.payload.sysLevel
                : 0;
            micRef.current = nextMic;
            sysRef.current = nextSys;
            if (nextMic > SILENCE_EPS || nextSys > SILENCE_EPS) {
              wakeRef.current?.();
            }
          },
        );
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [subscribeOverlayLevels]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const syncCanvasSize = () => {
      dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      canvas.width = Math.round(widthPx * dpr);
      canvas.height = Math.round(heightPx * dpr);
    };
    syncCanvasSize();

    const micHistory = new Float32Array(halfCount);
    const sysHistory = new Float32Array(halfCount);
    let lastSampleAt = 0;
    let rafId = 0;

    let reducedMotion =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    const reducedMotionMq =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    let micColor = '#0a84ff';
    let sysColor = '#5e5ce6';
    const refreshColors = () => {
      const style = getComputedStyle(canvas);
      micColor = style.getPropertyValue('--vk-accent').trim() || '#0a84ff';
      sysColor = style.getPropertyValue('--vk-indigo').trim() || '#5e5ce6';
    };
    refreshColors();

    const draw = () => {
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, widthPx, heightPx);

      const drawBar = (idx: number, lvl: number, color: string) => {
        const scale = active ? Math.max(0.14, Math.min(1, lvl * 1.15)) : 0.14;
        const barH = Math.max(3, heightPx * scale);
        const x = idx * (barWidth + barGap);
        const y = (heightPx - barH) / 2;
        const r = barWidth / 2;
        ctx.globalAlpha = active && lvl > 0.01 ? 0.92 : 0.32;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.roundRect(x, y, barWidth, barH, r);
        ctx.fill();
      };

      for (let i = 0; i < halfCount; i++) {
        drawBar(i, micHistory[i], micColor);
      }
      for (let i = 0; i < halfCount; i++) {
        drawBar(halfCount + i, sysHistory[i], sysColor);
      }
      ctx.restore();
    };

    let dprMq: MediaQueryList | null = null;
    const bindDprListener = () => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
      dprMq?.removeEventListener('change', onDprChange);
      dprMq = window.matchMedia(`(resolution: ${dpr}dppx)`);
      dprMq.addEventListener('change', onDprChange);
    };
    const onDprChange = () => {
      const nextDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      if (nextDpr !== dpr) {
        syncCanvasSize();
        draw();
      }
      bindDprListener();
    };
    bindDprListener();

    const onWindowResize = () => {
      const nextDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      if (nextDpr !== dpr) {
        syncCanvasSize();
        draw();
        bindDprListener();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', onWindowResize);
    }

    let themeObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      themeObserver = new MutationObserver(() => {
        refreshColors();
        draw();
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
    }

    if (!active) {
      wakeRef.current = null;
      draw();
      return () => {
        dprMq?.removeEventListener('change', onDprChange);
        if (typeof window !== 'undefined') {
          window.removeEventListener('resize', onWindowResize);
        }
        themeObserver?.disconnect();
      };
    }

    const isAllSilent = (): boolean => {
      if (micRef.current > SILENCE_EPS || sysRef.current > SILENCE_EPS) return false;
      for (let i = 0; i < halfCount; i++) {
        if (micHistory[i] > SILENCE_EPS || sysHistory[i] > SILENCE_EPS) return false;
      }
      return true;
    };

    const sampleAndDraw = () => {
      const micVal = micRef.current > SILENCE_EPS ? micRef.current : 0;
      const sysVal = sysRef.current > SILENCE_EPS ? sysRef.current : 0;

      if (reducedMotion) {
        // 减动效模式：静态电平指示，不做滚动波形动画
        for (let i = 0; i < halfCount; i++) {
          const weight = 0.55 + 0.45 * ((i + 1) / halfCount);
          micHistory[i] = micVal * weight;
          const sysWeight = 0.55 + 0.45 * ((halfCount - i) / halfCount);
          sysHistory[i] = sysVal * sysWeight;
        }
      } else {
        for (let i = 0; i < halfCount - 1; i++) {
          micHistory[i] = micHistory[i + 1];
        }
        micHistory[halfCount - 1] = micVal;

        for (let i = halfCount - 1; i > 0; i--) {
          sysHistory[i] = sysHistory[i - 1];
        }
        sysHistory[0] = sysVal;
      }
      draw();
    };

    const tick = (now: number) => {
      const interval = reducedMotion ? 250 : 48;
      if (now - lastSampleAt >= interval) {
        lastSampleAt = now;
        sampleAndDraw();
        if (isAllSilent()) {
          rafId = 0;
          return;
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    const wake = () => {
      if (!rafId) {
        lastSampleAt = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };
    wakeRef.current = wake;

    const onReducedMotionChange = (ev: MediaQueryListEvent) => {
      reducedMotion = ev.matches;
      sampleAndDraw();
      if (!isAllSilent()) {
        wake();
      }
    };
    reducedMotionMq?.addEventListener('change', onReducedMotionChange);

    draw();
    if (!isAllSilent()) {
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      wakeRef.current = null;
      if (rafId) window.cancelAnimationFrame(rafId);
      reducedMotionMq?.removeEventListener('change', onReducedMotionChange);
      dprMq?.removeEventListener('change', onDprChange);
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', onWindowResize);
      }
      themeObserver?.disconnect();
    };
  }, [active, halfCount, barWidth, barGap, heightPx, widthPx]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: widthPx, height: heightPx }}
      aria-label="双轨音频真实电平波形"
    />
  );
}
