import type { SpeakerRole } from '../../types/domain';

/**
 * 将左右声道（左=我方麦克风，右=对方系统内录）编码为无损 16-bit PCM WAV 字节流。
 * 音频导出格式严格锁定为 WAV。
 */
export function encodeStereoWav(
  leftChannel: Float32Array,
  rightChannel: Float32Array,
  sampleRate = 48000,
): Uint8Array {
  const frameCount = Math.max(leftChannel.length, rightChannel.length);
  const numChannels = 2;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = frameCount * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    const l = clampSample(i < leftChannel.length ? leftChannel[i] : 0);
    const r = clampSample(i < rightChannel.length ? rightChannel[i] : 0);
    view.setInt16(offset, floatToInt16(l), true);
    view.setInt16(offset + 2, floatToInt16(r), true);
    offset += 4;
  }

  return new Uint8Array(buffer);
}

/**
 * 将单声道音频重采样并编码为 16kHz 16-bit Mono WAV（适配绝大多数 STT 与多模态 AI 切片）。
 */
export function encodeMono16kWav(samples: Float32Array, sourceSampleRate: number): Uint8Array {
  const resampled = resampleLinear(samples, sourceSampleRate, 16000);
  const dataSize = resampled.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < resampled.length; i++) {
    view.setInt16(offset, floatToInt16(clampSample(resampled[i])), true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

export function mergeChannelsToMono(left: Float32Array, right: Float32Array): Float32Array {
  const len = Math.max(left.length, right.length);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const l = i < left.length ? left[i] : 0;
    const r = i < right.length ? right[i] : 0;
    out[i] = clampSample(l + r);
  }
  return out;
}

export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIdx = i * ratio;
    const low = Math.floor(srcIdx);
    const high = Math.min(input.length - 1, low + 1);
    const frac = srcIdx - low;
    out[i] = input[low] * (1 - frac) + input[high] * frac;
  }
  return out;
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * 根据双轨能量比判定发言人角色（我方麦克风 vs 对方系统声音）。
 */
export function inferSpeakerRole(micSamples: Float32Array, sysSamples: Float32Array): SpeakerRole {
  const micRms = computeRms(micSamples);
  const sysRms = computeRms(sysSamples);
  if (micRms < 0.001 && sysRms < 0.001) return 'unknown';
  if (sysRms > micRms * 1.25 && sysRms >= 0.0015) return 'remote';
  if (micRms >= sysRms * 0.85 && micRms >= 0.0015) return 'me';
  return sysRms > micRms ? 'remote' : 'me';
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function writeAscii(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function clampSample(v: number): number {
  return Math.max(-1, Math.min(1, v));
}

function floatToInt16(v: number): number {
  return v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
}
