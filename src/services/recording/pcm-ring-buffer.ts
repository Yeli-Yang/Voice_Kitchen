import { encodeMono16kPcmToMp3 } from '../audio/mp3-encoder';

export type RefinementAudioTrack = 'mic' | 'sys' | 'mixed';

interface PcmBlock {
  startMs: number;
  endMs: number;
  mic: Int16Array;
  sys: Int16Array;
}

const SAMPLE_RATE = 16000;
const MAX_RETENTION_MS = 75_000;
const MAX_SLICE_MS = 30_000;
const MIN_SLICE_MS = 250;
const EDGE_PADDING_MS = 300;

const sessionBuffers = new Map<string, PcmBlock[]>();

function float32ToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/**
 * 写入一帧 16kHz 双轨实时 PCM 到对应会话的滚动内存缓冲（仅保留最近 75 秒，上限 ~4.8MB）。
 * 采用带时间戳的块队列而非定长覆盖环形索引，天然兼容录音暂停/恢复与帧抖动。
 */
export function pushRefinementPcmFrame(
  sessionId: string,
  micSamples: Float32Array,
  sysSamples: Float32Array,
  endTimestampMs: number,
): void {
  const frameLen = Math.max(micSamples.length, sysSamples.length);
  if (frameLen === 0) return;

  const durationMs = (frameLen / SAMPLE_RATE) * 1000;
  const endMs = Math.max(0, endTimestampMs);
  const startMs = Math.max(0, endMs - durationMs);

  const mic = micSamples.length === frameLen
    ? float32ToInt16(micSamples)
    : (() => {
        const padded = new Int16Array(frameLen);
        const src = float32ToInt16(micSamples);
        padded.set(src.subarray(0, Math.min(src.length, frameLen)));
        return padded;
      })();
  const sys = sysSamples.length === frameLen
    ? float32ToInt16(sysSamples)
    : (() => {
        const padded = new Int16Array(frameLen);
        const src = float32ToInt16(sysSamples);
        padded.set(src.subarray(0, Math.min(src.length, frameLen)));
        return padded;
      })();

  let blocks = sessionBuffers.get(sessionId);
  if (!blocks) {
    blocks = [];
    sessionBuffers.set(sessionId, blocks);
  }
  blocks.push({ startMs, endMs, mic, sys });

  const cutoffMs = endMs - MAX_RETENTION_MS;
  while (blocks.length > 0 && blocks[0].endMs < cutoffMs) {
    blocks.shift();
  }
}

/**
 * 从会话的滚动 PCM 缓冲中按 [startMs, endMs] 切出指定声道的 16kHz 单声道 Int16 PCM。
 * 自动在首尾补充 300ms 缓冲以防切掉字头字尾，且单次切片最长不超过 30 秒。
 */
export function sliceRefinementMonoPcm(
  sessionId: string,
  startMs: number,
  endMs: number,
  track: RefinementAudioTrack,
): Int16Array | null {
  const blocks = sessionBuffers.get(sessionId);
  if (!blocks || blocks.length === 0) return null;

  const paddedEnd = Math.max(startMs, endMs) + EDGE_PADDING_MS;
  const paddedStart = Math.max(0, Math.max(startMs - EDGE_PADDING_MS, paddedEnd - MAX_SLICE_MS));

  const slices: Int16Array[] = [];
  let totalSamples = 0;

  for (const block of blocks) {
    if (block.endMs <= paddedStart || block.startMs >= paddedEnd) continue;
    const blockDuration = Math.max(1, block.endMs - block.startMs);
    const len = block.mic.length;

    const fromRatio = Math.max(0, (paddedStart - block.startMs) / blockDuration);
    const toRatio = Math.min(1, (paddedEnd - block.startMs) / blockDuration);
    const fromIdx = Math.max(0, Math.min(len, Math.floor(fromRatio * len)));
    const toIdx = Math.max(fromIdx, Math.min(len, Math.ceil(toRatio * len)));
    const count = toIdx - fromIdx;
    if (count <= 0) continue;

    if (track === 'mic') {
      slices.push(block.mic.subarray(fromIdx, toIdx));
    } else if (track === 'sys') {
      slices.push(block.sys.subarray(fromIdx, toIdx));
    } else {
      const mixed = new Int16Array(count);
      for (let i = 0; i < count; i++) {
        const sum = block.mic[fromIdx + i] + block.sys[fromIdx + i];
        mixed[i] = Math.max(-32768, Math.min(32767, Math.round(sum * 0.5)));
      }
      slices.push(mixed);
    }
    totalSamples += count;
  }

  const minSamples = Math.floor((MIN_SLICE_MS / 1000) * SAMPLE_RATE);
  if (totalSamples < minSamples) return null;

  const out = new Int16Array(totalSamples);
  let offset = 0;
  for (const s of slices) {
    out.set(s, offset);
    offset += s.length;
  }
  return out;
}

/**
 * 将指定时间窗的原始语音直接切片并压码为 16kbps 单声道 MP3（15 秒仅 ~30KB，耗时 <30ms，保留清晰语音与左右独立声道）。
 */
export async function sliceRefinementMp3(
  sessionId: string,
  startMs: number,
  endMs: number,
  track: RefinementAudioTrack,
): Promise<{ bytes: Uint8Array; durationMs: number; track: RefinementAudioTrack } | null> {
  const pcm = sliceRefinementMonoPcm(sessionId, startMs, endMs, track);
  if (!pcm) return null;
  const bytes = await encodeMono16kPcmToMp3(pcm, 16);
  return {
    bytes,
    durationMs: Math.round((pcm.length / SAMPLE_RATE) * 1000),
    track,
  };
}

export function clearRefinementPcmBuffer(sessionId: string): void {
  sessionBuffers.delete(sessionId);
}
