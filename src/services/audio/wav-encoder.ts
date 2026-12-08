import type { SpeakerRole } from '../../types/domain';

/**
 * 生成标准 44 字节立体声 16-bit PCM WAV 头（便于流式分块组合为 Blob 而无需在内存重建整段数组）。
 */
export function buildStereoWavHeader(dataByteLength: number, sampleRate = 16000): Uint8Array {
  const numChannels = 2;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);
  return new Uint8Array(buffer);
}

/**
 * 将左右声道（左=我方麦克风，右=对方系统内录）编码为无损 16-bit PCM WAV 字节流。
 * 音频导出格式严格锁定为 WAV。
 */
export function encodeStereoWav(
  leftChannel: Float32Array,
  rightChannel: Float32Array,
  sampleRate = 16000,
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

export function floatToInt16(v: number): number {
  return v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
}

interface ParsedWavChannels {
  sampleRate: number;
  bitsPerSample: number;
  channels: number;
  tracks: Float32Array[];
}

function parseWavChannels(wavBytes: Uint8Array): ParsedWavChannels | null {
  if (wavBytes.byteLength < 44) return null;
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (riff !== 'RIFF') return null;

  let offset = 12;
  let audioFormat = 1;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= view.byteLength) {
    const id = String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ' && offset + 24 <= view.byteLength) {
      audioFormat = view.getUint16(offset + 8, true);
      channels = Math.max(1, view.getUint16(offset + 10, true));
      sampleRate = view.getUint32(offset + 12, true);
      bitsPerSample = view.getUint16(offset + 22, true);
    } else if (id === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(size, view.byteLength - dataOffset);
      break;
    }
    offset += 8 + size + (size % 2);
  }

  if (dataOffset < 0 || dataSize <= 0 || (audioFormat !== 1 && audioFormat !== 3)) {
    return null;
  }

  const bytesPerSample = Math.max(1, bitsPerSample / 8);
  const frameCount = Math.floor(dataSize / (channels * bytesPerSample));
  const tracks = Array.from({ length: channels }, () => new Float32Array(frameCount));

  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < channels; ch++) {
      const pos = dataOffset + (i * channels + ch) * bytesPerSample;
      let sample = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        sample = view.getFloat32(pos, true);
      } else if (bitsPerSample === 16) {
        sample = view.getInt16(pos, true) / 32768;
      } else if (bitsPerSample === 32) {
        sample = view.getInt32(pos, true) / 2147483648;
      } else if (bitsPerSample === 8) {
        sample = (view.getUint8(pos) - 128) / 128;
      }
      tracks[ch][i] = sample;
    }
  }

  return { sampleRate, bitsPerSample, channels, tracks };
}

export interface WavDataHeader {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataOffset: number;
  dataSize: number;
}

export function parseWavDataHeader(headerBytes: Uint8Array): WavDataHeader | null {
  if (headerBytes.byteLength < 44) return null;
  const view = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (riff !== 'RIFF') return null;

  let offset = 12;
  let audioFormat = 1;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;

  while (offset + 8 <= view.byteLength) {
    const id = String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ' && offset + 24 <= view.byteLength) {
      audioFormat = view.getUint16(offset + 8, true);
      channels = Math.max(1, view.getUint16(offset + 10, true));
      sampleRate = view.getUint32(offset + 12, true);
      bitsPerSample = view.getUint16(offset + 22, true);
    } else if (id === 'data') {
      if (audioFormat !== 1 && audioFormat !== 3) return null;
      return {
        audioFormat,
        channels,
        sampleRate,
        bitsPerSample,
        dataOffset: offset + 8,
        dataSize: size,
      };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

export function readWavSample(view: DataView, pos: number, audioFormat: number, bitsPerSample: number): number {
  if (audioFormat === 3 && bitsPerSample === 32) {
    return view.getFloat32(pos, true);
  }
  if (bitsPerSample === 16) {
    return view.getInt16(pos, true) / 32768;
  }
  if (bitsPerSample === 32) {
    return view.getInt32(pos, true) / 2147483648;
  }
  if (bitsPerSample === 8) {
    return (view.getUint8(pos) - 128) / 128;
  }
  return 0;
}

function concatFloatChunks(chunks: Float32Array[]): Float32Array {
  if (chunks.length === 0) return new Float32Array(0);
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/**
 * 分片流式读取 Web WAV Blob 并按声道降至 16kHz Float32（避免一次性 arrayBuffer() 对 1.38GB 长录音 OOM）。
 */
export async function decodeWavBlobTo16kStereo(wavBlob: Blob): Promise<{
  micSamples: Float32Array;
  sysSamples: Float32Array;
  hasStereo: boolean;
} | null> {
  const headBuf = await wavBlob.slice(0, Math.min(wavBlob.size, 4096)).arrayBuffer();
  const hdr = parseWavDataHeader(new Uint8Array(headBuf));
  if (!hdr) {
    const full = new Uint8Array(await wavBlob.arrayBuffer());
    return decodeWavTo16kStereo(full);
  }

  const bytesPerSample = Math.max(1, Math.floor(hdr.bitsPerSample / 8));
  const blockAlign = hdr.channels * bytesPerSample;
  if (blockAlign <= 0) return null;

  const endByte = Math.min(wavBlob.size, hdr.dataOffset + hdr.dataSize);
  const rawSliceLimit = 4 * 1024 * 1024;
  const alignedStep = Math.max(blockAlign, rawSliceLimit - (rawSliceLimit % blockAlign));

  const micChunks: Float32Array[] = [];
  const sysChunks: Float32Array[] = [];

  for (let offset = hdr.dataOffset; offset < endByte; offset += alignedStep) {
    const sliceEnd = Math.min(endByte, offset + alignedStep);
    const buf = await wavBlob.slice(offset, sliceEnd).arrayBuffer();
    const view = new DataView(buf);
    const frames = Math.floor(buf.byteLength / blockAlign);
    if (frames <= 0) continue;

    const micRaw = new Float32Array(frames);
    const sysRaw = hdr.channels >= 2 ? new Float32Array(frames) : new Float32Array(0);
    for (let i = 0; i < frames; i++) {
      const base = i * blockAlign;
      micRaw[i] = readWavSample(view, base, hdr.audioFormat, hdr.bitsPerSample);
      if (hdr.channels >= 2) {
        sysRaw[i] = readWavSample(view, base + bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
      }
    }
    micChunks.push(resampleLinear(micRaw, hdr.sampleRate, 16000));
    if (hdr.channels >= 2) {
      sysChunks.push(resampleLinear(sysRaw, hdr.sampleRate, 16000));
    }
  }

  return {
    micSamples: concatFloatChunks(micChunks),
    sysSamples: concatFloatChunks(sysChunks),
    hasStereo: hdr.channels >= 2,
  };
}

/**
 * 分片流式读取 Web WAV Blob 并混音降采样为 16kHz 16-bit 单声道 WAV 字节流。
 */
export async function downsampleWavBlobTo16kMono(wavBlob: Blob): Promise<Uint8Array> {
  const headBuf = await wavBlob.slice(0, Math.min(wavBlob.size, 4096)).arrayBuffer();
  const hdr = parseWavDataHeader(new Uint8Array(headBuf));
  if (!hdr) {
    return downsampleWavTo16kMono(new Uint8Array(await wavBlob.arrayBuffer()));
  }
  if (hdr.channels === 1 && hdr.sampleRate === 16000 && hdr.bitsPerSample === 16) {
    return new Uint8Array(await wavBlob.arrayBuffer());
  }

  const bytesPerSample = Math.max(1, Math.floor(hdr.bitsPerSample / 8));
  const blockAlign = hdr.channels * bytesPerSample;
  const endByte = Math.min(wavBlob.size, hdr.dataOffset + hdr.dataSize);
  const rawSliceLimit = 4 * 1024 * 1024;
  const alignedStep = Math.max(blockAlign, rawSliceLimit - (rawSliceLimit % blockAlign));
  const monoChunks: Float32Array[] = [];

  for (let offset = hdr.dataOffset; offset < endByte; offset += alignedStep) {
    const sliceEnd = Math.min(endByte, offset + alignedStep);
    const buf = await wavBlob.slice(offset, sliceEnd).arrayBuffer();
    const view = new DataView(buf);
    const frames = Math.floor(buf.byteLength / blockAlign);
    if (frames <= 0) continue;

    const monoRaw = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      const base = i * blockAlign;
      for (let ch = 0; ch < hdr.channels; ch++) {
        sum += readWavSample(view, base + ch * bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
      }
      monoRaw[i] = sum / hdr.channels;
    }
    monoChunks.push(resampleLinear(monoRaw, hdr.sampleRate, 16000));
  }

  return encodeMono16kWav(concatFloatChunks(monoChunks), 16000);
}

/**
 * 将任意 WAV 解码为独立的 16kHz 左/右声道采样（不混音），供双轨重新转写保留说话人区分。
 */
export function decodeWavTo16kStereo(wavBytes: Uint8Array): {
  micSamples: Float32Array;
  sysSamples: Float32Array;
  hasStereo: boolean;
} | null {
  const parsed = parseWavChannels(wavBytes);
  if (!parsed || parsed.tracks.length === 0) return null;
  const micSamples = resampleLinear(parsed.tracks[0], parsed.sampleRate, 16000);
  const sysSamples =
    parsed.channels >= 2
      ? resampleLinear(parsed.tracks[1], parsed.sampleRate, 16000)
      : new Float32Array(0);
  return {
    micSamples,
    sysSamples,
    hasStereo: parsed.channels >= 2,
  };
}

/**
 * 将任意 WAV（支持多声道与任意采样率）混音降采样为 16kHz 16-bit 单声道 WAV，降低多模态总结上传体积。
 */
export function downsampleWavTo16kMono(wavBytes: Uint8Array): Uint8Array {
  const parsed = parseWavChannels(wavBytes);
  if (!parsed) return wavBytes;
  if (parsed.channels === 1 && parsed.sampleRate === 16000 && parsed.bitsPerSample === 16) {
    return wavBytes;
  }

  const frameCount = parsed.tracks[0]?.length ?? 0;
  const mono = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < parsed.channels; ch++) {
      sum += parsed.tracks[ch][i];
    }
    mono[i] = sum / parsed.channels;
  }

  return encodeMono16kWav(mono, parsed.sampleRate);
}
