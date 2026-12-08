import {
  downsampleWavTo16kMono,
  parseWavDataHeader,
  readWavSample,
  resampleLinear,
  type WavDataHeader,
} from './wav-encoder';

export type VoiceMp3BitrateKbps = 32 | 24 | 16;

/**
 * 单次多模态 HTTP 内联二进制体积安全上限（14.8 MB 原始音频 → Base64 后 ~19.7 MB，
 * 严守 Gemini 20 MB inlineData 与 OpenAI/本地代理 25 MB 上限）。
 */
export const MAX_INLINE_MP3_BYTES = Math.floor(14.8 * 1024 * 1024);

/**
 * 按录音时长自适应选择 MPEG-2 Layer III 标准 16kHz 单声道语音码率：
 * - ≤ 60 分钟：32 kbps（≤ 14.4 MB）
 * - 60–80 分钟：24 kbps（≤ 14.4 MB）
 * - 80–120 分钟（2 小时满录）：16 kbps（120 分钟 = 14.4 MB，单次直传无需分片）
 */
export function chooseVoiceMp3BitrateKbps(durationSec: number): VoiceMp3BitrateKbps {
  if (durationSec <= 60 * 60) return 32;
  if (durationSec <= 80 * 60) return 24;
  return 16;
}

export function estimateAdaptiveMp3Bytes(durationMs: number): number {
  const durationSec = Math.max(0, durationMs / 1000);
  const kbps = chooseVoiceMp3BitrateKbps(durationSec);
  return Math.ceil(((kbps * 1000) / 8) * durationSec) + 2048;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function floatToInt16Array(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/**
 * 48kHz -> 16kHz 3-tap 抗混叠抽取（与 Rust 端一致），其余采样率退回线性重采样。
 */
function downsampleMonoBlockTo16k(mono: Float32Array, srcRate: number): Float32Array {
  if (srcRate === 16000 || mono.length === 0) return mono;
  if (srcRate === 48000 && mono.length >= 3) {
    const outLen = Math.floor(mono.length / 3);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const base = i * 3;
      out[i] = mono[base] * 0.25 + mono[base + 1] * 0.5 + mono[base + 2] * 0.25;
    }
    return out;
  }
  return resampleLinear(mono, srcRate, 16000);
}

/**
 * 将 16kHz 单声道 Int16 PCM 编码为标准单声道 MP3（按需懒加载 @breezystack/lamejs，
 * 每 400 块让出一次事件循环，编码 2 小时录音也不卡主线程）。
 */
export async function encodeMono16kPcmToMp3(
  pcm16k: Int16Array,
  kbps?: VoiceMp3BitrateKbps,
): Promise<Uint8Array> {
  if (pcm16k.length === 0) {
    throw new Error('音频采样为空，无法编码为 MP3');
  }
  const durationSec = pcm16k.length / 16000;
  const targetKbps = kbps ?? chooseVoiceMp3BitrateKbps(durationSec);
  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const encoder = new Mp3Encoder(1, 16000, targetKbps);

  const chunks: Uint8Array[] = [];
  const blockSize = 1152;
  let blocksProcessed = 0;

  for (let i = 0; i < pcm16k.length; i += blockSize) {
    const slice = pcm16k.subarray(i, Math.min(i + blockSize, pcm16k.length));
    const encoded = encoder.encodeBuffer(slice);
    if (encoded.length > 0) {
      chunks.push(new Uint8Array(encoded));
    }
    blocksProcessed += 1;
    if (blocksProcessed % 400 === 0) {
      await yieldToEventLoop();
    }
  }

  const tail = encoder.flush();
  if (tail.length > 0) {
    chunks.push(new Uint8Array(tail));
  }

  const out = concatUint8Arrays(chunks);
  if (out.byteLength === 0) {
    throw new Error('MP3 编码结果为空');
  }
  return out;
}

async function encodeChunkedWavSource(params: {
  totalBytes: number;
  header: WavDataHeader;
  readSlice: (start: number, end: number) => Promise<Uint8Array>;
}): Promise<{
  bytes: Uint8Array;
  bitrateKbps: VoiceMp3BitrateKbps;
  durationSec: number;
}> {
  const { totalBytes, header, readSlice } = params;
  const bytesPerSample = Math.max(1, Math.floor(header.bitsPerSample / 8));
  const blockAlign = header.channels * bytesPerSample;
  const dataEnd = Math.min(totalBytes, header.dataOffset + header.dataSize);
  const actualDataBytes = Math.max(0, dataEnd - header.dataOffset);
  const totalSrcFrames = Math.floor(actualDataBytes / blockAlign);
  if (totalSrcFrames <= 0) {
    throw new Error('WAV 音频数据为空，无法编码为 MP3');
  }

  const durationSec = totalSrcFrames / Math.max(1, header.sampleRate);
  const bitrateKbps = chooseVoiceMp3BitrateKbps(durationSec);
  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const encoder = new Mp3Encoder(1, 16000, bitrateKbps);

  // 每块约 ~1MB，同时对齐 blockAlign 与 48kHz 的 3 帧整数倍，确保流式处理零断层、峰值内存 < 25MB
  const frameGranularity = header.sampleRate === 48000 ? 3 : 1;
  const stepUnit = blockAlign * frameGranularity;
  const targetSliceBytes = 1024 * 1024;
  const alignedStep = Math.max(stepUnit, targetSliceBytes - (targetSliceBytes % stepUnit));

  const mp3Chunks: Uint8Array[] = [];
  const mp3BlockSize = 1152;
  let blocksProcessed = 0;

  for (let offset = header.dataOffset; offset < dataEnd; offset += alignedStep) {
    const sliceEnd = Math.min(dataEnd, offset + alignedStep);
    const sliceBytes = await readSlice(offset, sliceEnd);
    const view = new DataView(sliceBytes.buffer, sliceBytes.byteOffset, sliceBytes.byteLength);
    const frames = Math.floor(sliceBytes.byteLength / blockAlign);
    if (frames <= 0) continue;

    let pcm16k: Int16Array;
    if (header.sampleRate === 16000 && header.audioFormat === 1 && header.bitsPerSample === 16) {
      // 最常见快速路径：16kHz 16-bit 单/双声道直接混成 Int16，零 Float32 中间分配
      pcm16k = new Int16Array(frames);
      if (header.channels === 1) {
        for (let i = 0; i < frames; i++) {
          pcm16k[i] = view.getInt16(i * 2, true);
        }
      } else {
        for (let i = 0; i < frames; i++) {
          let sum = 0;
          const base = i * blockAlign;
          for (let ch = 0; ch < header.channels; ch++) {
            sum += view.getInt16(base + ch * 2, true);
          }
          pcm16k[i] = Math.round(sum / header.channels);
        }
      }
    } else {
      const monoFloat = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        const base = i * blockAlign;
        for (let ch = 0; ch < header.channels; ch++) {
          sum += readWavSample(view, base + ch * bytesPerSample, header.audioFormat, header.bitsPerSample);
        }
        monoFloat[i] = sum / header.channels;
      }
      const mono16k = downsampleMonoBlockTo16k(monoFloat, header.sampleRate);
      pcm16k = floatToInt16Array(mono16k);
    }

    for (let i = 0; i < pcm16k.length; i += mp3BlockSize) {
      const block = pcm16k.subarray(i, Math.min(i + mp3BlockSize, pcm16k.length));
      const encoded = encoder.encodeBuffer(block);
      if (encoded.length > 0) {
        mp3Chunks.push(new Uint8Array(encoded));
      }
      blocksProcessed += 1;
      if (blocksProcessed % 400 === 0) {
        await yieldToEventLoop();
      }
    }
  }

  const tail = encoder.flush();
  if (tail.length > 0) {
    mp3Chunks.push(new Uint8Array(tail));
  }

  const out = concatUint8Arrays(mp3Chunks);
  if (out.byteLength === 0) {
    throw new Error('MP3 编码结果为空');
  }
  return { bytes: out, bitrateKbps, durationSec };
}

/**
 * 分块流式编码任意 WAV Blob（支持 2 小时 16kHz / 48kHz 双声道录音，峰值堆内存 < 25MB，零 OOM）。
 */
export async function encodeWavBlobToAdaptiveMonoMp3(wavBlob: Blob): Promise<{
  bytes: Uint8Array;
  bitrateKbps: VoiceMp3BitrateKbps;
  durationSec: number;
}> {
  const headBuf = await wavBlob.slice(0, Math.min(wavBlob.size, 8192)).arrayBuffer();
  const header = parseWavDataHeader(new Uint8Array(headBuf));
  if (!header) {
    return encodeWavToAdaptiveMonoMp3(new Uint8Array(await wavBlob.arrayBuffer()));
  }
  return encodeChunkedWavSource({
    totalBytes: wavBlob.size,
    header,
    readSlice: async (start, end) => new Uint8Array(await wavBlob.slice(start, end).arrayBuffer()),
  });
}

/**
 * 分块编码内存中的 WAV 字节流为自适应 32/24/16 kbps 单声道 MP3。
 */
export async function encodeWavToAdaptiveMonoMp3(wavBytes: Uint8Array): Promise<{
  bytes: Uint8Array;
  bitrateKbps: VoiceMp3BitrateKbps;
  durationSec: number;
}> {
  const header = parseWavDataHeader(wavBytes);
  if (!header) {
    // 兼容非常规 WAV 头
    const wav16k = downsampleWavTo16kMono(wavBytes);
    const fallbackHeader = parseWavDataHeader(wav16k);
    if (!fallbackHeader) {
      throw new Error('无法解析 WAV 音频采样数据');
    }
    return encodeChunkedWavSource({
      totalBytes: wav16k.byteLength,
      header: fallbackHeader,
      readSlice: async (start, end) => wav16k.subarray(start, end),
    });
  }
  return encodeChunkedWavSource({
    totalBytes: wavBytes.byteLength,
    header,
    readSlice: async (start, end) => wavBytes.subarray(start, end),
  });
}
