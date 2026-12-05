import type { RecordingSession } from '../../types/domain';
import {
  DualChannelVadSegmenter,
  downsample48kBoxTo16k,
  type VadEmittedChunk,
} from '../audio/vad-segmenter';
import {
  buildStereoWavHeader,
  computeRms,
  decodeWavBlobTo16kStereo,
  downsampleWavBlobTo16kMono,
  mergeChannelsToMono,
  resampleLinear,
  uint8ArrayToBase64,
} from '../audio/wav-encoder';
import { sanitizeFilename } from '../../utils/time';
import {
  clearWavChunksFromBrowserDb,
  createPlaceholderWav,
  deleteSessionMetaFromBrowserDb,
  deleteWavFromBrowserDb,
  listOrphanWavChunkSessionIds,
  loadAllSessionsFromBrowserDb,
  loadSessionWavBlobFromBrowserDb,
  loadWavChunksFromBrowserDb,
  putWavChunkToBrowserDb,
  recoverOrphanWavSessionFromBrowserDb,
  saveSessionMetaToBrowserDb,
  saveWavBlobToBrowserDb,
  triggerBrowserDownload,
  type PlatformAudioChunkEvent,
  type PlatformBridge,
  type PlatformHttpResponse,
  type PlatformPcmFrameEvent,
} from './platform-bridge';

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
  let micSourceNode: MediaStreamAudioSourceNode | null = null;
  let mergerNode: ChannelMergerNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let stopping = false;
  let micReconnecting = false;
  let activeMicDeviceId = '';
  let deviceChangeTimer: ReturnType<typeof setTimeout> | null = null;
  let onDeviceChangeListener: (() => void) | null = null;

  let activeSessionId = '';
  let pcmStagingParts: Uint8Array[] = [];
  let pcmStagingBytes = 0;
  let totalPcmBytes = 0;
  let idbSeq = 0;
  let flushChain: Promise<void> = Promise.resolve();
  let storageWriteFailed = false;
  let storageWarned = false;
  let memoryFallbackChunks: Uint8Array[] = [];

  let startTime = 0;
  let paused = false;
  let pausedAccumMs = 0;
  let pauseStartedAt = 0;
  let vadSegmenter: DualChannelVadSegmenter | null = null;
  let pendingMic: Float32Array[] = [];
  let pendingSys: Float32Array[] = [];
  let pendingMicLen = 0;
  let pendingSysLen = 0;
  let lastLevelEmitAt = 0;
  let capturedSampleRate = 48000;
  let savedOnChunk: ((chunk: PlatformAudioChunkEvent) => void) | null = null;
  let savedOnPcmFrame: ((frame: PlatformPcmFrameEvent) => void) | null = null;
  let savedOnStatus: ((message: string) => void) | null = null;
  let savedOnError: ((message: string) => void) | null = null;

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
    if (typeof indexedDB !== 'undefined' && !storageWriteFailed) {
      flushChain = flushChain.then(() =>
        putWavChunkToBrowserDb(sid, seq, merged).catch((err) => {
          storageWriteFailed = true;
          memoryFallbackChunks.push(merged);
          if (!storageWarned) {
            storageWarned = true;
            const detail = err instanceof Error ? err.message : String(err);
            savedOnError?.(`浏览器本地存储写入失败（可能是磁盘空间不足）：${detail}。请尽快停止并导出音频！`);
          }
        }),
      );
    } else {
      memoryFallbackChunks.push(merged);
    }
  };

  const to16k = (samples: Float32Array): Float32Array => {
    if (samples.length === 0) return samples;
    if (capturedSampleRate === 48000) return downsample48kBoxTo16k(samples);
    if (capturedSampleRate === 16000) return samples;
    return resampleLinear(samples, capturedSampleRate, 16000);
  };

  const forwardVadEvents = (events: VadEmittedChunk[]) => {
    if (!savedOnChunk || events.length === 0) return;
    for (const ev of events) {
      savedOnChunk({
        sessionId: activeSessionId,
        channel: ev.channel,
        micSamples: ev.channel === 'mic' ? ev.samples : new Float32Array(0),
        sysSamples: ev.channel === 'sys' ? ev.samples : new Float32Array(0),
        sampleRate: 16000,
        startMs: ev.startMs,
        endMs: ev.endMs,
      });
    }
  };

  const pumpVadFromPending = (flushAll: boolean) => {
    if (!vadSegmenter) return;
    const frameSrcSamples = Math.max(480, Math.round(capturedSampleRate * 0.03));
    if (!flushAll && pendingMicLen < frameSrcSamples && pendingSysLen < frameSrcSamples) {
      return;
    }
    const micMerged = pendingMic.length > 0 ? concatFloat32(pendingMic) : new Float32Array(0);
    const sysMerged = pendingSys.length > 0 ? concatFloat32(pendingSys) : new Float32Array(0);
    pendingMic = [];
    pendingSys = [];
    pendingMicLen = 0;
    pendingSysLen = 0;

    let mic16: Float32Array;
    let sys16: Float32Array;
    if (capturedSampleRate === 48000 && !flushAll) {
      const micTake = Math.floor(micMerged.length / 3) * 3;
      const sysTake = Math.floor(sysMerged.length / 3) * 3;
      mic16 = to16k(micMerged.subarray(0, micTake));
      sys16 = to16k(sysMerged.subarray(0, sysTake));
      if (micTake < micMerged.length) {
        const rem = micMerged.slice(micTake);
        pendingMic.push(rem);
        pendingMicLen = rem.length;
      }
      if (sysTake < sysMerged.length) {
        const rem = sysMerged.slice(sysTake);
        pendingSys.push(rem);
        pendingSysLen = rem.length;
      }
    } else {
      mic16 = to16k(micMerged);
      sys16 = to16k(sysMerged);
    }

    const nowMs = getActiveDurationMs();
    if (savedOnPcmFrame && (mic16.length > 0 || sys16.length > 0)) {
      savedOnPcmFrame({
        sessionId: activeSessionId,
        micSamples: mic16,
        sysSamples: sys16,
        timestampMs: nowMs,
      });
    }
    forwardVadEvents(vadSegmenter.push(mic16, sys16, nowMs));
    if (flushAll) {
      forwardVadEvents(vadSegmenter.flush(nowMs));
    }
  };

  return {
    async start(options: {
      sessionId: string;
      captureMic: boolean;
      captureSystem: boolean;
      echoGateEnabled?: boolean;
      streamPcmEnabled?: boolean;
      onChunk: (chunk: PlatformAudioChunkEvent) => void;
      onPcmFrame?: (frame: PlatformPcmFrameEvent) => void;
      onLevels: (micLevel: number, sysLevel: number, durationMs: number) => void;
      onStatus?: (message: string) => void;
      onError?: (message: string) => void;
    }) {
      activeSessionId = options.sessionId;
      stopping = false;
      micReconnecting = false;
      activeMicDeviceId = '';
      savedOnChunk = options.onChunk;
      savedOnPcmFrame = options.onPcmFrame ?? null;
      savedOnStatus = options.onStatus ?? null;
      savedOnError = options.onError ?? null;
      pcmStagingParts = [];
      pcmStagingBytes = 0;
      totalPcmBytes = 0;
      idbSeq = 0;
      flushChain = Promise.resolve();
      storageWriteFailed = false;
      storageWarned = false;
      memoryFallbackChunks = [];
      pendingMic = [];
      pendingSys = [];
      pendingMicLen = 0;
      pendingSysLen = 0;
      paused = false;
      pausedAccumMs = 0;
      pauseStartedAt = 0;
      startTime = Date.now();
      lastLevelEmitAt = 0;

      // 申请持久化存储并预检浏览器可用配额
      if (typeof navigator !== 'undefined' && navigator.storage) {
        void navigator.storage.persist?.().catch(() => {});
        try {
          const est = await navigator.storage.estimate?.();
          if (est && typeof est.quota === 'number' && typeof est.usage === 'number') {
            const avail = est.quota - est.usage;
            if (avail < 50 * 1024 * 1024) {
              savedOnError?.(
                `浏览器剩余存储空间仅约 ${(avail / (1024 * 1024)).toFixed(0)}MB，长录音可能写入失败`,
              );
            }
          }
        } catch {
          // ignore storage estimate error
        }
      }

      audioCtx = new AudioContext({ sampleRate: 48000 });
      capturedSampleRate = audioCtx.sampleRate || 48000;
      let hasSystemTrack = false;
      try {
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume();
        }
        const merger = audioCtx.createChannelMerger(2);
        mergerNode = merger;

        const bindMicTrackEvents = (stream: MediaStream) => {
          const track = stream.getAudioTracks()[0];
          if (!track) return;
          activeMicDeviceId = track.getSettings().deviceId ?? '';
          track.onended = () => {
            if (!stopping) {
              void reconnectMicStream('麦克风设备已断开或切换');
            }
          };
        };

        const reconnectMicStream = async (reason: string) => {
          if (stopping || micReconnecting || !audioCtx || !mergerNode || !options.captureMic) return;
          micReconnecting = true;
          savedOnStatus?.(`${reason}，正在自动无缝重连麦克风…`);
          try {
            const nextStream = await navigator.mediaDevices.getUserMedia({
              audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            });
            if (stopping || !audioCtx || !mergerNode) {
              nextStream.getTracks().forEach((t) => t.stop());
              return;
            }
            const nextTrack = nextStream.getAudioTracks()[0];
            const nextLabel = nextTrack?.label || '新默认麦克风';
            micSourceNode?.disconnect();
            micStream?.getTracks().forEach((t) => {
              t.onended = null;
              t.stop();
            });
            micStream = nextStream;
            micSourceNode = audioCtx.createMediaStreamSource(nextStream);
            micSourceNode.connect(mergerNode, 0, 0);
            bindMicTrackEvents(nextStream);
            savedOnStatus?.(`麦克风已自动重连至：${nextLabel}（录音未中断）`);
          } catch (err) {
            savedOnError?.(
              `麦克风自动重连失败（${err instanceof Error ? err.message : String(err)}），请检查系统默认输入设备`,
            );
          } finally {
            micReconnecting = false;
          }
        };

        if (options.captureMic) {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
          micSourceNode = audioCtx.createMediaStreamSource(micStream);
          micSourceNode.connect(merger, 0, 0);
          bindMicTrackEvents(micStream);

          if (navigator.mediaDevices?.addEventListener) {
            onDeviceChangeListener = () => {
              if (stopping) return;
              if (deviceChangeTimer) clearTimeout(deviceChangeTimer);
              deviceChangeTimer = setTimeout(() => {
                void (async () => {
                  if (stopping) return;
                  const curTrack = micStream?.getAudioTracks()[0];
                  if (!curTrack || curTrack.readyState === 'ended') {
                    await reconnectMicStream('检测到耳机/麦克风设备变更');
                    return;
                  }
                  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
                  const inputs = devices.filter((d) => d.kind === 'audioinput');
                  const stillPresent =
                    !activeMicDeviceId ||
                    inputs.length === 0 ||
                    inputs.some((d) => d.deviceId === activeMicDeviceId);
                  if (!stillPresent) {
                    await reconnectMicStream('当前耳机/麦克风已拔出');
                  } else if (inputs.length > 0 && inputs[0].deviceId && activeMicDeviceId && inputs[0].deviceId !== activeMicDeviceId) {
                    await reconnectMicStream('检测到新默认输入设备');
                  }
                })();
              }, 450);
            };
            navigator.mediaDevices.addEventListener('devicechange', onDeviceChangeListener);
          }
        }

        if (options.captureSystem) {
          try {
            const streamlinedDisplayOptions = {
              video: { displaySurface: 'monitor' },
              audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                suppressLocalAudioPlayback: false,
              },
              systemAudio: 'include',
              surfaceSwitching: 'include',
              selfBrowserSurface: 'exclude',
              monitorTypeSurfaces: 'include',
              preferCurrentTab: false,
            } as DisplayMediaStreamOptions & Record<string, unknown>;
            try {
              sysStream = await navigator.mediaDevices.getDisplayMedia(streamlinedDisplayOptions);
            } catch (err) {
              const name = err instanceof Error ? err.name : '';
              if (name === 'TypeError' || name === 'OverconstrainedError') {
                sysStream = await navigator.mediaDevices.getDisplayMedia({
                  audio: true,
                  video: true,
                });
              } else {
                throw err;
              }
            }
            sysStream.getVideoTracks().forEach((t) => t.stop());
            const sysAudioTracks = sysStream.getAudioTracks();
            if (sysAudioTracks.length > 0) {
              const sysSrc = audioCtx.createMediaStreamSource(sysStream);
              sysSrc.connect(merger, 0, 1);
              hasSystemTrack = true;
              sysAudioTracks[0].onended = () => {
                if (!stopping) {
                  hasSystemTrack = false;
                  savedOnStatus?.('浏览器系统音频共享已停止，当前继续录制麦克风；如需恢复系统内录请重新开始或共享。');
                }
              };
            } else {
              savedOnError?.(
                '未检测到系统音频轨道（请在共享窗口底部开启「分享系统音频」），本次将仅录制麦克风。',
              );
            }
          } catch {
            // 用户取消或浏览器不支持系统音共享时，自动降级为仅麦克风录音
          }
        }

        vadSegmenter = new DualChannelVadSegmenter({
          captureSystem: hasSystemTrack,
          echoGateEnabled: options.echoGateEnabled ?? hasSystemTrack,
        });

        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        const pushSamples = (left: Float32Array, right: Float32Array) => {
          if (paused) return;
          const pcmBytes = interleaveToStereoInt16(left, right);
          pcmStagingParts.push(pcmBytes);
          pcmStagingBytes += pcmBytes.byteLength;
          totalPcmBytes += pcmBytes.byteLength;
          flushStagedPcmToDb(false);

          if (options.captureMic && left.length > 0) {
            pendingMic.push(left);
            pendingMicLen += left.length;
          }
          if (hasSystemTrack && right.length > 0) {
            pendingSys.push(right);
            pendingSysLen += right.length;
          }
          pumpVadFromPending(false);

          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (now - lastLevelEmitAt >= 50) {
            lastLevelEmitAt = now;
            const micRms = options.captureMic ? computeRms(left) : 0;
            const sysRms = hasSystemTrack ? computeRms(right) : 0;
            options.onLevels(Math.min(1, micRms * 5), Math.min(1, sysRms * 5), getActiveDurationMs());
          }
        };

        let workletMounted = false;
        if (typeof AudioWorkletNode !== 'undefined' && typeof audioCtx.audioWorklet?.addModule === 'function') {
          try {
            const basePrefix = ((import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/').replace(/\/?$/, '/');
            const workletUrl = new URL(`${basePrefix}worklets/audio-capture-processor.js`, window.location.href).href;
            await audioCtx.audioWorklet.addModule(workletUrl);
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
      } catch (err) {
        stopping = true;
        if (deviceChangeTimer) {
          clearTimeout(deviceChangeTimer);
          deviceChangeTimer = null;
        }
        if (onDeviceChangeListener && typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
          navigator.mediaDevices.removeEventListener('devicechange', onDeviceChangeListener);
          onDeviceChangeListener = null;
        }
        vadSegmenter = null;
        if (workletNode) {
          workletNode.port.onmessage = null;
          workletNode.disconnect();
          workletNode = null;
        }
        processor?.disconnect();
        processor = null;
        micSourceNode?.disconnect();
        micSourceNode = null;
        mergerNode = null;
        micStream?.getTracks().forEach((t) => {
          t.onended = null;
          t.stop();
        });
        sysStream?.getTracks().forEach((t) => {
          t.onended = null;
          t.stop();
        });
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
        pumpVadFromPending(true);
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
      stopping = true;
      if (deviceChangeTimer) {
        clearTimeout(deviceChangeTimer);
        deviceChangeTimer = null;
      }
      if (onDeviceChangeListener && typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
        navigator.mediaDevices.removeEventListener('devicechange', onDeviceChangeListener);
        onDeviceChangeListener = null;
      }

      // 结束前先冲刷正在进行的尾部整句，避免结尾丢字幕
      pumpVadFromPending(true);
      vadSegmenter = null;

      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
        workletNode = null;
      }
      processor?.disconnect();
      processor = null;
      micSourceNode?.disconnect();
      micSourceNode = null;
      mergerNode = null;
      micStream?.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      sysStream?.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      const durationMs = getActiveDurationMs();
      startTime = 0;
      await audioCtx?.close().catch(() => {});
      audioCtx = null;

      flushStagedPcmToDb(true);
      await flushChain;

      try {
        const usedIdb = typeof indexedDB !== 'undefined';
        // 若分块写入全程成功，则直接保留分块表并清理冗余整包，不再把 1.38GB 再拷贝一次引发双倍占用
        if (usedIdb && !storageWriteFailed && totalPcmBytes > 0) {
          return { wavSizeBytes: 44 + totalPcmBytes, durationMs };
        }

        let wavBlob: Blob;
        if (totalPcmBytes > 0) {
          const header = buildStereoWavHeader(totalPcmBytes, capturedSampleRate);
          const storedChunks = usedIdb ? await loadWavChunksFromBrowserDb(activeSessionId).catch(() => []) : [];
          const tailParts = memoryFallbackChunks.map(
            (chunk): BlobPart => (chunk.buffer as ArrayBuffer),
          );
          wavBlob = new Blob([header.buffer as ArrayBuffer, ...storedChunks, ...tailParts], {
            type: 'audio/wav',
          });
        } else {
          const empty = createPlaceholderWav();
          wavBlob = new Blob([empty.buffer as ArrayBuffer], { type: 'audio/wav' });
        }
        await saveWavBlobToBrowserDb(activeSessionId, wavBlob);
        if (usedIdb) {
          await clearWavChunksFromBrowserDb(activeSessionId).catch(() => {});
        }
        return { wavSizeBytes: wavBlob.size, durationMs };
      } finally {
        memoryFallbackChunks = [];
      }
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
  let micPrewarmAttempted = false;
  return {
    isDesktop: false,
    platformName: 'web',
    async prewarmAudioPermission() {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        return 'unsupported';
      }
      try {
        const perm = await navigator.permissions?.query?.({
          name: 'microphone' as PermissionName,
        });
        if (perm?.state === 'granted') return 'granted';
        if (perm?.state === 'denied') return 'denied';
      } catch {
        // Firefox / Safari 可能不支持 navigator.permissions.query({ name: 'microphone' })
      }
      if (micPrewarmAttempted) {
        return 'denied';
      }
      micPrewarmAttempted = true;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
        return 'granted';
      } catch {
        return 'denied';
      }
    },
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
      const blob = await loadSessionWavBlobFromBrowserDb(sessionId);
      if (!blob) return false;
      const safeName = sanitizeFilename(filename.replace(/\.wav$/i, '')) + '.wav';
      return triggerBrowserDownload(safeName, blob, 'audio/wav');
    },
    async getPlaybackAudioUrl(sessionId) {
      const blob = await loadSessionWavBlobFromBrowserDb(sessionId);
      if (!blob) return null;
      return URL.createObjectURL(blob);
    },
    async readSessionWav16k(sessionId) {
      const wavBlob = await loadSessionWavBlobFromBrowserDb(sessionId);
      if (!wavBlob) return null;
      return await downsampleWavBlobTo16kMono(wavBlob);
    },
    async readSessionWav16kStereo(sessionId) {
      const wavBlob = await loadSessionWavBlobFromBrowserDb(sessionId);
      if (!wavBlob) return null;
      return await decodeWavBlobTo16kStereo(wavBlob);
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
        let proxyResponded = false;
        try {
          const proxyResp = await fetch('/api/proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
          });
          const contentType = proxyResp.headers.get('content-type') ?? '';
          if (proxyResp.status !== 404 && proxyResp.status !== 405 && contentType.includes('application/json')) {
            proxyResponded = true;
            return (await proxyResp.json()) as PlatformHttpResponse;
          }
          // 同源代理明确返回 400/403/413/502 策略错误时，禁止回退浏览器直连暴露 API Key
          if (proxyResp.status === 400 || proxyResp.status === 403 || proxyResp.status === 413) {
            proxyResponded = true;
            const errBody = await proxyResp.text();
            return {
              ok: false,
              status: proxyResp.status,
              bodyText: errBody || '请求被同源安全代理拦截',
            };
          }
        } catch (proxyErr) {
          if (proxyResponded) throw proxyErr;
          // 仅在未部署同源代理（静态站点直连模式）时回退浏览器直连尝试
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
        let hostLabel = params.url;
        try {
          hostLabel = new URL(params.url).hostname || params.url;
        } catch {
          // ignore malformed url
        }
        throw new Error(
          `浏览器跨域 (CORS) 或网络请求被拦截，无法直连 ${hostLabel}。若使用自建网关，请在 Cloudflare Workers EXTRA_ALLOWED_HOSTS 中放行，或使用桌面端。(${err instanceof Error ? err.message : String(err)})`,
        );
      }
    },
    async getDataDirectory() {
      return 'Browser IndexedDB (Web 沙箱分块存储)';
    },
    async getMcpInstallPaths() {
      return {
        dataDir: 'Browser IndexedDB (Web 端无需配置本地 MCP)',
        defaultMcpEntry: 'mcp-server/dist/index.js',
      };
    },
    async openExternalUrl(url) {
      if (typeof window !== 'undefined') {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    },
    async recoverOrphanRecordings() {
      const ids = await listOrphanWavChunkSessionIds();
      const recovered: Array<{ sessionId: string; wavSizeBytes: number; durationMs: number }> = [];
      for (const sid of ids) {
        const res = await recoverOrphanWavSessionFromBrowserDb(sid);
        if (res) {
          recovered.push({ sessionId: sid, ...res });
        }
      }
      return recovered;
    },
  };
}

export { mergeChannelsToMono, uint8ArrayToBase64 };
