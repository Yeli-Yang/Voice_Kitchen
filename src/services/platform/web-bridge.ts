import {
  computeRms,
  downsampleWavTo16kMono,
  encodeStereoWav,
  inferSpeakerRole,
  mergeChannelsToMono,
  resampleLinear,
  uint8ArrayToBase64,
} from '../audio/wav-encoder';
import {
  createPlaceholderWav,
  deleteWavFromBrowserDb,
  loadWavFromBrowserDb,
  saveWavToBrowserDb,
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

function createWebCaptureController() {
  let audioCtx: AudioContext | null = null;
  let micStream: MediaStream | null = null;
  let sysStream: MediaStream | null = null;
  let processor: ScriptProcessorNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let workletBlobUrl: string | null = null;
  let leftChunks: Float32Array[] = [];
  let rightChunks: Float32Array[] = [];
  let startTime = 0;
  let paused = false;
  let pausedAccumMs = 0;
  let pauseStartedAt = 0;
  let chunkTimer: ReturnType<typeof setInterval> | null = null;
  let pendingMic: Float32Array[] = [];
  let pendingSys: Float32Array[] = [];
  let lastChunkEndMs = 0;

  const getActiveDurationMs = () => {
    if (!startTime) return 0;
    const extraPause = paused && pauseStartedAt > 0 ? Date.now() - pauseStartedAt : 0;
    return Math.max(0, Date.now() - startTime - pausedAccumMs - extraPause);
  };

  return {
    async start(options: {
      sessionId: string;
      captureMic: boolean;
      captureSystem: boolean;
      onChunk: (chunk: PlatformAudioChunkEvent) => void;
      onLevels: (micLevel: number, sysLevel: number, durationMs: number) => void;
    }) {
      leftChunks = [];
      rightChunks = [];
      pendingMic = [];
      pendingSys = [];
      paused = false;
      pausedAccumMs = 0;
      pauseStartedAt = 0;
      startTime = Date.now();
      lastChunkEndMs = 0;

      audioCtx = new AudioContext({ sampleRate: 48000 });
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
            // 仅保留系统音轨，立即释放视频轨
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
          leftChunks.push(left);
          rightChunks.push(right);
          pendingMic.push(left);
          pendingSys.push(right);

          const micRms = computeRms(left);
          const sysRms = computeRms(right);
          options.onLevels(Math.min(1, micRms * 5), Math.min(1, sysRms * 5), getActiveDurationMs());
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

        // 每 3.5 秒输出一个带说话人判定潜力的双轨切片
        chunkTimer = setInterval(() => {
          if (paused || pendingMic.length === 0) return;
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
          options.onChunk({
            sessionId: options.sessionId,
            micSamples: micMerged,
            sysSamples: sysMerged,
            sampleRate: audioCtx?.sampleRate ?? 48000,
            startMs: lastChunkEndMs,
            endMs: nowMs,
          });
          lastChunkEndMs = nowMs;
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
      if (chunkTimer) clearInterval(chunkTimer);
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
      const sampleRate = audioCtx?.sampleRate ?? 48000;
      await audioCtx?.close();

      const left = concatFloat32(leftChunks);
      const right = concatFloat32(rightChunks);
      const wavBytes =
        left.length > 0
          ? encodeStereoWav(
              resampleLinear(left, sampleRate, 48000),
              resampleLinear(right, sampleRate, 48000),
              48000,
            )
          : createPlaceholderWav();
      return { wavBytes, durationMs };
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

export function createWebBridge(): PlatformBridge {
  const recorder = createWebCaptureController();
  return {
    isDesktop: false,
    platformName: 'web',
    startCapture: recorder.start,
    pauseCapture: recorder.pause,
    resumeCapture: recorder.resume,
    stopCapture: recorder.stop,
    async saveSessionData(sessionId, _metadataJson, wavBytes) {
      if (wavBytes) {
        await saveWavToBrowserDb(sessionId, wavBytes);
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
      return triggerBrowserDownload(filename.endsWith('.wav') ? filename : `${filename}.wav`, wavBytes, 'audio/wav');
    },
    async exportSessionWav(sessionId, filename) {
      const wav = await loadWavFromBrowserDb(sessionId);
      if (!wav) return false;
      return triggerBrowserDownload(filename.endsWith('.wav') ? filename : `${filename}.wav`, wav, 'audio/wav');
    },
    async getPlaybackAudioUrl(sessionId) {
      const wav = await loadWavFromBrowserDb(sessionId);
      if (!wav) return null;
      return URL.createObjectURL(new Blob([new Uint8Array(wav).buffer], { type: 'audio/wav' }));
    },
    async readSessionWav16k(sessionId) {
      const wav = await loadWavFromBrowserDb(sessionId);
      if (!wav) return null;
      return downsampleWavTo16kMono(wav);
    },
    async deleteSessionData(sessionId) {
      await deleteWavFromBrowserDb(sessionId);
    },
    async saveTemplatesToDisk() {},
    async saveLocalSttCommand() {},
    async exportBinaryFile(filename, bytes) {
      return triggerBrowserDownload(
        filename,
        bytes,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
    },
    async exportTextFile(filename, content) {
      return triggerBrowserDownload(filename, content, 'text/markdown;charset=utf-8');
    },
    async setAutoStart() {},
    async setMinimizeToTray() {},
    async updateGlobalShortcut() {},
    async setOverlayVisible() {},
    async runLocalStt() {
      throw new Error('Web 网页端无法直接执行本机 CLI / 内置 Whisper 引擎，请切换到云端 STT 或使用桌面端安装包。');
    },
    async proxyHttp(params): Promise<PlatformHttpResponse> {
      // 1. 优先尝试 Cloudflare Workers 同源无状态代理 (/api/proxy)，解决 Azure/国内云 CORS 限制
      try {
        const proxyResp = await fetch('/api/proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        const contentType = proxyResp.headers.get('content-type') ?? '';
        if (proxyResp.status !== 404 && proxyResp.status !== 405 && contentType.includes('application/json')) {
          return (await proxyResp.json()) as PlatformHttpResponse;
        }
      } catch {
        // 无同源代理时回退浏览器直连
      }

      // 2. 回退浏览器直接请求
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
          `浏览器跨域 (CORS) 或网络请求被拦截，无法直连 ${new URL(params.url).hostname}。请使用带 /api/proxy 的 Cloudflare Workers 部署或桌面端客户端。(${err instanceof Error ? err.message : String(err)})`,
        );
      }
    },
    async getDataDirectory() {
      return 'Browser IndexedDB (Web 沙箱本地存储)';
    },
  };
}

export { mergeChannelsToMono, uint8ArrayToBase64 };
