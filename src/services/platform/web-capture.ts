import {
  DualChannelVadSegmenter,
  downsample48kBoxTo16k,
  type VadEmittedChunk,
} from '../audio/vad-segmenter';
import {
  buildStereoWavHeader,
  computeRms,
  resampleLinear,
} from '../audio/wav-encoder';
import {
  clearWavChunksFromBrowserDb,
  createPlaceholderWav,
  loadWavChunksFromBrowserDb,
  putWavChunkToBrowserDb,
  saveWavBlobToBrowserDb,
  type PlatformAudioChunkEvent,
  type PlatformPcmFrameEvent,
} from './platform-bridge';

const CHUNK_FLUSH_THRESHOLD_BYTES = 512_000; // ~8s of 16kHz stereo Int16 (64 KB/s)
const RECORDING_TARGET_SAMPLE_RATE = 16000;
const MAX_MEMORY_FALLBACK_BYTES = 128 * 1024 * 1024; // 128MB 内存兜底硬上限，超限立即自动停录保数据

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

export function createWebCaptureController() {
  let audioCtx: AudioContext | null = null;
  let micStream: MediaStream | null = null;
  let sysStream: MediaStream | null = null;
  let micSourceNode: MediaStreamAudioSourceNode | null = null;
  let micCompressorNode: DynamicsCompressorNode | null = null;
  let sysSourceNode: MediaStreamAudioSourceNode | null = null;
  let sysGainNode: GainNode | null = null;
  let sysCompressorNode: DynamicsCompressorNode | null = null;
  let sysCurrentGain = 1.8;
  let mergerNode: ChannelMergerNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let stopping = false;
  let micReconnecting = false;
  let captureMicEnabled = false;
  let captureSystemEnabled = false;
  let hasSystemTrack = false;
  let allowEchoGate = false;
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
  let memoryFallbackBytes = 0;
  let fatalPressureTriggered = false;
  let lastPressureCheckAt = 0;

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
  let savedOnFatalPressure: ((message: string) => void) | null = null;

  const getActiveDurationMs = () => {
    if (!startTime) return 0;
    const extraPause = paused && pauseStartedAt > 0 ? Date.now() - pauseStartedAt : 0;
    return Math.max(0, Date.now() - startTime - pausedAccumMs - extraPause);
  };

  const triggerFatalPressure = (reason: string) => {
    if (fatalPressureTriggered || stopping) return;
    fatalPressureTriggered = true;
    savedOnFatalPressure?.(reason);
  };

  const pushMemoryFallback = (merged: Uint8Array) => {
    memoryFallbackChunks.push(merged);
    memoryFallbackBytes += merged.byteLength;
    if (memoryFallbackBytes >= MAX_MEMORY_FALLBACK_BYTES) {
      triggerFatalPressure(
        '浏览器本地存储不可用且内存缓存已达 128MB 安全上限，为防止页面崩溃丢失数据，已立即自动停止录音并保存！',
      );
    }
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
          pushMemoryFallback(merged);
          if (!storageWarned) {
            storageWarned = true;
            const detail = err instanceof Error ? err.message : String(err);
            savedOnError?.(`浏览器本地存储写入失败（可能是磁盘空间不足）：${detail}。已切换内存应急缓冲，请尽快停止并导出音频！`);
          }
        }),
      );
    } else {
      pushMemoryFallback(merged);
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
    if (mic16.length > 0 || sys16.length > 0) {
      const pcmBytes = interleaveToStereoInt16(mic16, sys16);
      pcmStagingParts.push(pcmBytes);
      pcmStagingBytes += pcmBytes.byteLength;
      totalPcmBytes += pcmBytes.byteLength;
      flushStagedPcmToDb(false);
    }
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

  const bindMicTrackEvents = (stream: MediaStream) => {
    const track = stream.getAudioTracks()[0];
    if (!track) return;
    activeMicDeviceId = track.getSettings().deviceId ?? '';
    track.onended = () => {
      if (!stopping && captureMicEnabled) {
        void reconnectMicStream('麦克风设备已断开或切换');
      }
    };
  };

  const reconnectMicStream = async (reason: string) => {
    if (stopping || micReconnecting || !audioCtx || !mergerNode || !captureMicEnabled) return;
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
      if (micCompressorNode) {
        micSourceNode.connect(micCompressorNode);
      } else {
        micSourceNode.connect(mergerNode, 0, 0);
      }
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

  const attachMicCapture = async () => {
    if (!audioCtx || !mergerNode) return;
    if (micStream && micStream.getAudioTracks().some((t) => t.readyState === 'live')) {
      return;
    }
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (stopping || !audioCtx || !mergerNode) {
      micStream.getTracks().forEach((t) => t.stop());
      micStream = null;
      return;
    }
    micSourceNode?.disconnect();
    micSourceNode = audioCtx.createMediaStreamSource(micStream);
    // 麦克风串联温和防爆音软限幅器，保护近距离大声插话不削波
    if (!micCompressorNode) {
      const micComp = audioCtx.createDynamicsCompressor();
      micComp.threshold.value = -16;
      micComp.knee.value = 14;
      micComp.ratio.value = 3;
      micComp.attack.value = 0.004;
      micComp.release.value = 0.1;
      micCompressorNode = micComp;
      micComp.connect(mergerNode, 0, 0);
    }
    micSourceNode.connect(micCompressorNode);
    bindMicTrackEvents(micStream);

    if (!onDeviceChangeListener && navigator.mediaDevices?.addEventListener) {
      onDeviceChangeListener = () => {
        if (stopping || !captureMicEnabled) return;
        if (deviceChangeTimer) clearTimeout(deviceChangeTimer);
        deviceChangeTimer = setTimeout(() => {
          void (async () => {
            if (stopping || !captureMicEnabled) return;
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
            } else if (
              inputs.length > 0 &&
              inputs[0].deviceId &&
              activeMicDeviceId &&
              inputs[0].deviceId !== activeMicDeviceId
            ) {
              await reconnectMicStream('检测到新默认输入设备');
            }
          })();
        }, 450);
      };
      navigator.mediaDevices.addEventListener('devicechange', onDeviceChangeListener);
    }
  };

  const attachSystemCapture = async (strict: boolean) => {
    if (!audioCtx || !mergerNode) return;
    if (hasSystemTrack && sysStream && sysStream.getAudioTracks().some((t) => t.readyState === 'live')) {
      return;
    }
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
      let pickedStream: MediaStream;
      try {
        pickedStream = await navigator.mediaDevices.getDisplayMedia(streamlinedDisplayOptions);
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        if (name === 'TypeError' || name === 'OverconstrainedError') {
          pickedStream = await navigator.mediaDevices.getDisplayMedia({
            audio: true,
            video: true,
          });
        } else {
          throw err;
        }
      }
      pickedStream.getVideoTracks().forEach((t) => t.stop());
      if (stopping || !audioCtx || !mergerNode) {
        pickedStream.getTracks().forEach((t) => t.stop());
        return;
      }
      const sysAudioTracks = pickedStream.getAudioTracks();
      if (sysAudioTracks.length > 0) {
        sysSourceNode?.disconnect();
        sysStream?.getTracks().forEach((t) => {
          t.onended = null;
          t.stop();
        });
        sysStream = pickedStream;
        const sysSrc = audioCtx.createMediaStreamSource(pickedStream);
        // 为浏览器系统内录串联 80Hz 高通 + 2.8kHz 人声临场感提升 + 自适应 AGC + 广播级软压缩限幅
        const sysHpf = audioCtx.createBiquadFilter();
        sysHpf.type = 'highpass';
        sysHpf.frequency.value = 80;
        const sysPresence = audioCtx.createBiquadFilter();
        sysPresence.type = 'peaking';
        sysPresence.frequency.value = 2800;
        sysPresence.Q.value = 1.0;
        sysPresence.gain.value = 2.5;
        const gainNode = audioCtx.createGain();
        sysCurrentGain = 1.8;
        gainNode.gain.value = sysCurrentGain;
        const comp = audioCtx.createDynamicsCompressor();
        comp.threshold.value = -24;
        comp.knee.value = 18;
        comp.ratio.value = 4;
        comp.attack.value = 0.005;
        comp.release.value = 0.12;
        sysSrc.connect(sysHpf);
        sysHpf.connect(sysPresence);
        sysPresence.connect(gainNode);
        gainNode.connect(comp);
        comp.connect(mergerNode, 0, 1);
        sysSourceNode = sysSrc;
        sysGainNode = gainNode;
        sysCompressorNode = comp;
        hasSystemTrack = true;
        sysAudioTracks[0].onended = () => {
          if (!stopping) {
            hasSystemTrack = false;
            savedOnStatus?.(
              '浏览器系统音频共享已停止，当前继续录制麦克风；如需恢复系统内录请重新切换或共享。',
            );
          }
        };
      } else {
        pickedStream.getTracks().forEach((t) => t.stop());
        const noAudioMsg =
          '未检测到系统音频轨道（请在共享窗口底部开启「分享系统音频」）。';
        if (strict) {
          throw new Error(noAudioMsg);
        }
        savedOnError?.(`${noAudioMsg}本次将仅录制麦克风。`);
      }
    } catch (err) {
      if (strict) {
        throw err instanceof Error
          ? err
          : new Error('未完成浏览器系统音频共享，已保留原采集模式');
      }
      // 首次启动时用户取消或浏览器不支持系统音共享时，自动降级为仅麦克风录音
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
      onFatalPressure?: (message: string) => void;
    }) {
      activeSessionId = options.sessionId;
      stopping = false;
      micReconnecting = false;
      captureMicEnabled = options.captureMic;
      captureSystemEnabled = options.captureSystem;
      hasSystemTrack = false;
      allowEchoGate = options.echoGateEnabled ?? true;
      activeMicDeviceId = '';
      savedOnChunk = options.onChunk;
      savedOnPcmFrame = options.onPcmFrame ?? null;
      savedOnStatus = options.onStatus ?? null;
      savedOnError = options.onError ?? null;
      savedOnFatalPressure = options.onFatalPressure ?? null;
      pcmStagingParts = [];
      pcmStagingBytes = 0;
      totalPcmBytes = 0;
      idbSeq = 0;
      flushChain = Promise.resolve();
      storageWriteFailed = false;
      storageWarned = false;
      memoryFallbackChunks = [];
      memoryFallbackBytes = 0;
      fatalPressureTriggered = false;
      lastPressureCheckAt = Date.now();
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
      try {
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume();
        }
        const merger = audioCtx.createChannelMerger(2);
        mergerNode = merger;

        if (options.captureMic) {
          await attachMicCapture();
        }

        if (options.captureSystem) {
          // 仅系统音模式下必须严格获取系统音频轨道，取消或漏勾音频时直接报错，禁止静默录空音
          await attachSystemCapture(!options.captureMic);
        }

        vadSegmenter = new DualChannelVadSegmenter({
          captureSystem: hasSystemTrack,
          echoGateEnabled: allowEchoGate && captureMicEnabled && hasSystemTrack,
        });

        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        const pushSamples = (left: Float32Array, right: Float32Array) => {
          if (paused) return;
          const activeMic = captureMicEnabled && Boolean(micStream);
          const activeSys = captureSystemEnabled && hasSystemTrack;
          if (activeMic && left.length > 0) {
            pendingMic.push(left);
            pendingMicLen += left.length;
          } else if (left.length > 0) {
            pendingMic.push(new Float32Array(left.length));
            pendingMicLen += left.length;
          }
          if (activeSys && right.length > 0) {
            pendingSys.push(right);
            pendingSysLen += right.length;
          } else if (right.length > 0) {
            pendingSys.push(new Float32Array(right.length));
            pendingSysLen += right.length;
          }
          pumpVadFromPending(false);

          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (now - lastLevelEmitAt >= 50) {
            lastLevelEmitAt = now;
            const micRms = activeMic ? computeRms(left) : 0;
            const sysRms = activeSys ? computeRms(right) : 0;
            if (activeSys && sysGainNode && audioCtx && sysRms > 0.004) {
              const targetRms = 0.11;
              const desiredGain = Math.max(1.0, Math.min(4.5, (sysCurrentGain * targetRms) / sysRms));
              const alpha = desiredGain < sysCurrentGain ? 0.35 : 0.08;
              sysCurrentGain = sysCurrentGain * (1 - alpha) + desiredGain * alpha;
              sysGainNode.gain.setTargetAtTime(sysCurrentGain, audioCtx.currentTime, 0.08);
            }
            options.onLevels(Math.min(1, micRms * 5), Math.min(1, sysRms * 5), getActiveDurationMs());

            // 每 15 秒巡检一次浏览器堆内存与剩余存储配额，防长时录音 OOM 崩溃
            const wallNow = Date.now();
            if (!fatalPressureTriggered && wallNow - lastPressureCheckAt >= 15_000) {
              lastPressureCheckAt = wallNow;
              const perfMem = (
                performance as Performance & {
                  memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
                }
              ).memory;
              if (
                perfMem &&
                perfMem.jsHeapSizeLimit > 0 &&
                perfMem.usedJSHeapSize / perfMem.jsHeapSizeLimit >= 0.85
              ) {
                triggerFatalPressure(
                  '检测到浏览器可用内存已超 85% 警戒线，为防止标签页崩溃丢失数据，已立即自动停止录音并保存！',
                );
              } else if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
                void navigator.storage
                  .estimate()
                  .then((est) => {
                    if (
                      est &&
                      typeof est.quota === 'number' &&
                      typeof est.usage === 'number' &&
                      est.quota - est.usage < 30 * 1024 * 1024
                    ) {
                      triggerFatalPressure(
                        '浏览器剩余存储空间不足 30MB，为防止音频写入失败丢失数据，已立即自动停止录音并保存！',
                      );
                    }
                  })
                  .catch(() => {});
              }
            }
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
        micCompressorNode?.disconnect();
        micCompressorNode = null;
        sysSourceNode?.disconnect();
        sysSourceNode = null;
        sysGainNode?.disconnect();
        sysGainNode = null;
        sysCompressorNode?.disconnect();
        sysCompressorNode = null;
        mergerNode = null;
        hasSystemTrack = false;
        captureMicEnabled = false;
        captureSystemEnabled = false;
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
    async updateChannels(captureMic: boolean, captureSystem: boolean) {
      if (!captureMic && !captureSystem) {
        throw new Error('至少需要开启麦克风或系统音中的一个轨道');
      }
      if (stopping || !audioCtx || !mergerNode) return;
      if (captureMic && (!micStream || !micStream.getAudioTracks().some((t) => t.readyState === 'live'))) {
        await attachMicCapture();
      }
      if (stopping || !audioCtx || !mergerNode) return;
      if (captureSystem && (!hasSystemTrack || !sysStream || !sysStream.getAudioTracks().some((t) => t.readyState === 'live'))) {
        await attachSystemCapture(true);
      }
      if (stopping || !audioCtx || !mergerNode) return;
      const nowMs = getActiveDurationMs();
      if (captureMicEnabled && !captureMic && vadSegmenter) {
        const flushed = vadSegmenter.flushChannel('mic', nowMs);
        if (flushed) forwardVadEvents([flushed]);
      }
      if (captureSystemEnabled && !captureSystem && vadSegmenter) {
        const flushed = vadSegmenter.flushChannel('sys', nowMs);
        if (flushed) forwardVadEvents([flushed]);
      }
      captureMicEnabled = captureMic;
      captureSystemEnabled = captureSystem;
      vadSegmenter?.setEchoGateEnabled(allowEchoGate && captureMicEnabled && captureSystemEnabled && hasSystemTrack);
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
      micCompressorNode?.disconnect();
      micCompressorNode = null;
      sysSourceNode?.disconnect();
      sysSourceNode = null;
      sysGainNode?.disconnect();
      sysGainNode = null;
      sysCompressorNode?.disconnect();
      sysCompressorNode = null;
      mergerNode = null;
      hasSystemTrack = false;
      captureMicEnabled = false;
      captureSystemEnabled = false;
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
        if (usedIdb && !storageWriteFailed && totalPcmBytes > 0) {
          return { wavSizeBytes: 44 + totalPcmBytes, durationMs };
        }

        let wavBlob: Blob;
        if (totalPcmBytes > 0) {
          const header = buildStereoWavHeader(totalPcmBytes, RECORDING_TARGET_SAMPLE_RATE);
          const storedChunks = usedIdb ? await loadWavChunksFromBrowserDb(activeSessionId).catch(() => []) : [];
          const tailParts = memoryFallbackChunks.map(
            (chunk): BlobPart => chunk.buffer as ArrayBuffer,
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
