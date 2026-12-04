import { useEffect, useState } from 'react';

interface WaveformVisualizerProps {
  micLevel: number;
  sysLevel: number;
  active: boolean;
  compact?: boolean;
}

export function WaveformVisualizer({
  micLevel,
  sysLevel,
  active,
  compact = false,
}: WaveformVisualizerProps) {
  const barCount = compact ? 12 : 28;
  const [phase, setPhase] = useState(0);

  useEffect(() => {
    if (!active) return;
    let raf = 0;
    const loop = (t: number) => {
      setPhase(t * 0.006);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [active]);

  const bars = Array.from({ length: barCount }, (_, i) => {
    const isMicSide = i < barCount / 2;
    const baseLevel = isMicSide ? micLevel : sysLevel;
    const wave = active ? Math.abs(Math.sin(phase + i * 0.45)) * 0.45 + 0.15 : 0.08;
    const heightPct = Math.min(100, Math.max(12, Math.round((baseLevel * 0.85 + wave * (active ? 0.5 : 0.15)) * 100)));
    return {
      key: i,
      heightPct,
      color: isMicSide ? 'var(--vk-accent)' : 'var(--vk-indigo)',
    };
  });

  return (
    <div
      className={`flex items-center justify-center ${compact ? 'gap-1 h-5' : 'gap-1.5 h-16'}`}
      aria-label="双轨音频实时波形"
    >
      {bars.map((bar) => (
        <div
          key={bar.key}
          className="rounded-full transition-[height] duration-75"
          style={{
            width: compact ? 3 : 4,
            height: `${bar.heightPct}%`,
            background: bar.color,
            opacity: active ? 0.92 : 0.35,
          }}
        />
      ))}
    </div>
  );
}
