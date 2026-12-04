import { useEffect, useState } from 'react';

interface WaveformVisualizerProps {
  micLevel: number;
  sysLevel: number;
  active: boolean;
  compact?: boolean;
}

/**
 * 真实双轨电平条形波形：完全基于真实 micLevel / sysLevel 历史轨迹缩放，不叠加虚假正弦波动；
 * 静音时保持静止底线，帮助用户直观判断麦克风/系统音是否实际收音。
 */
export function WaveformVisualizer({
  micLevel,
  sysLevel,
  active,
  compact = false,
}: WaveformVisualizerProps) {
  const halfCount = compact ? 6 : 14;
  const [micHistory, setMicHistory] = useState<number[]>(() => Array(halfCount).fill(0));
  const [sysHistory, setSysHistory] = useState<number[]>(() => Array(halfCount).fill(0));

  useEffect(() => {
    if (!active) {
      setMicHistory(Array(halfCount).fill(0));
      setSysHistory(Array(halfCount).fill(0));
      return;
    }
    setMicHistory((prev) => [...prev.slice(-(halfCount - 1)), micLevel]);
    setSysHistory((prev) => [sysLevel, ...prev.slice(0, halfCount - 1)]);
  }, [micLevel, sysLevel, active, halfCount]);

  return (
    <div
      className={`flex items-center justify-center ${compact ? 'gap-1 h-5' : 'gap-1.5 h-16'}`}
      aria-label="双轨音频真实电平波形"
    >
      {micHistory.map((lvl, i) => {
        const scale = active ? Math.max(0.14, Math.min(1, lvl * 1.15)) : 0.14;
        return (
          <div
            key={`mic-${i}`}
            className="h-full flex items-center"
            style={{ width: compact ? 3 : 4 }}
          >
            <div
              className="w-full h-full rounded-full transition-transform duration-100 ease-out origin-center"
              style={{
                transform: `scaleY(${scale})`,
                background: 'var(--vk-accent)',
                opacity: active && lvl > 0.01 ? 0.92 : 0.32,
              }}
            />
          </div>
        );
      })}
      {sysHistory.map((lvl, i) => {
        const scale = active ? Math.max(0.14, Math.min(1, lvl * 1.15)) : 0.14;
        return (
          <div
            key={`sys-${i}`}
            className="h-full flex items-center"
            style={{ width: compact ? 3 : 4 }}
          >
            <div
              className="w-full h-full rounded-full transition-transform duration-100 ease-out origin-center"
              style={{
                transform: `scaleY(${scale})`,
                background: 'var(--vk-indigo)',
                opacity: active && lvl > 0.01 ? 0.92 : 0.32,
              }}
            />
          </div>
        );
      })}
    </div>
  );
}
