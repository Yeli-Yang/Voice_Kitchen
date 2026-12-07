import { useEffect, useRef } from 'react';
import { useRuntimeStore } from '../store/runtime-store';

interface WaveformVisualizerProps {
  micLevel?: number;
  sysLevel?: number;
  active: boolean;
  compact?: boolean;
  subscribeRuntime?: boolean;
}

/**
 * 基于 Canvas + requestAnimationFrame 的真实双轨电平条形波形：
 * - 当 subscribeRuntime=true 时直接订阅 runtime-store，不经过 React state，彻底避免父组件高频重渲染。
 * - 静音时保持静止底线，真实反映麦克风与系统音电平变化。
 */
export function WaveformVisualizer({
  micLevel = 0,
  sysLevel = 0,
  active,
  compact = false,
  subscribeRuntime = false,
}: WaveformVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const micRef = useRef(micLevel);
  const sysRef = useRef(sysLevel);
  const halfCount = compact ? 6 : 14;
  const barWidth = compact ? 3 : 4;
  const barGap = compact ? 4 : 6;
  const heightPx = compact ? 20 : 64;
  const widthPx = halfCount * 2 * barWidth + (halfCount * 2 - 1) * barGap;

  useEffect(() => {
    if (!subscribeRuntime) {
      micRef.current = micLevel;
      sysRef.current = sysLevel;
    }
  }, [micLevel, sysLevel, subscribeRuntime]);

  useEffect(() => {
    if (!subscribeRuntime) return;
    micRef.current = useRuntimeStore.getState().micLevel;
    sysRef.current = useRuntimeStore.getState().sysLevel;
    return useRuntimeStore.subscribe((state) => {
      micRef.current = state.micLevel;
      sysRef.current = state.sysLevel;
    });
  }, [subscribeRuntime]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    canvas.width = widthPx * dpr;
    canvas.height = heightPx * dpr;

    const micHistory = new Float32Array(halfCount);
    const sysHistory = new Float32Array(halfCount);
    let lastSampleAt = 0;
    let rafId = 0;

    let micColor = '#0a84ff';
    let sysColor = '#5e5ce6';
    const refreshColors = () => {
      const style = getComputedStyle(canvas);
      micColor = style.getPropertyValue('--vk-accent').trim() || '#0a84ff';
      sysColor = style.getPropertyValue('--vk-indigo').trim() || '#5e5ce6';
    };
    refreshColors();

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

    if (!active) {
      draw();
      return () => {
        themeObserver?.disconnect();
      };
    }

    const tick = (now: number) => {
      if (now - lastSampleAt >= 48) {
        lastSampleAt = now;
        for (let i = 0; i < halfCount - 1; i++) {
          micHistory[i] = micHistory[i + 1];
        }
        micHistory[halfCount - 1] = micRef.current;

        for (let i = halfCount - 1; i > 0; i--) {
          sysHistory[i] = sysHistory[i - 1];
        }
        sysHistory[0] = sysRef.current;
        draw();
      }
      rafId = window.requestAnimationFrame(tick);
    };

    draw();
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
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
