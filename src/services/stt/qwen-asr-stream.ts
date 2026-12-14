import type { SourceLanguageCode, SttProviderConfig, SttProviderId } from '../../types/domain';
import { computeRms, encodeMono16kWav, uint8ArrayToBase64 } from '../audio/wav-encoder';
import type { PlatformBridge } from '../platform/platform-bridge';
import type { AzureStreamCallbacks } from './azure-stream';
import {
  computeLocalAgreementPrefix,
  stabilizeInterimWithPrefix,
  type ActiveSttStreamSession,
} from './local-whisper-stream';
import { transcribeAudioChunk } from './index';

export interface QwenAsrStreamOptions {
  providerId: SttProviderId;
  config: SttProviderConfig;
  language: SourceLanguageCode;
  glossaryHint?: string;
  captureMic: boolean;
  captureSystem: boolean;
  echoGateEnabled: boolean;
  bridge: PlatformBridge;
  callbacks: AzureStreamCallbacks;
  interimIntervalMs?: number;
  endSilenceMs?: number;
  maxUtteranceMs?: number;
}

const SAMPLE_RATE = 16000;
const PRE_ROLL_MAX_SAMPLES = 4800; // 300ms
const SPEECH_RMS_THRESHOLD = 0.01;
const DEFAULT_END_SILENCE_MS = 600;
const DEFAULT_MAX_UTTERANCE_MS = 10500;
const DEFAULT_INTERIM_INTERVAL_MS = 850;
const MIN_INTERIM_SAMPLES = 11_200; // 700ms
const MIN_FINAL_SAMPLES = 4_800; // 300ms

function float32ToPcm16Bytes(samples: Float32Array): Uint8Array {
  const out = new ArrayBuffer(samples.length * 2);
  const view = new DataView(out);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
  }
  return new Uint8Array(out);
}

function concatFloat32(parts: Float32Array[]): Float32Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * 解析 WebSocket Realtime / 自建 Qwen-ASR 流式返回 JSON，提取增量预览或定稿文本。
 */
export function parseQwenAsrWsMessage(raw: string): {
  kind: 'interim' | 'final' | 'ignore';
  text: string;
  incremental?: boolean;
} {
  try {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    const type = String(msg.type ?? msg.event ?? '').toLowerCase();

    // OpenAI Realtime / DashScope qwen3-asr-flash-realtime 协议
    if (
      type.includes('transcription.completed') ||
      type === 'final' ||
      type === 'result' ||
      msg.is_final === true ||
      msg.final === true
    ) {
      const text = String(msg.transcript ?? msg.text ?? msg.delta ?? '').trim();
      return text ? { kind: 'final', text } : { kind: 'ignore', text: '' };
    }
    if (
      type.includes('transcription.delta') ||
      typeof msg.delta === 'string'
    ) {
      const text = String(msg.delta ?? msg.transcript ?? msg.text ?? '').trim();
      return text ? { kind: 'interim', text, incremental: true } : { kind: 'ignore', text: '' };
    }
    if (
      type.includes('transcription.text') ||
      type.includes('interim') ||
      type.includes('partial') ||
      typeof msg.stash === 'string'
    ) {
      const text = String(msg.stash ?? msg.transcript ?? msg.text ?? '').trim();
      return text ? { kind: 'interim', text } : { kind: 'ignore', text: '' };
    }
    if (typeof msg.text === 'string' && msg.text.trim()) {
      return { kind: 'final', text: msg.text.trim() };
    }
    return { kind: 'ignore', text: '' };
  } catch {
    return { kind: 'ignore', text: '' };
  }
}

interface HttpTrackState {
  channel: 'mic' | 'sys';
  preRoll: Float32Array[];
  preRollSamples: number;
  activeChunks: Float32Array[];
  activeSamples: number;
  speaking: boolean;
  startMs: number;
  lastVoiceMs: number;
  lastInterimAt: number;
  interimBusy: boolean;
  prevRawInterim: string;
  confirmedPrefix: string;
}

interface WsTrackState {
  channel: 'mic' | 'sys';
  ws: WebSocket | null;
  ready: boolean;
  accumText: string;
  utteranceStartMs: number;
  lastTimestampMs: number;
  staging: Float32Array[];
  stagingSamples: number;
}

/**
 * Qwen-ASR 双轨流式会话（支持自建 HTTP 端点与 WebSocket Realtime 端点）：
 * - ws:// / wss://：实时推送 16kHz PCM16 帧并解析增量/定稿事件；
 * - http:// / https://：双轨滑窗增量推理 + LocalAgreement-2 前缀稳定锁。
 */
export class QwenAsrStreamSession implements ActiveSttStreamSession {
  private readonly opts: QwenAsrStreamOptions;
  private readonly isWsMode: boolean;
  private readonly endSilenceMs: number;
  private readonly maxUtteranceMs: number;
  private readonly interimIntervalMs: number;
  private echoGateEnabled: boolean;
  private paused = false;
  private stopped = false;
  private recentSysRms = 0;
  private httpTracks: Partial<Record<'mic' | 'sys', HttpTrackState>> = {};
  private wsTracks: Partial<Record<'mic' | 'sys', WsTrackState>> = {};
  private finalQueue: Array<{
    channel: 'mic' | 'sys';
    samples: Float32Array;
    startMs: number;
    endMs: number;
  }> = [];
  private finalRunning = false;

  constructor(opts: QwenAsrStreamOptions) {
    this.opts = opts;
    this.isWsMode = /^wss?:\/\//i.test(opts.config.endpoint.trim());
    this.echoGateEnabled = opts.echoGateEnabled;
    this.endSilenceMs = opts.endSilenceMs ?? DEFAULT_END_SILENCE_MS;
    this.maxUtteranceMs = opts.maxUtteranceMs ?? DEFAULT_MAX_UTTERANCE_MS;
    this.interimIntervalMs = opts.interimIntervalMs ?? DEFAULT_INTERIM_INTERVAL_MS;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.paused = false;

    const channels: Array<'mic' | 'sys'> = [];
    if (this.opts.captureMic) channels.push('mic');
    if (this.opts.captureSystem) channels.push('sys');

    if (this.isWsMode) {
      await Promise.all(channels.map((ch) => this.openWsTrack(ch)));
      return;
    }

    for (const ch of channels) {
      this.httpTracks[ch] = {
        channel: ch,
        preRoll: [],
        preRollSamples: 0,
        activeChunks: [],
        activeSamples: 0,
        speaking: false,
        startMs: 0,
        lastVoiceMs: 0,
        lastInterimAt: 0,
        interimBusy: false,
        prevRawInterim: '',
        confirmedPrefix: '',
      };
    }
  }

  private async openWsTrack(channel: 'mic' | 'sys'): Promise<void> {
    const rawUrl = this.opts.config.endpoint.trim();
    const apiKey = this.opts.config.apiKey.trim();
    const model = this.opts.config.model.trim() || 'qwen3-asr-flash-realtime';
    const urlObj = new URL(rawUrl);
    if (model && !urlObj.searchParams.has('model')) {
      urlObj.searchParams.set('model', model);
    }
    if (apiKey && !urlObj.searchParams.has('api_key')) {
      urlObj.searchParams.set('api_key', apiKey);
    }

    const track: WsTrackState = {
      channel,
      ws: null,
      ready: false,
      accumText: '',
      utteranceStartMs: 0,
      lastTimestampMs: 0,
      staging: [],
      stagingSamples: 0,
    };
    this.wsTracks[channel] = track;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(urlObj.toString());
      track.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (!track.ready && !settled) {
          settled = true;
          ws.close();
          reject(new Error(`Qwen-ASR WebSocket (${channel}) 连接超时`));
        }
      }, 6000);

      ws.onopen = () => {
        clearTimeout(timer);
        if (this.stopped) {
          ws.close();
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        track.ready = true;
        ws.send(
          JSON.stringify({
            type: 'session.update',
            session: {
              input_audio_format: 'pcm16',
              sample_rate: SAMPLE_RATE,
              input_audio_transcription: {
                model,
                enable_itn: true,
                ...(this.opts.language !== 'auto'
                  ? { language: this.opts.language.slice(0, 2).toLowerCase() }
                  : {}),
                ...(this.opts.glossaryHint?.trim()
                  ? { corpus: { text: this.opts.glossaryHint.trim() } }
                  : {}),
              },
            },
          }),
        );
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      ws.onmessage = (ev) => {
        if (this.stopped || !track.ready || this.wsTracks[channel] !== track) return;
        const parsed = parseQwenAsrWsMessage(String(ev.data));
        if (parsed.kind === 'ignore') return;
        const endMs = Math.max(track.utteranceStartMs + 200, track.lastTimestampMs);
        if (parsed.kind === 'interim') {
          track.accumText = parsed.incremental
            ? `${track.accumText}${parsed.text}`
            : parsed.text;
          this.opts.callbacks.onInterim(channel, track.accumText);
        } else {
          const finalText = parsed.text || track.accumText;
          track.accumText = '';
          this.opts.callbacks.onInterim(channel, '');
          if (finalText) {
            this.opts.callbacks.onFinal(channel, finalText, track.utteranceStartMs, endMs);
          }
          track.utteranceStartMs = 0;
        }
      };

      ws.onerror = () => {
        clearTimeout(timer);
        if (!track.ready) {
          if (!settled) {
            settled = true;
            reject(new Error(`Qwen-ASR WebSocket (${channel}) 连接失败`));
          }
        } else {
          track.ready = false;
          this.opts.callbacks.onFallback?.(
            channel,
            `Qwen-ASR 流式通道 (${channel}) 异常中断，已切换为切片识别`,
          );
        }
      };

      ws.onclose = () => {
        clearTimeout(timer);
        const wasReady = track.ready;
        track.ready = false;
        if (!settled) {
          settled = true;
          reject(new Error(`Qwen-ASR WebSocket (${channel}) 连接已关闭`));
        } else if (wasReady && !this.stopped) {
          this.opts.callbacks.onFallback?.(
            channel,
            `Qwen-ASR 流式通道 (${channel}) 意外断开，已切换为切片识别`,
          );
        }
      };
    });
  }

  setEchoGateEnabled(enabled: boolean): void {
    this.echoGateEnabled = enabled;
  }

  private createHttpTrackState(channel: 'mic' | 'sys'): HttpTrackState {
    return {
      channel,
      preRoll: [],
      preRollSamples: 0,
      activeChunks: [],
      activeSamples: 0,
      speaking: false,
      startMs: 0,
      lastVoiceMs: 0,
      lastInterimAt: 0,
      interimBusy: false,
      prevRawInterim: '',
      confirmedPrefix: '',
    };
  }

  async setCaptureChannels(captureMic: boolean, captureSystem: boolean): Promise<void> {
    if (this.stopped) return;
    this.opts.captureMic = captureMic;
    this.opts.captureSystem = captureSystem;
    const desired: Record<'mic' | 'sys', boolean> = { mic: captureMic, sys: captureSystem };

    for (const ch of ['mic', 'sys'] as const) {
      const want = desired[ch];
      if (this.isWsMode) {
        const existing = this.wsTracks[ch];
        if (!want && existing) {
          existing.ready = false;
          delete this.wsTracks[ch];
          this.opts.callbacks.onInterim(ch, '');
          try {
            if (existing.ws) {
              existing.ws.onmessage = null;
              existing.ws.onerror = null;
              existing.ws.onclose = null;
              if (existing.ws.readyState === WebSocket.OPEN) {
                existing.ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
              }
              existing.ws.close();
            }
          } catch {
            // ignore
          }
        } else if (want && !existing?.ready) {
          await this.openWsTrack(ch).catch(() => {
            // 轨连接失败时交由 VAD 切片识别兜底
          });
        }
      } else {
        const existing = this.httpTracks[ch];
        if (!want && existing) {
          if (existing.speaking && existing.activeSamples >= MIN_FINAL_SAMPLES) {
            this.finalizeHttpTrack(existing, existing.lastVoiceMs + 100);
          }
          delete this.httpTracks[ch];
          this.opts.callbacks.onInterim(ch, '');
        } else if (want && !existing) {
          this.httpTracks[ch] = this.createHttpTrackState(ch);
        }
      }
    }
  }

  pause(): void {
    this.paused = true;
    for (const track of Object.values(this.httpTracks)) {
      if (track && track.speaking && track.activeSamples >= MIN_FINAL_SAMPLES) {
        this.finalizeHttpTrack(track, track.lastVoiceMs + 100);
      }
    }
    this.opts.callbacks.onInterim('mic', '');
    this.opts.callbacks.onInterim('sys', '');
  }

  resume(): void {
    this.paused = false;
  }

  isTrackActive(channel: 'mic' | 'sys'): boolean {
    if (this.stopped) return false;
    if (this.isWsMode) {
      return Boolean(this.wsTracks[channel]?.ready);
    }
    return Boolean(this.httpTracks[channel]);
  }

  pushPcm(micSamples: Float32Array, sysSamples: Float32Array, timestampMs: number): void {
    if (this.stopped || this.paused) return;

    if (sysSamples.length > 0) {
      const sysRms = computeRms(sysSamples);
      this.recentSysRms = Math.max(sysRms, this.recentSysRms * 0.88);
    } else {
      this.recentSysRms *= 0.88;
    }

    if (this.isWsMode) {
      if (micSamples.length > 0) this.pushWsSamples('mic', micSamples, timestampMs);
      if (sysSamples.length > 0) this.pushWsSamples('sys', sysSamples, timestampMs);
      return;
    }

    if (micSamples.length > 0 && this.httpTracks.mic) {
      this.pushHttpTrack(this.httpTracks.mic, micSamples, timestampMs);
    }
    if (sysSamples.length > 0 && this.httpTracks.sys) {
      this.pushHttpTrack(this.httpTracks.sys, sysSamples, timestampMs);
    }
  }

  private pushWsSamples(channel: 'mic' | 'sys', samples: Float32Array, timestampMs: number): void {
    const track = this.wsTracks[channel];
    if (!track || !track.ready || !track.ws || track.ws.readyState !== WebSocket.OPEN) return;
    track.lastTimestampMs = Math.max(track.lastTimestampMs, timestampMs);
    if (track.utteranceStartMs === 0) {
      track.utteranceStartMs = Math.max(0, timestampMs - 100);
    }
    track.staging.push(samples.slice());
    track.stagingSamples += samples.length;
    if (track.stagingSamples >= 1600) {
      const merged = concatFloat32(track.staging);
      track.staging = [];
      track.stagingSamples = 0;
      const pcm16 = float32ToPcm16Bytes(merged);
      track.ws.send(
        JSON.stringify({
          type: 'input_audio_buffer.append',
          audio: uint8ArrayToBase64(pcm16),
        }),
      );
    }
  }

  private pushHttpTrack(track: HttpTrackState, samples: Float32Array, timestampMs: number): void {
    const rms = computeRms(samples);
    const echoBlocked =
      track.channel === 'mic' &&
      this.echoGateEnabled &&
      this.recentSysRms > 0.015 &&
      rms < this.recentSysRms * 0.45;
    const threshold = track.channel === 'sys' ? 0.0055 : SPEECH_RMS_THRESHOLD;
    const isVoice = !echoBlocked && rms >= threshold;

    if (!track.speaking) {
      track.preRoll.push(samples.slice());
      track.preRollSamples += samples.length;
      while (track.preRollSamples > PRE_ROLL_MAX_SAMPLES && track.preRoll.length > 1) {
        const removed = track.preRoll.shift()!;
        track.preRollSamples -= removed.length;
      }
      if (isVoice) {
        track.speaking = true;
        track.startMs = Math.max(0, timestampMs - Math.round((track.preRollSamples / SAMPLE_RATE) * 1000));
        track.lastVoiceMs = timestampMs;
        track.activeChunks = [...track.preRoll];
        track.activeSamples = track.preRollSamples;
        track.preRoll = [];
        track.preRollSamples = 0;
        track.prevRawInterim = '';
        track.confirmedPrefix = '';
      }
      return;
    }

    track.activeChunks.push(samples.slice());
    track.activeSamples += samples.length;
    if (isVoice) {
      track.lastVoiceMs = timestampMs;
    }

    const silenceMs = timestampMs - track.lastVoiceMs;
    const uttMs = timestampMs - track.startMs;

    if (silenceMs >= this.endSilenceMs || uttMs >= this.maxUtteranceMs) {
      this.finalizeHttpTrack(track, timestampMs);
      return;
    }

    const now = Date.now();
    if (
      !track.interimBusy &&
      track.activeSamples >= MIN_INTERIM_SAMPLES &&
      now - track.lastInterimAt >= this.interimIntervalMs
    ) {
      track.lastInterimAt = now;
      track.interimBusy = true;
      const snap = concatFloat32(track.activeChunks);
      void this.runHttpInterim(track, snap).finally(() => {
        track.interimBusy = false;
      });
    }
  }

  private async runHttpInterim(track: HttpTrackState, samples: Float32Array): Promise<void> {
    if (this.stopped || !track.speaking) return;
    try {
      const wav = encodeMono16kWav(samples, SAMPLE_RATE);
      const res = await transcribeAudioChunk(
        {
          providerId: this.opts.providerId,
          config: this.opts.config,
          language: this.opts.language,
          wav16kMono: wav,
          glossaryHint: this.opts.glossaryHint,
        },
        this.opts.bridge,
      );
      if (this.stopped || !track.speaking || !res.text.trim()) return;
      const raw = res.text.trim();
      track.confirmedPrefix = computeLocalAgreementPrefix(
        track.prevRawInterim,
        raw,
        track.confirmedPrefix,
      );
      track.prevRawInterim = raw;
      const stable = stabilizeInterimWithPrefix(raw, track.confirmedPrefix);
      this.opts.callbacks.onInterim(track.channel, stable);
    } catch {
      // 预览失败不影响最终句段
    }
  }

  private finalizeHttpTrack(track: HttpTrackState, endMs: number): void {
    const samples = concatFloat32(track.activeChunks);
    const startMs = track.startMs;
    track.speaking = false;
    track.activeChunks = [];
    track.activeSamples = 0;
    track.prevRawInterim = '';
    track.confirmedPrefix = '';
    if (samples.length < MIN_FINAL_SAMPLES) {
      this.opts.callbacks.onInterim(track.channel, '');
      return;
    }
    this.finalQueue.push({ channel: track.channel, samples, startMs, endMs });
    void this.drainFinalQueue();
  }

  private async drainFinalQueue(): Promise<void> {
    if (this.finalRunning) return;
    this.finalRunning = true;
    try {
      while (this.finalQueue.length > 0) {
        const job = this.finalQueue.shift()!;
        try {
          const wav = encodeMono16kWav(job.samples, SAMPLE_RATE);
          const res = await transcribeAudioChunk(
            {
              providerId: this.opts.providerId,
              config: this.opts.config,
              language: this.opts.language,
              wav16kMono: wav,
              glossaryHint: this.opts.glossaryHint,
            },
            this.opts.bridge,
          );
          this.opts.callbacks.onInterim(job.channel, '');
          if (res.text.trim()) {
            this.opts.callbacks.onFinal(
              job.channel,
              res.text.trim(),
              job.startMs,
              job.endMs,
              res.speakerId,
              res.detectedLanguage,
            );
          }
        } catch (err) {
          this.opts.callbacks.onInterim(job.channel, '');
          this.opts.callbacks.onFallback?.(
            job.channel,
            `Qwen-ASR 流式识别失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } finally {
      this.finalRunning = false;
    }
  }

  async stop(): Promise<void> {
    // 先把已说出的尾句压入定稿队列，再标记 stopped 阻止新音频进入
    for (const track of Object.values(this.httpTracks)) {
      if (track && track.speaking && track.activeSamples >= MIN_FINAL_SAMPLES) {
        this.finalizeHttpTrack(track, track.lastVoiceMs + 100);
      }
    }
    this.stopped = true;
    // 等待排队的尾句转写完成（最长等待 6 秒，避免停录丢最后一句）
    if (this.finalRunning || this.finalQueue.length > 0) {
      const deadline = Date.now() + 6000;
      while ((this.finalRunning || this.finalQueue.length > 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    for (const track of Object.values(this.wsTracks)) {
      if (track?.ws) {
        track.ready = false;
        track.ws.onmessage = null;
        track.ws.onerror = null;
        track.ws.onclose = null;
        try {
          if (track.ws.readyState === WebSocket.OPEN) {
            track.ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
          }
          track.ws.close();
        } catch {
          // ignore
        }
      }
    }
    this.wsTracks = {};
    this.httpTracks = {};
  }
}
