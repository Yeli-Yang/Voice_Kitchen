/**
 * 16kHz 单声道轻量级人声增强与自适应降噪 DSP 链路（纯 TypeScript，零外部依赖）：
 * 1. 80Hz 一阶高通滤波：滤除空调、风扇、电流与桌震低频嗡鸣；
 * 2. 轻度人声临场感提升（1.5kHz-4kHz 辅音清晰度增强）；
 * 3. 自适应平滑噪声门（Soft Noise Gate）：静音底噪段柔和衰减（约 -13dB），人声段透明放行；
 * 4. 双轨独立自适应 AGC + tanh 软限幅：温和拉亮偏轻人声，突发大声快速压回防削波。
 */
export class VoiceEnhancer {
  private readonly channel: 'mic' | 'sys';
  private readonly maxGain: number;
  private readonly agcFloorRms: number;
  private hpPrevX = 0;
  private hpPrevY = 0;
  private preEmphPrev = 0;
  private noiseFloor = 0.004;
  private gateGain = 1.0;
  private agcGain: number;

  constructor(channel: 'mic' | 'sys') {
    this.channel = channel;
    this.maxGain = channel === 'sys' ? 3.5 : 2.8;
    this.agcFloorRms = channel === 'sys' ? 0.004 : 0.008;
    this.agcGain = channel === 'sys' ? 1.35 : 1.1;
  }

  reset(): void {
    this.hpPrevX = 0;
    this.hpPrevY = 0;
    this.preEmphPrev = 0;
    this.noiseFloor = 0.004;
    this.gateGain = 1.0;
    this.agcGain = this.channel === 'sys' ? 1.35 : 1.1;
  }

  /**
   * 第一步：80Hz 高通去低频嗡鸣（在 VAD / Echo Gate 能量检测前执行，保证测量基准干净且不扭曲双轨相对音量）。
   */
  applyHighPassInPlace(samples: Float32Array): void {
    // alpha = RC / (RC + dt) ≈ 0.969 @ 80Hz, 16kHz
    const alpha = 0.969;
    let prevX = this.hpPrevX;
    let prevY = this.hpPrevY;
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i];
      const y = alpha * (prevY + x - prevX);
      prevX = x;
      prevY = y;
      samples[i] = y;
    }
    this.hpPrevX = prevX;
    this.hpPrevY = prevY;
  }

  /**
   * 第二步：基于已测得的纯净帧 RMS 执行平滑降噪门 + 人声清晰度提升 + 自适应 AGC + tanh 软限幅。
   */
  enhanceFrameInPlace(samples: Float32Array, rawRms: number, isSpeechActive: boolean): void {
    if (samples.length === 0) return;

    // 更新静音底噪基底
    if (!isSpeechActive && rawRms < 0.03) {
      this.noiseFloor = Math.max(0.0015, Math.min(0.025, this.noiseFloor * 0.95 + rawRms * 0.05));
    }

    // 自适应平滑噪声门：低底噪帧柔和衰减至 0.22（约 -13dB），人声帧快速打开至 1.0
    const gateThreshold = this.noiseFloor * (this.channel === 'sys' ? 1.7 : 1.9);
    const targetGate = isSpeechActive || rawRms >= gateThreshold ? 1.0 : 0.22;
    const gateAlpha = targetGate > this.gateGain ? 0.45 : 0.14;
    this.gateGain = this.gateGain * (1 - gateAlpha) + targetGate * gateAlpha;

    // 仅在有效人声段缓慢更新 AGC，防止放大静音底噪
    if (isSpeechActive && rawRms > this.agcFloorRms) {
      const targetRms = 0.11;
      const desired = Math.max(1.0, Math.min(this.maxGain, targetRms / rawRms));
      const agcAlpha = desired < this.agcGain ? 0.35 : 0.08;
      this.agcGain = this.agcGain * (1 - agcAlpha) + desired * agcAlpha;
    }

    const totalGain = this.gateGain * this.agcGain;
    let prev = this.preEmphPrev;
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i];
      // 轻度人声清晰度预加重（提升 1.5kHz-4kHz 辅音辨识度，同时保持整体增益均衡）
      const crisped = 0.88 * x + 0.14 * (x - prev);
      prev = x;
      const boosted = crisped * totalGain;
      samples[i] = Math.abs(boosted) > 0.85 ? Math.tanh(boosted) : boosted;
    }
    this.preEmphPrev = prev;
  }
}
