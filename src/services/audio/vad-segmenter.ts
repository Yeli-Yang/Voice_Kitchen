/**
 * 16kHz 单声道双轨独立 VAD（语音端点检测）与跨通道串音抑制状态机。
 * 每帧固定 30ms（480 个 16kHz 采样点）：
 * - 独立维护麦克风 (`mic`) 与系统音频 (`sys`) 的自适应噪声基底、迟滞阈值、240ms 句首预缓冲与句末 600ms 自动封片。
 * - 当同时采集系统音时，对麦克风轨施加动态串音门限（Echo Gate），抑制外放回声误触发，同时保留真人高能量插话（barge-in）。
 */

import { VoiceEnhancer } from './voice-enhancer';

export const VAD_SAMPLE_RATE = 16000;
export const VAD_FRAME_SAMPLES = 480; // 30ms
export const VAD_FRAME_MS = 30;

const PRE_ROLL_FRAMES = 10; // 300ms（更完整保留句首轻声起音）
const ONSET_FRAMES = 3; // 90ms
const END_SILENCE_FRAMES = 11; // 330ms（同传级快速换人/插话切句）
const SOFT_MAX_FRAMES = 120; // 3.6s（按意群自然切分，再由同发言人语义拼接）
const SOFT_PAUSE_FRAMES = 4; // 120ms 短换气停顿切分
const HARD_MAX_FRAMES = 300; // 9s 硬上限能量谷底切分
const MIN_UTTERANCE_FRAMES = 15; // 450ms 麦克风最小有效整句
const MIN_SYS_UTTERANCE_FRAMES = 9; // 270ms 系统音最小有效句（保留“好的/对/明白”等短回应）
const MIN_FLUSH_FRAMES = 8; // 240ms 暂停/停止冲刷最小长度

export interface VadEmittedChunk {
  channel: 'mic' | 'sys';
  samples: Float32Array;
  startMs: number;
  endMs: number;
}

export function downsample48kBoxTo16k(samples48k: Float32Array): Float32Array {
  if (samples48k.length < 3) return new Float32Array(0);
  const outLen = Math.floor(samples48k.length / 3);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const base = i * 3;
    out[i] = (samples48k[base] + samples48k[base + 1] + samples48k[base + 2]) / 3;
  }
  return out;
}

function analyzeFrame(frame: Float32Array): { rms: number; zcr: number } {
  const n = frame.length;
  if (n === 0) return { rms: 0, zcr: 0 };
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += frame[i];
  }
  const mean = sum / n;

  let sqSum = 0;
  let zeroCrossings = 0;
  let prev = frame[0] - mean;
  for (let i = 0; i < n; i++) {
    const centered = frame[i] - mean;
    sqSum += centered * centered;
    if (i > 0 && ((prev >= 0 && centered < 0) || (prev < 0 && centered >= 0))) {
      zeroCrossings += 1;
    }
    prev = centered;
  }
  return {
    rms: Math.sqrt(sqSum / n),
    zcr: zeroCrossings / n,
  };
}

class ChannelVadState {
  readonly channel: 'mic' | 'sys';
  readonly enhancer: VoiceEnhancer;
  noiseFloor = 0.004;
  speaking = false;
  onsetCount = 0;
  silenceCount = 0;
  pendingStaging = new Float32Array(0);
  preRoll: Float32Array[] = [];
  activeFrames: Float32Array[] = [];
  processedMs = 0;
  utteranceStartMs = 0;
  hasSpeechInActive = false;

  constructor(channel: 'mic' | 'sys') {
    this.channel = channel;
    this.enhancer = new VoiceEnhancer(channel);
  }

  pushRaw(samples16k: Float32Array): Float32Array[] {
    if (samples16k.length === 0) return [];
    const merged = new Float32Array(this.pendingStaging.length + samples16k.length);
    merged.set(this.pendingStaging, 0);
    merged.set(samples16k, this.pendingStaging.length);

    const frames: Float32Array[] = [];
    let offset = 0;
    while (offset + VAD_FRAME_SAMPLES <= merged.length) {
      const frame = merged.slice(offset, offset + VAD_FRAME_SAMPLES);
      this.enhancer.applyHighPassInPlace(frame);
      frames.push(frame);
      offset += VAD_FRAME_SAMPLES;
    }
    this.pendingStaging = merged.slice(offset);
    return frames;
  }

  stepFrame(frame: Float32Array, currentTimeMs: number, externalSysPeakRms: number): VadEmittedChunk | null {
    this.processedMs += VAD_FRAME_MS;
    const baseMs = currentTimeMs > this.processedMs ? currentTimeMs : this.processedMs;
    const { rms, zcr } = analyzeFrame(frame);
    const voiceBandOk = zcr <= 0.45 || rms >= 0.04;

    // 系统内录为纯数字回环音频、几乎无环境底噪，采用更灵敏的起音与保持门限以防漏掉轻声会议发言
    const onsetThreshold =
      this.channel === 'sys'
        ? Math.max(0.0055, this.noiseFloor * 2.4)
        : Math.max(0.01, this.noiseFloor * 2.8);
    const holdThreshold =
      this.channel === 'sys'
        ? Math.max(0.0035, this.noiseFloor * 1.6)
        : Math.max(0.006, this.noiseFloor * 1.8);

    // 跨通道串音抑制：仅对启用了系统内录的麦克风轨生效
    let echoSuppressedOnset = false;
    let echoSuppressedHold = false;
    if (this.channel === 'mic' && externalSysPeakRms > 0.015) {
      if (rms < externalSysPeakRms * 0.45) {
        echoSuppressedOnset = true;
      }
      if (rms < Math.max(holdThreshold, externalSysPeakRms * 0.35)) {
        echoSuppressedHold = true;
      }
    }

    if (!this.speaking) {
      const isSpeechOnset = voiceBandOk && !echoSuppressedOnset && rms >= onsetThreshold;
      this.enhancer.enhanceFrameInPlace(frame, rms, isSpeechOnset);
      this.preRoll.push(frame);
      if (this.preRoll.length > PRE_ROLL_FRAMES) {
        this.preRoll.shift();
      }

      if (isSpeechOnset) {
        this.onsetCount += 1;
        if (this.onsetCount >= ONSET_FRAMES) {
          this.speaking = true;
          this.silenceCount = 0;
          this.hasSpeechInActive = true;
          this.activeFrames = [...this.preRoll];
          this.preRoll = [];
          const preRollMs = this.activeFrames.length * VAD_FRAME_MS;
          this.utteranceStartMs = Math.max(0, baseMs - preRollMs);
        }
      } else {
        this.onsetCount = 0;
        if (!echoSuppressedOnset) {
          this.noiseFloor = Math.max(0.002, Math.min(0.03, this.noiseFloor * 0.96 + rms * 0.04));
        }
      }
      return null;
    }

    const isVoiceHeld = voiceBandOk && !echoSuppressedHold && rms >= holdThreshold;
    this.enhancer.enhanceFrameInPlace(frame, rms, isVoiceHeld);
    this.activeFrames.push(frame);
    if (isVoiceHeld) {
      this.silenceCount = 0;
    } else {
      this.silenceCount += 1;
    }

    const totalFrames = this.activeFrames.length;
    const hitEndSilence = this.silenceCount >= END_SILENCE_FRAMES;
    const hitSoftSplit = totalFrames >= SOFT_MAX_FRAMES && this.silenceCount >= SOFT_PAUSE_FRAMES;
    const hitHardCap = totalFrames >= HARD_MAX_FRAMES;

    if (hitEndSilence || hitSoftSplit) {
      const minFrames = this.channel === 'sys' ? MIN_SYS_UTTERANCE_FRAMES : MIN_UTTERANCE_FRAMES;
      return this.finalizeUtterance(baseMs, minFrames);
    }
    if (hitHardCap) {
      return this.splitAtEnergyTrough();
    }
    return null;
  }

  private splitAtEnergyTrough(): VadEmittedChunk | null {
    const totalFrames = this.activeFrames.length;
    const searchStart = Math.max(MIN_UTTERANCE_FRAMES, totalFrames - 40);
    const searchEnd = totalFrames - 4;
    if (searchStart >= searchEnd) {
      return this.finalizeUtterance(
        this.utteranceStartMs + totalFrames * VAD_FRAME_MS,
        MIN_UTTERANCE_FRAMES,
      );
    }
    let splitIdx = searchEnd - 1;
    let lowestRms = Number.POSITIVE_INFINITY;
    for (let i = searchStart; i < searchEnd; i++) {
      const { rms } = analyzeFrame(this.activeFrames[i]);
      if (rms < lowestRms) {
        lowestRms = rms;
        splitIdx = i;
      }
    }
    const headFrames = this.activeFrames.slice(0, splitIdx);
    const tailFrames = this.activeFrames.slice(splitIdx);
    const startMs = this.utteranceStartMs;
    const splitEndMs = startMs + splitIdx * VAD_FRAME_MS;

    this.activeFrames = tailFrames;
    this.utteranceStartMs = splitEndMs;
    this.silenceCount = 0;
    return this.buildEmittedChunk(headFrames, startMs, splitEndMs, MIN_UTTERANCE_FRAMES, false);
  }

  flush(currentTimeMs: number): VadEmittedChunk | null {
    const tailFrames: Float32Array[] = [];
    if (this.pendingStaging.length > 0 && (this.speaking || this.onsetCount > 0)) {
      tailFrames.push(this.pendingStaging);
    }
    this.pendingStaging = new Float32Array(0);

    if (!this.speaking && this.onsetCount === 0) {
      this.preRoll = [];
      return null;
    }
    if (!this.speaking && this.onsetCount > 0) {
      this.activeFrames = [...this.preRoll, ...tailFrames];
      this.preRoll = [];
      this.onsetCount = 0;
      const preRollMs = this.activeFrames.length * VAD_FRAME_MS;
      this.utteranceStartMs = Math.max(0, currentTimeMs - preRollMs);
      return this.finalizeUtterance(currentTimeMs, MIN_FLUSH_FRAMES, true);
    }

    this.activeFrames.push(...tailFrames);
    return this.finalizeUtterance(currentTimeMs, MIN_FLUSH_FRAMES, true);
  }

  private finalizeUtterance(
    endMs: number,
    minFrames: number,
    checkRms = false,
  ): VadEmittedChunk | null {
    const frames = this.activeFrames;
    const startMs = this.utteranceStartMs;
    this.speaking = false;
    this.onsetCount = 0;
    this.silenceCount = 0;
    this.activeFrames = [];
    this.preRoll = [];
    this.hasSpeechInActive = false;
    return this.buildEmittedChunk(frames, startMs, endMs, minFrames, checkRms);
  }

  private buildEmittedChunk(
    frames: Float32Array[],
    startMs: number,
    endMs: number,
    minFrames: number,
    checkRms: boolean,
  ): VadEmittedChunk | null {

    const totalSamples = frames.reduce((acc, f) => acc + f.length, 0);
    if (frames.length < minFrames || totalSamples < minFrames * VAD_FRAME_SAMPLES) {
      return null;
    }

    const merged = new Float32Array(totalSamples);
    let offset = 0;
    let sqSum = 0;
    for (const f of frames) {
      merged.set(f, offset);
      offset += f.length;
      if (checkRms) {
        for (let i = 0; i < f.length; i++) {
          sqSum += f[i] * f[i];
        }
      }
    }
    if (checkRms && Math.sqrt(sqSum / totalSamples) <= 0.004) {
      return null;
    }

    const safeEnd = Math.max(endMs, startMs + Math.round((totalSamples / VAD_SAMPLE_RATE) * 1000));
    return {
      channel: this.channel,
      samples: merged,
      startMs,
      endMs: safeEnd,
    };
  }
}

export class DualChannelVadSegmenter {
  private echoGateEnabled: boolean;
  private readonly mic = new ChannelVadState('mic');
  private readonly sys = new ChannelVadState('sys');
  private readonly sysRecentRms: number[] = [];

  constructor(options?: { captureSystem?: boolean; echoGateEnabled?: boolean }) {
    const capSys = options?.captureSystem ?? true;
    this.echoGateEnabled = options?.echoGateEnabled ?? capSys;
  }

  setEchoGateEnabled(enabled: boolean): void {
    this.echoGateEnabled = enabled;
    if (!enabled) {
      this.sysRecentRms.length = 0;
    }
  }

  flushChannel(channel: 'mic' | 'sys', currentTimeMs: number): VadEmittedChunk | null {
    if (channel === 'sys') {
      this.sysRecentRms.length = 0;
      return this.sys.flush(currentTimeMs);
    }
    return this.mic.flush(currentTimeMs);
  }

  push(mic16k: Float32Array, sys16k: Float32Array, currentTimeMs: number): VadEmittedChunk[] {
    const emitted: VadEmittedChunk[] = [];
    const sysFrames = this.sys.pushRaw(sys16k);
    const micFrames = this.mic.pushRaw(mic16k);

    const steps = Math.max(sysFrames.length, micFrames.length);
    for (let i = 0; i < steps; i++) {
      const frameTimeMs = Math.max(0, currentTimeMs - (steps - 1 - i) * VAD_FRAME_MS);
      if (i < sysFrames.length) {
        const sf = sysFrames[i];
        const { rms } = analyzeFrame(sf);
        this.sysRecentRms.push(rms);
        if (this.sysRecentRms.length > 5) {
          this.sysRecentRms.shift();
        }
        const sysOut = this.sys.stepFrame(sf, frameTimeMs, 0);
        if (sysOut) emitted.push(sysOut);
      } else if (i < micFrames.length && this.sysRecentRms.length > 0) {
        this.sysRecentRms.push(0);
        if (this.sysRecentRms.length > 5) {
          this.sysRecentRms.shift();
        }
      }

      if (i < micFrames.length) {
        const mf = micFrames[i];
        const sysPeak = this.echoGateEnabled
          ? this.sysRecentRms.reduce((max, v) => (v > max ? v : max), 0)
          : 0;
        const micOut = this.mic.stepFrame(mf, frameTimeMs, sysPeak);
        if (micOut) emitted.push(micOut);
      }
    }
    return emitted;
  }

  flush(currentTimeMs: number): VadEmittedChunk[] {
    const emitted: VadEmittedChunk[] = [];
    const s = this.sys.flush(currentTimeMs);
    if (s) emitted.push(s);
    const m = this.mic.flush(currentTimeMs);
    if (m) emitted.push(m);
    this.sysRecentRms.length = 0;
    return emitted;
  }
}
