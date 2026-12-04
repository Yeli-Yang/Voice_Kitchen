import type { RecordingSession } from '../../types/domain';
import {
  buildStereoWavHeader,
  computeRms,
  downsampleWavTo16kMono,
  inferSpeakerRole,
  mergeChannelsToMono,
  uint8ArrayToBase64,
} from '../audio/wav-encoder';
import { sanitizeFilename } from '../export/text-export';
import {
  createPlaceholderWav,
  deleteSessionMetaFromBrowserDb,
  deleteWavFromBrowserDb,
  loadAllSessionsFromBrowserDb,
  loadAndClearWavChunksFromBrowserDb,
  loadWavBlobFromBrowserDb,
  loadWavFromBrowserDb,
  putWavChunkToBrowserDb,
  saveSessionMetaToBrowserDb,
  saveWavBlobToBrowserDb,
  triggerBrowserDownload,
  type PlatformAudioChunkEvent,
  type PlatformBridge,
  type PlatformHttpResponse,
} from './platform-bridge';

const WORKLET_CODE = `
class VoiceKitchenCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0) {
      const ch0 = input[0] ? new Float32Array(input[0]) : new Float32Array(128);
      const ch1 = input[1] ? new Float32Array(input[1]) : new Float32Array(ch0.length);
      this.port.postMessage({ ch0, ch1 }, [ch0.buffer, ch1.buffer]);
    }
    return true;
  }
}
registerProcessor('voice-kitchen-capture-processor', VoiceKitchenCaptureProcessor);
`;

const CHUNK_FLUSH_THRESHOLD_BYTES = 1_536_000; // ~8s of 48kHz stereo Int16

function interleaveToStereoInt16(left: Float32Array, right: Float32Array): Uint8Array {
  const frames = Math.max(left.length, right.length);
  const out = new ArrayBuffer(frames * 4);
  const view = new DataView(out);
  for (let i = 0; i < frames; i++) {
    const l = Math.max(-1, Math.min(1, i < left.length ? left[i] : 0));
    const r = Math.max(-1, Math.min(1, i < right.length ? right[i] : 0));
    view.setInt16(i * 4, l < 0 ? Math.round(l * 0x8000) : Math.round(l * 0x7fff), true);
    view.setInt16(i * 4 + 2, r < 0 ? Math.round(r * 0x8000) : Math.round(r * 0x7fff), true);
  }
  return new Uint8Array(out);
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
  } catch {
    return false;
  }
}

function createWebCaptureController() {
  let audioCtx: AudioContext | null = null;
  let micStream: MediaStream | null = null;
  let sysStream: MediaStream | null = null;
  let processor: ScriptProcessorNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let workletBlobUrl: string | null = null;

  let activeSessionId = '';
  let pcmStagingParts: Uint8Array[] = [];
  let pcmStagingBytes = 0;
  let totalPcmBytes = 0;
  let idbSeq = 0;
  let flushChain: Promise<void> = Promise.resolve();
  let memoryFallbackChunks: Uint8Array[] = [];

  let startTime = 0;
  let paused = false;
  let pausedAccumMs = 0;
  let pauseStartedAt = 0;
  let chunkTimer: ReturnType<typeof setInterval> | null = null;
  let pendingMic: Float32Array[] = [];
  let pendingSys: Float32Array[] = [];
  let lastChunkEndMs = 0;
  let lastLevelEmitAt = 0;
  let capturedSampleRate = 48000;
  let savedOnChunk: ((chunk: PlatformAudioChunkEvent) => void) | null = null;

  const getActiveDurationMs = () => {
    if (!startTime) return 0;
    const extraPause = paused && pauseStartedAt > 0 ? Date.now() - pauseStartedAt : 0;
    return Math.max(0, Date.now() - startTime - pausedAccumMs - extraPause);
  };

  const flushStagedPcmToDb = (force: boolean) => {
    if (pcmStagingBytes === 0 || (!force && pcmStagingBytes < CHUNK_FLUSH_THRESHOLD_BYTES)) {
      return;
    }
    const merged = concatUint8(pcmStagingParts);
    pcmStagingParts = [];
    pcmStagingBytes = 0;
    const seq = idbSeq++;
    const sid = activeSessionId;
    if (typeof indexedDB !== 'undefined') {
      flushChain = flushChain.then(() => putWavChunkToBrowserDb(sid, seq, merged));
    } else {
      memoryFallbackChunks.push(merged);
    }
  };

  const emitPendingSttChunk = () => {
    if (!savedOnChunk || (pendingMic.length === 0 && pendingSys.length === 0)) return;
    const micMerged = concatFloat32(pendingMic);
    const sysMerged = concatFloat32(pendingSys);
    pendingMic = [];
    pendingSys = [];
    const nowMs = getActiveDurationMs();
    const role = inferSpeakerRole(micMerged, sysMerged);
    if (role === 'unknown') {
      lastChunkEndMs = nowMs;
      return;
    }
    savedOnChunk({
      sessionId: activeSessionId,
      micSamples: micMerged,
      sysSamples: sysMerged,
      sampleRate: capturedSampleRate,
      startMs: lastChunkEndMs,
      endMs: nowMs,
    });
    lastChunkEndMs = nowMs;
  };

  return {
    async start(options: {
      sessionId: string;
      captureMic: boolean;
      captureSystem: boolean;
      onChunk: (chunk: PlatformAudioChunkEvent) => void;
      onLevels: (micLevel: number, sysLevel: number, durationMs: number) => void;
    }) {
      activeSessionId = options.sessionId;
      savedOnChunk = options.onChunk;
      pcmStagingParts = [];
      pcmStagingBytes = 0;
      totalPcmBytes = 0;
      idbSeq = 0;
      flushChain = Promise.resolve();
      memoryFallbackChunks = [];
      pendingMic = [];
      pendingSys = [];
      paused = false;
      pausedAccumMs = 0;
      pauseStartedAt = 0;
      startTime = Date.now();
      lastChunkEndMs = 0;
      lastLevelEmitAt = 0;

      audioCtx = new AudioContext({ sampleRate: 48000 });
      capturedSampleRate = audioCtx.sampleRate || 48000;
      try {
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume();
        }
        const merger = audioCtx.createChannelMerger(2);

        if (options.captureMic) {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
          const micSrc = audioCtx.createMediaStreamSource(micStream);
          micSrc.connect(merger, 0, 0);
        }

        if (options.captureSystem) {
          try {
            sysStream = await navigator.mediaDevices.getDisplayMedia({
              audio: true,
              video: true,
            });
            sysStream.getVideoTracks().forEach((t) => t.stop());
            if (sysStream.getAudioTracks().length > 0) {
              const sysSrc = audioCtx.createMediaStreamSource(sysStream);
              sysSrc.connect(merger, 0, 1);
            }
          } catch {
            // 用户取消或浏览器不支持系统音共享时，自动降级为仅麦克风录音
          }
        }

        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        const pushSamples = (left: Float32Array, right: Float32Array) => {
          if (paused) return;
          const pcmBytes = interleaveToStereoInt16(left, right);
          pcmStagingParts.push(pcmBytes);
          pcmStagingBytes += pcmBytes.byteLength;
          totalPcmBytes += pcmBytes.byteLength;
          flushStagedPcmToDb(false);

          pendingMic.push(left);
          pendingSys.push(right);

          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (now - lastLevelEmitAt >= 50) {
            lastLevelEmitAt = now;
            const micRms = computeRms(left);
            const sysRms = computeRms(right);
            options.onLevels(Math.min(1, micRms * 5), Math.min(1, sysRms * 5), getActiveDurationMs());
          }
        };

        let workletMounted = false;
        if (typeof AudioWorkletNode !== 'undefined' && typeof audioCtx.audioWorklet?.addModule === 'function') {
          try {
            workletBlobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
            await audioCtx.audioWorklet.addModule(workletBlobUrl);
            workletNode = new AudioWorkletNode(audioCtx, 'voice-kitchen-capture-processor', {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              channelCount: 2,
              channelCountMode: 'explicit',
            });
            workletNode.port.onmessage = (ev: MessageEvent<{ ch0: Float32Array; ch1: Float32Array }>) => {
              if (ev.data?.ch0 && ev.data?.ch1) {
                pushSamples(ev.data.ch0, ev.data.ch1);
              }
            };
            merger.connect(workletNode);
            workletNode.connect(silentGain);
            workletMounted = true;
          } catch {
            workletMounted = false;
          }
        }

        if (!workletMounted) {
          processor = audioCtx.createScriptProcessor(4096, 2, 2);
          processor.onaudioprocess = (ev) => {
            const left = new Float32Array(ev.inputBuffer.getChannelData(0));
            const right = new Float32Array(ev.inputBuffer.getChannelData(1));
            pushSamples(left, right);
          };
          merger.connect(processor);
          processor.connect(silentGain);
        }

        silentGain.connect(audioCtx.destination);

        // 每 3.5 秒输出一个双轨切片
        chunkTimer = setInterval(() => {
          if (!paused) {
            emitPendingSttChunk();
          }
        }, 3500);
      } catch (err) {
        if (chunkTimer) {
          clearInterval(chunkTimer);
          chunkTimer = null;
        }
        if (workletNode) {
          workletNode.port.onmessage = null;
          workletNode.disconnect();
          workletNode = null;
        }
        if (workletBlobUrl) {
          URL.revokeObjectURL(workletBlobUrl);
          workletBlobUrl = null;
        }
        processor?.disconnect();
        processor = null;
        micStream?.getTracks().forEach((t) => t.stop());
        sysStream?.getTracks().forEach((t) => t.stop());
        micStream = null;
        sysStream = null;
        startTime = 0;
        await audioCtx?.close().catch(() => {});
        audioCtx = null;
        throw err;
      }
    },
    async pause() {
      if (!paused) {
        paused = true;
        pauseStartedAt = Date.now();
      }
    },
    async resume() {
      if (paused) {
        if (pauseStartedAt > 0) {
          pausedAccumMs += Date.now() - pauseStartedAt;
        }
        pauseStartedAt = 0;
        paused = false;
      }
    },
    async stop() {
      // 结束前先冲刷最后一段未满 3.5 秒的待转写语音，避免结尾丢字幕
      emitPendingSttChunk();

      if (chunkTimer) clearInterval(chunkTimer);
      chunkTimer = null;
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
        workletNode = null;
      }
      if (workletBlobUrl) {
        URL.revokeObjectURL(workletBlobUrl);
        workletBlobUrl = null;
      }
      processor?.disconnect();
      processor = null;
      micStream?.getTracks().forEach((t) => t.stop());
      sysStream?.getTracks().forEach((t) => t.stop());
      const durationMs = getActiveDurationMs();
      startTime = 0;
      await audioCtx?.close().catch(() => {});
      audioCtx = null;

      flushStagedPcmToDb(true);
      await flushChain;

      let wavBlob: Blob;
      if (totalPcmBytes > 0) {
        const header = buildStereoWavHeader(totalPcmBytes, capturedSampleRate);
        const storedChunks =
          typeof indexedDB !== 'undefined'
            ? await loadAndClearWavChunksFromBrowserDb(activeSessionId)
            : memoryFallbackChunks;
        const blobParts: BlobPart[] = [
          header.buffer as ArrayBuffer,
          ...storedChunks.map((chunk): BlobPart =>
            chunk instanceof Blob ? chunk : (chunk.buffer as ArrayBuffer),
          ),
        ];
        wavBlob = new Blob(blobParts, { type: 'audio/wav' });
      } else {
        const empty = createPlaceholderWav();
        wavBlob = new Blob([empty.buffer as ArrayBuffer], { type: 'audio/wav' });
      }
      await saveWavBlobToBrowserDb(activeSessionId, wavBlob);
      memoryFallbackChunks = [];

      return { wavSizeBytes: wavBlob.size, durationMs };
    },
  };
}

function concatFloat32(arrays: Float32Array[]): Float32Array {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function concatUint8(arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

export function createWebBridge(): PlatformBridge {
  const recorder = createWebCaptureController();
  return {
    isDesktop: false,
    platformName: 'web',
    startCapture: recorder.start,
    pauseCapture: recorder.pause,
    resumeCapture: recorder.resume,
    stopCapture: recorder.stop,
    async loadSessions() {
      return await loadAllSessionsFromBrowserDb();
    },
    async saveSessionData(sessionId, metadataJson, wavBytes) {
      try {
        const parsed = JSON.parse(metadataJson) as RecordingSession;
        await saveSessionMetaToBrowserDb(parsed);
      } catch {
        // ignore invalid metadata
      }
      if (wavBytes) {
        await saveWavBlobToBrowserDb(sessionId, wavBytes);
      }
      return undefined;
    },
    async readSessionLiveQueue() {
      return [];
    },
    async readSessionSummary() {
      return null;
    },
    async exportWavFile(filename, wavBytes) {
      const safeName = sanitizeFilename(filename.replace(/\.wav$/i, '')) + '.wav';
      return triggerBrowserDownload(safeName, wavBytes, 'audio/wav');
    },
    async exportSessionWav(sessionId, filename) {
      const blob = await loadWavBlobFromBrowserDb(sessionId);
      if (!blob) return false;
      const safeName = sanitizeFilename(filename.replace(/\.wav$/i, '')) + '.wav';
      return triggerBrowserDownload(safeName, blob, 'audio/wav');
    },
    async getPlaybackAudioUrl(sessionId) {
      const blob = await loadWavBlobFromBrowserDb(sessionId);
      if (!blob) return null;
      return URL.createObjectURL(blob);
    },
    async readSessionWav16k(sessionId) {
      const wav = await loadWavFromBrowserDb(sessionId);
      if (!wav) return null;
      return downsampleWavTo16kMono(wav);
    },
    async deleteSessionData(sessionId) {
      await deleteWavFromBrowserDb(sessionId);
      await deleteSessionMetaFromBrowserDb(sessionId);
    },
    async saveTemplatesToDisk() {},
    async saveLocalSttCommand() {
      return false;
    },
    async exportBinaryFile(filename, bytes) {
      return triggerBrowserDownload(
        sanitizeFilename(filename),
        bytes,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
    },
    async exportTextFile(filename, content) {
      return triggerBrowserDownload(sanitizeFilename(filename), content, 'text/markdown;charset=utf-8');
    },
    async setAutoStart() {},
    async setMinimizeToTray() {},
    async updateGlobalShortcut() {},
    async setOverlayVisible() {},
    async runLocalStt() {
      throw new Error('Web 网页端无法直接执行本机 CLI / 内置 Whisper 引擎，请切换到云端 STT 或使用桌面端安装包。');
    },
    async proxyHttp(params): Promise<PlatformHttpResponse> {
      // 1. 回环地址（如本地 Ollama / faster-whisper HTTP）直接由浏览器请求，不经过远程 Workers 代理
      if (!isLoopbackUrl(params.url)) {
        try {
          const proxyResp = await fetch('/api/proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
          });
          const contentType = proxyResp.headers.get('content-type') ?? '';
          if (
            proxyResp.status !== 403 &&
            proxyResp.status !== 404 &&
            proxyResp.status !== 405 &&
            contentType.includes('application/json')
          ) {
            return (await proxyResp.json()) as PlatformHttpResponse;
          }
        } catch {
          // 无同源代理或被代理策略拒收时回退浏览器直连尝试
        }
      }

      // 2. 浏览器直连
      const init: RequestInit = {
        method: params.method,
        headers: { ...params.headers },
      };
      if (params.multipart) {
        const fd = new FormData();
        const bin = Uint8Array.from(atob(params.multipart.fileBase64), (c) => c.charCodeAt(0));
        fd.append(
          params.multipart.fieldName,
          new Blob([bin.buffer], { type: params.multipart.mimeType }),
          params.multipart.filename,
        );
        for (const [k, v] of Object.entries(params.multipart.extraFields)) {
          fd.append(k, v);
        }
        init.body = fd;
      } else if (params.bodyBase64) {
        const bin = Uint8Array.from(atob(params.bodyBase64), (c) => c.charCodeAt(0));
        init.body = bin.buffer;
      } else if (params.bodyText !== undefined) {
        init.body = params.bodyText;
      }

      try {
        const response = await fetch(params.url, init);
        const bodyText = await response.text();
        return { ok: response.ok, status: response.status, bodyText };
      } catch (err) {
        throw new Error(
          `浏览器跨域 (CORS) 或网络请求被拦截，无法直连 ${new URL(params.url).hostname}。若使用自建网关，请在 Cloudflare Workers EXTRA_ALLOWED_HOSTS 中放行，或使用桌面端。(${err instanceof Error ? err.message : String(err)})`,
        );
      }
    },
    async getDataDirectory() {
      return 'Browser IndexedDB (Web 沙箱分块存储)';
    },
  };
}

export { mergeChannelsToMono, uint8ArrayToBase64 };
