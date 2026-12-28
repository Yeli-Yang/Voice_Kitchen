import { evaluateStoreCapabilities, useAppStore } from '../../store/app-store';
import { useRuntimeStore } from '../../store/runtime-store';
import type { RecordingSession } from '../../types/domain';
import {
  encodeMono16kWav,
  encodeStereoWav,
  floatToInt16,
  parseWavDataHeader,
  readWavSample,
  resampleLinear,
} from '../audio/wav-encoder';
import { persistSessionById } from '../export/session-export';
import { logInfo, logWarn } from '../logger';
import { getPlatformBridge } from '../platform';
import { putWavChunkToBrowserDb } from '../platform/platform-bridge';
import { getEffectiveSttChain } from '../provider-registry';
import { retranscribeSession } from './retranscribe';

const MAX_WEB_DECODE_DURATION_MS = 90 * 60 * 1000; // Web 端 AudioContext 全量解码诚实上限（90 分钟）
const MAX_WEB_STREAM_WAV_DURATION_MS = 4 * 60 * 60 * 1000; // Web 端 Blob.slice 流式导入 WAV 上限（4 小时）

const SUPPORTED_IMPORT_EXT_RE = /\.(wav|mp3)$/i;

export function isSupportedImportAudioFilename(fileName: string): boolean {
  return SUPPORTED_IMPORT_EXT_RE.test(fileName.trim());
}

export function extractSessionTitleFromFilename(fileName: string, createdAt = Date.now()): string {
  const base = fileName.replace(/^.*[\\/]/, '').replace(SUPPORTED_IMPORT_EXT_RE, '').trim();
  if (base) return base;
  const d = new Date(createdAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `导入录音 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
}

/**
 * 抽样判定左右声道是否为真正独立的双轨音频（如 Voice Kitchen 导出的左=我方、右=对方 WAV）：
 * 普通立体声或单声道复制轨相关性 >= 0.30，混音为单声道避免重转时双倍重复识别。
 */
export function detectIndependentStereoChannels(
  left: Float32Array,
  right: Float32Array,
  sampleRate = 16000,
): boolean {
  const totalFrames = Math.min(left.length, right.length);
  if (totalFrames < Math.max(1000, Math.floor(sampleRate / 4))) {
    return false;
  }
  const windows = 12;
  const windowFrames = Math.min(totalFrames, Math.max(1000, Math.floor(sampleRate / 2)));
  let eL = 0;
  let eR = 0;
  let dot = 0;
  let count = 0;

  for (let w = 0; w < windows; w++) {
    const start =
      windows <= 1 || totalFrames <= windowFrames
        ? 0
        : Math.floor(((totalFrames - windowFrames) * w) / (windows - 1));
    const end = Math.min(totalFrames, start + windowFrames);
    for (let i = start; i < end; i++) {
      const l = left[i];
      const r = right[i];
      eL += l * l;
      eR += r * r;
      dot += l * r;
      count += 1;
    }
    if (totalFrames <= windowFrames) break;
  }

  if (count === 0) return false;
  const rmsL = Math.sqrt(eL / count);
  const rmsR = Math.sqrt(eR / count);
  if (rmsL < 0.003 || rmsR < 0.003) return false;
  const corr = Math.abs(dot) / Math.max(1e-12, Math.sqrt(eL * eR));
  return corr < 0.3;
}

export async function decodeBrowserAudioFileTo16kWav(file: File): Promise<{
  wavBytes: Uint8Array;
  durationMs: number;
  channels: 1 | 2;
  fileName: string;
}> {
  if (!isSupportedImportAudioFilename(file.name)) {
    throw new Error('仅支持导入 WAV 或 MP3 音频文件');
  }
  if (file.size === 0) {
    throw new Error('所选音频文件为空');
  }
  if (typeof AudioContext === 'undefined') {
    throw new Error('当前浏览器不支持音频解码（AudioContext 不可用）');
  }

  const rawBuf = await file.arrayBuffer();
  let audioCtx: AudioContext;
  try {
    audioCtx = new AudioContext({ sampleRate: 16000 });
  } catch {
    audioCtx = new AudioContext();
  }
  let decoded: AudioBuffer;
  try {
    decoded = await audioCtx.decodeAudioData(rawBuf);
  } catch (err) {
    throw new Error(
      `无法解码音频文件，请确认是有效的 WAV / MP3（${err instanceof Error ? err.message : String(err)}）`,
    );
  } finally {
    await audioCtx.close().catch(() => {});
  }

  const durationMs = Math.round(decoded.duration * 1000);
  if (durationMs <= 0 || decoded.length === 0) {
    throw new Error('音频文件内容为空，无法导入');
  }
  if (durationMs > MAX_WEB_DECODE_DURATION_MS) {
    throw new Error(
      '导入失败：浏览器端 MP3/非标音频解码上限为 90 分钟以防标签页内存溢出，超长音频请使用桌面端导入或转为标准 WAV 后导入',
    );
  }

  const isWav = /\.wav$/i.test(file.name);
  const preserveDual =
    isWav &&
    decoded.numberOfChannels >= 2 &&
    detectIndependentStereoChannels(
      decoded.getChannelData(0),
      decoded.getChannelData(1),
      decoded.sampleRate,
    );

  if (preserveDual) {
    const left16k = resampleLinear(decoded.getChannelData(0), decoded.sampleRate, 16000);
    const right16k = resampleLinear(decoded.getChannelData(1), decoded.sampleRate, 16000);
    const wavBytes = encodeStereoWav(left16k, right16k, 16000);
    return {
      wavBytes,
      durationMs,
      channels: 2,
      fileName: file.name,
    };
  }

  const chCount = Math.max(1, decoded.numberOfChannels);
  const mono = new Float32Array(decoded.length);
  for (let ch = 0; ch < chCount; ch++) {
    const data = decoded.getChannelData(ch);
    const scale = 1 / chCount;
    for (let i = 0; i < data.length; i++) {
      mono[i] += data[i] * scale;
    }
  }
  const wavBytes = encodeMono16kWav(mono, decoded.sampleRate);
  return {
    wavBytes,
    durationMs,
    channels: 1,
    fileName: file.name,
  };
}

/**
 * Web 端标准 PCM `.wav` 文件流式切片导入：
 * 使用 Blob.slice 分片读取、抽样判定双轨独立性、重采样至 16kHz 立体声 Int16 PCM 并直接写入 IndexedDB STORE_WAV_CHUNKS，
 * 全程避免一次性 arrayBuffer() 或 AudioContext.decodeAudioData 造成长录音 OOM。
 */
async function streamImportWebWavToBrowserDb(
  sessionId: string,
  file: File,
): Promise<{
  wavSizeBytes: number;
  durationMs: number;
  channels: 1 | 2;
  fileName: string;
} | null> {
  if (!/\.wav$/i.test(file.name) || typeof indexedDB === 'undefined') {
    return null;
  }
  const headBuf = await file.slice(0, Math.min(file.size, 4096)).arrayBuffer();
  const hdr = parseWavDataHeader(new Uint8Array(headBuf));
  if (!hdr || hdr.sampleRate <= 0) return null;

  const bytesPerSample = Math.max(1, Math.floor(hdr.bitsPerSample / 8));
  const blockAlign = hdr.channels * bytesPerSample;
  if (blockAlign <= 0) return null;

  const endByte = Math.min(file.size, hdr.dataOffset + hdr.dataSize);
  const dataBytes = Math.max(0, endByte - hdr.dataOffset);
  const totalSrcFrames = Math.floor(dataBytes / blockAlign);
  if (totalSrcFrames <= 0) {
    throw new Error('音频文件内容为空，无法导入');
  }
  const durationMs = Math.round((totalSrcFrames / hdr.sampleRate) * 1000);
  if (durationMs > MAX_WEB_STREAM_WAV_DURATION_MS) {
    throw new Error('导入失败：浏览器端流式导入 WAV 上限为 4 小时，超长音频请使用桌面端导入');
  }

  let preserveDual = false;
  if (hdr.channels >= 2) {
    const sampleWinFrames = Math.min(totalSrcFrames, Math.max(1000, Math.floor(hdr.sampleRate / 2)));
    const winCount = 12;
    const sampledL = new Float32Array(sampleWinFrames * winCount);
    const sampledR = new Float32Array(sampleWinFrames * winCount);
    let writePos = 0;
    for (let w = 0; w < winCount; w++) {
      const startFrame =
        totalSrcFrames <= sampleWinFrames
          ? 0
          : Math.floor(((totalSrcFrames - sampleWinFrames) * w) / (winCount - 1));
      const sliceStart = hdr.dataOffset + startFrame * blockAlign;
      const sliceEnd = Math.min(endByte, sliceStart + sampleWinFrames * blockAlign);
      const buf = await file.slice(sliceStart, sliceEnd).arrayBuffer();
      const view = new DataView(buf);
      const count = Math.floor(buf.byteLength / blockAlign);
      for (let i = 0; i < count && writePos < sampledL.length; i++) {
        const base = i * blockAlign;
        sampledL[writePos] = readWavSample(view, base, hdr.audioFormat, hdr.bitsPerSample);
        sampledR[writePos] = readWavSample(
          view,
          base + bytesPerSample,
          hdr.audioFormat,
          hdr.bitsPerSample,
        );
        writePos += 1;
      }
      if (totalSrcFrames <= sampleWinFrames) break;
    }
    if (writePos > 0) {
      preserveDual = detectIndependentStereoChannels(
        sampledL.subarray(0, writePos),
        sampledR.subarray(0, writePos),
        hdr.sampleRate,
      );
    }
  }

  const rawSliceLimit = 2 * 1024 * 1024;
  const alignedStep = Math.max(blockAlign, rawSliceLimit - (rawSliceLimit % blockAlign));
  let seq = 0;
  let totalPcmBytes = 0;

  for (let offset = hdr.dataOffset; offset < endByte; offset += alignedStep) {
    const sliceEnd = Math.min(endByte, offset + alignedStep);
    const buf = await file.slice(offset, sliceEnd).arrayBuffer();
    const view = new DataView(buf);
    const frames = Math.floor(buf.byteLength / blockAlign);
    if (frames <= 0) continue;

    let left16k: Float32Array;
    let right16k: Float32Array;
    if (preserveDual) {
      const rawL = new Float32Array(frames);
      const rawR = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        const base = i * blockAlign;
        rawL[i] = readWavSample(view, base, hdr.audioFormat, hdr.bitsPerSample);
        rawR[i] = readWavSample(view, base + bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
      }
      left16k = hdr.sampleRate === 16000 ? rawL : resampleLinear(rawL, hdr.sampleRate, 16000);
      right16k = hdr.sampleRate === 16000 ? rawR : resampleLinear(rawR, hdr.sampleRate, 16000);
    } else {
      const monoRaw = new Float32Array(frames);
      const chCount = Math.max(1, hdr.channels);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        const base = i * blockAlign;
        for (let ch = 0; ch < chCount; ch++) {
          sum += readWavSample(view, base + ch * bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
        }
        monoRaw[i] = sum / chCount;
      }
      left16k = hdr.sampleRate === 16000 ? monoRaw : resampleLinear(monoRaw, hdr.sampleRate, 16000);
      right16k = left16k;
    }

    const outFrames = Math.max(left16k.length, right16k.length);
    const outBuf = new ArrayBuffer(outFrames * 4);
    const outView = new DataView(outBuf);
    for (let i = 0; i < outFrames; i++) {
      const l = Math.max(-1, Math.min(1, i < left16k.length ? left16k[i] : 0));
      const r = Math.max(-1, Math.min(1, i < right16k.length ? right16k[i] : 0));
      outView.setInt16(i * 4, floatToInt16(l), true);
      outView.setInt16(i * 4 + 2, floatToInt16(r), true);
    }
    const pcmChunk = new Uint8Array(outBuf);
    await putWavChunkToBrowserDb(sessionId, seq++, pcmChunk);
    totalPcmBytes += pcmChunk.byteLength;
  }

  return {
    wavSizeBytes: 44 + totalPcmBytes,
    durationMs,
    channels: preserveDual ? 2 : 1,
    fileName: file.name,
  };
}

export interface ImportAudioOutcome {
  sessionId: string;
  title: string;
  transcribedCount: number | null;
}

/**
 * 导入本地 WAV / MP3 音频创建新会话；若已配置并启用 STT，导入完成后自动启动转写。
 */
export async function importAudioFileAndTranscribe(options?: {
  file?: File;
  desktopFilePath?: string;
}): Promise<ImportAudioOutcome | null> {
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus !== 'idle') {
    throw new Error('请先停止当前录音，再导入音频文件');
  }
  if (runtime.importingAudio) {
    throw new Error('已有音频正在导入，请稍候');
  }
  if (runtime.retranscribingSessionId) {
    throw new Error('已有会话正在转写，请等待完成后再导入');
  }
  if (runtime.summarizingSessionId) {
    throw new Error('当前正在生成总结，请等待完成后再导入');
  }

  const bridge = getPlatformBridge();
  const createdAt = Date.now();
  const sessionId = `imp-${createdAt}`;

  runtime.setImportingAudio(true);
  let sessionSaved = false;
  let importedTitle = '';

  try {
    let wavPath: string | undefined;
    let wavSizeBytes: number;
    let durationMs: number;
    let channels: number;
    let fileName: string;
    let webWavBytes: Uint8Array | undefined;

    if (bridge.isDesktop && !options?.file) {
      if (!bridge.importAudioFile) {
        throw new Error('当前桌面端版本不支持导入音频文件');
      }
      if (options?.desktopFilePath && !isSupportedImportAudioFilename(options.desktopFilePath)) {
        throw new Error('仅支持导入 WAV 或 MP3 音频文件');
      }
      runtime.setPipelineStatus('正在导入并解码音频文件…', null);
      const picked = await bridge.importAudioFile(sessionId, options?.desktopFilePath);
      if (!picked) {
        runtime.setPipelineStatus(null);
        return null;
      }
      wavPath = picked.wavPath;
      wavSizeBytes = picked.wavSizeBytes;
      durationMs = picked.durationMs;
      channels = picked.channels;
      fileName = picked.fileName;
    } else {
      const file = options?.file;
      if (!file) {
        return null;
      }
      runtime.setPipelineStatus(`正在解码「${file.name}」…`, null);
      const streamedWav = await streamImportWebWavToBrowserDb(sessionId, file).catch((err) => {
        if (err instanceof Error && err.message.startsWith('导入失败')) throw err;
        return null;
      });
      if (streamedWav) {
        wavSizeBytes = streamedWav.wavSizeBytes;
        durationMs = streamedWav.durationMs;
        channels = streamedWav.channels;
        fileName = streamedWav.fileName;
      } else {
        const decoded = await decodeBrowserAudioFileTo16kWav(file);
        webWavBytes = decoded.wavBytes;
        wavSizeBytes = decoded.wavBytes.byteLength;
        durationMs = decoded.durationMs;
        channels = decoded.channels;
        fileName = decoded.fileName;
      }
    }

    const store = useAppStore.getState();
    importedTitle = extractSessionTitleFromFilename(fileName, createdAt);
    const isDualTrack = channels >= 2;

    const newSession: RecordingSession = {
      id: sessionId,
      title: importedTitle,
      createdAt,
      durationMs,
      sourceLanguage: store.settings.sourceLanguage,
      targetLanguage: store.settings.targetLanguage,
      sampleRate: 16000,
      channels: isDualTrack ? 2 : 1,
      hasSystemAudio: isDualTrack,
      hasMicAudio: true,
      wavPath,
      wavSizeBytes,
      segments: [],
      speakerNames: isDualTrack
        ? { me: '我方 (麦克风)', remote: '对方 (系统音)' }
        : { me: '录音音轨', remote: '对方 (系统音)' },
    };

    if (webWavBytes) {
      await bridge.saveSessionData(sessionId, JSON.stringify(newSession), webWavBytes);
    } else {
      await bridge.saveSessionData(sessionId, JSON.stringify(newSession));
    }
    sessionSaved = true;

    store.upsertSession(newSession);
    store.setActiveSessionId(sessionId);
    store.setActiveTab('studio');
    await persistSessionById(sessionId, bridge).catch(() => {});

    logInfo('recording', 'Imported audio file into new session', {
      event: 'recording.import_audio',
      sessionId,
      data: { fileName, channels, durationMs, wavSizeBytes },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logWarn('recording', `Audio import failed: ${msg}`, {
      event: 'recording.import_failed',
      sessionId,
      data: { error: msg },
    });
    if (!sessionSaved) {
      await bridge.deleteSessionData(sessionId).catch(() => {});
    }
    runtime.setPipelineStatus(null, `导入音频失败：${msg}`);
    throw err;
  } finally {
    useRuntimeStore.getState().setImportingAudio(false);
  }

  // 导入成功后若已配置 STT，立即自动开始转写
  const latestStore = useAppStore.getState();
  const caps = evaluateStoreCapabilities(latestStore, bridge.isDesktop);
  const sttChain = getEffectiveSttChain(latestStore, bridge.isDesktop);
  if (caps.sttReady && sttChain.length > 0) {
    const count = await retranscribeSession(sessionId);
    return { sessionId, title: importedTitle, transcribedCount: count };
  }

  useRuntimeStore
    .getState()
    .setPipelineStatus(
      `已导入「${importedTitle}」（尚未配置 STT，请前往「服务配置 → 语音识别」配置后点击「重新转写」）`,
      null,
    );
  return { sessionId, title: importedTitle, transcribedCount: null };
}
