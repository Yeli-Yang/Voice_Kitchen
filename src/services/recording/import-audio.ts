import { evaluateStoreCapabilities, useAppStore } from '../../store/app-store';
import { useRuntimeStore } from '../../store/runtime-store';
import type { RecordingSession } from '../../types/domain';
import { encodeMono16kWav, encodeStereoWav, resampleLinear } from '../audio/wav-encoder';
import { persistSessionById } from '../export/session-export';
import { logInfo, logWarn } from '../logger';
import { getPlatformBridge } from '../platform';
import { getEffectiveSttChain } from '../provider-registry';
import { retranscribeSession } from './retranscribe';

const MAX_IMPORT_WAV_DURATION_MS = 17 * 60 * 60 * 1000;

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
  const audioCtx = new AudioContext();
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
  if (durationMs > MAX_IMPORT_WAV_DURATION_MS) {
    throw new Error('导入失败：音频时长超过标准 WAV 4GB 格式上限（约 17 小时），请分段后导入');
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
      const decoded = await decodeBrowserAudioFileTo16kWav(file);
      webWavBytes = decoded.wavBytes;
      wavSizeBytes = decoded.wavBytes.byteLength;
      durationMs = decoded.durationMs;
      channels = decoded.channels;
      fileName = decoded.fileName;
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
      await bridge.saveSessionData(sessionId, JSON.stringify(newSession, null, 2), webWavBytes);
    } else {
      await bridge.saveSessionData(sessionId, JSON.stringify(newSession, null, 2));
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
      `已导入「${importedTitle}」（尚未配置 STT，配置后可点击「重新转写」，或前往「AI总结」直传音频总结）`,
      null,
    );
  return { sessionId, title: importedTitle, transcribedCount: null };
}
