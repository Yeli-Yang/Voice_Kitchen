import { getLanguageOption } from '../../config/languages';
import type { SourceLanguageCode } from '../../types/domain';
import { computeRms, encodeMono16kWav } from '../audio/wav-encoder';
import { logWarn } from '../logger';
import type { PlatformBridge } from '../platform/platform-bridge';
import type { AzureStreamCallbacks } from './azure-stream';

export interface ActiveSttStreamSession {
  start(): Promise<void>;
  pushPcm(micSamples: Float32Array, sysSamples: Float32Array, timestampMs: number): void;
  setEchoGateEnabled(enabled: boolean): void;
  setCaptureChannels?(captureMic: boolean, captureSystem: boolean): Promise<void> | void;
  pause(): void;
  resume(): void;
  isTrackActive(channel: 'mic' | 'sys'): boolean;
  stop(): Promise<void>;
}

export interface LocalWhisperStreamOptions {
  model: string;
  language: SourceLanguageCode;
  glossaryHint?: string;
  captureMic: boolean;
  captureSystem: boolean;
  echoGateEnabled: boolean;
  bridge: PlatformBridge;
  callbacks: AzureStreamCallbacks;
  /** 可选调优参数（主要用于单元测试加速） */
  interimIntervalMs?: number;
  endSilenceMs?: number;
  maxUtteranceMs?: number;
  minInterimSamples?: number;
  minFinalSamples?: number;
}

const SAMPLE_RATE = 16000;
const PRE_ROLL_MAX_SAMPLES = 4800; // 300ms
const SPEECH_RMS_THRESHOLD = 0.012;
const DEFAULT_END_SILENCE_MS = 750;
const DEFAULT_MAX_UTTERANCE_MS = 12_000;
const DEFAULT_INTERIM_INTERVAL_MS = 1100;
const DEFAULT_MIN_INTERIM_SAMPLES = 14_400; // 900ms
const DEFAULT_MIN_FINAL_SAMPLES = 6_400; // 400ms
const MAX_PENDING_FINALS = 24;

const WHISPER_NOISE_RE = /^(\[BLANK_AUDIO\]|\(blank audio\)|\[音乐\]|\[音楽\]|\(music\)|\[Music\]|\.{2,}|。+)$/i;

/**
 * LocalAgreement-2 稳定前缀锁定算法：
 * 连续两次增量推理前缀一致的部分单调锁定（拉丁语系按词边界对齐，CJK 按字符对齐），
 * 防止本地 Whisper 流式预览时前半句反复闪烁改字。
 */
export function computeLocalAgreementPrefix(
  prevRaw: string,
  currRaw: string,
  confirmedPrefix: string,
): string {
  const prev = prevRaw.trim();
  const curr = currRaw.trim();
  if (!prev || !curr) return confirmedPrefix;

  const maxLen = Math.min(prev.length, curr.length);
  let i = 0;
  while (i < maxLen && prev[i] === curr[i]) {
    i += 1;
  }
  let lcp = curr.slice(0, i);

  // 若公共前缀末尾落在拉丁字母单词中间，回退到上一个空格/标点边界，避免锁住半个英文单词
  if (
    i < curr.length &&
    /[A-Za-zÀ-ÿ]/.test(curr[i - 1] ?? '') &&
    /[A-Za-zÀ-ÿ]/.test(curr[i] ?? '')
  ) {
    const boundary = Math.max(lcp.lastIndexOf(' '), lcp.lastIndexOf(','), lcp.lastIndexOf('.'));
    lcp = boundary >= 0 ? lcp.slice(0, boundary) : '';
  }

  lcp = lcp.trimEnd();
  if (lcp.length > confirmedPrefix.length) {
    return lcp;
  }
  return confirmedPrefix;
}

export function stabilizeInterimWithPrefix(currRaw: string, confirmedPrefix: string): string {
  const curr = currRaw.trim();
  if (!confirmedPrefix) return curr;
  if (!curr) return confirmedPrefix;
  if (curr.startsWith(confirmedPrefix)) return curr;
  if (curr.length <= confirmedPrefix.length) return confirmedPrefix;
  const tail = curr.slice(confirmedPrefix.length).trimStart();
  if (!tail) return confirmedPrefix;
  const needsSpace =
    /[A-Za-z0-9]$/.test(confirmedPrefix) && /^[A-Za-z0-9]/.test(tail);
  return needsSpace ? `${confirmedPrefix} ${tail}` : `${confirmedPrefix}${tail}`;
}

function sanitizeWhisperText(raw: string): string {
  const cleaned = raw
    .replace(/\[BLANK_AUDIO\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || WHISPER_NOISE_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function concatFloat32(chunks: Float32Array[], totalLen: number): Float32Array {
  const out = new Float32Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

interface ChannelState {
  channel: 'mic' | 'sys';
  enabled: boolean;
  active: boolean;
  preRoll: Float32Array[];
  preRollSamples: number;
  speechChunks: Float32Array[];
  speechSamples: number;
  speaking: boolean;
  utteranceStartMs: number;
  lastSpeechMs: number;
  lastTimestampMs: number;
  lastInterimAtMs: number;
  lastInterimSamples: number;
  confirmedPrefix: string;
  lastRawInterim: string;
}

interface PendingFinalJob {
  channel: 'mic' | 'sys';
  samples: Float32Array;
  startMs: number;
  endMs: number;
}

interface PendingInterimJob {
  channel: 'mic' | 'sys';
  samples: Float32Array;
  utteranceStartMs: number;
}

/**
 * 本地内置 Whisper 增量流式逐字字幕会话：
 * - 接收 16kHz PCM 帧，基于本地能量端点检测（含 300ms 前置缓冲与回声抑制门控）切分语段
 * - 说话期间按 ~1.1s 节流单通道串行推理，实时推送 onInterim 逐字/逐句预览
 * - 停顿 >=750ms 或达到 12s 上限时自动提交 onFinal 定稿并清空预览
 * - 严格单飞（single-flight）调度，避免本地 whisper-cli 并发堆积导致 CPU 飙升
 */
export class LocalWhisperStreamSession implements ActiveSttStreamSession {
  private readonly options: LocalWhisperStreamOptions;
  private readonly interimIntervalMs: number;
  private readonly endSilenceMs: number;
  private readonly maxUtteranceMs: number;
  private readonly minInterimSamples: number;
  private readonly minFinalSamples: number;

  private readonly channels: Record<'mic' | 'sys', ChannelState>;
  private echoGateEnabled: boolean;
  private paused = false;
  private stopped = false;
  private lastSysRms = 0;

  private readonly pendingFinals: PendingFinalJob[] = [];
  private pendingInterim: PendingInterimJob | null = null;
  private inFlight = false;
  private consecutiveErrors = 0;
  private droppedFinalCount = 0;
  private drainResolvers: Array<() => void> = [];

  constructor(options: LocalWhisperStreamOptions) {
    this.options = options;
    this.echoGateEnabled = options.echoGateEnabled;
    this.interimIntervalMs = options.interimIntervalMs ?? DEFAULT_INTERIM_INTERVAL_MS;
    this.endSilenceMs = options.endSilenceMs ?? DEFAULT_END_SILENCE_MS;
    this.maxUtteranceMs = options.maxUtteranceMs ?? DEFAULT_MAX_UTTERANCE_MS;
    this.minInterimSamples = options.minInterimSamples ?? DEFAULT_MIN_INTERIM_SAMPLES;
    this.minFinalSamples = options.minFinalSamples ?? DEFAULT_MIN_FINAL_SAMPLES;

    this.channels = {
      mic: this.createChannelState('mic', options.captureMic),
      sys: this.createChannelState('sys', options.captureSystem),
    };
  }

  private createChannelState(channel: 'mic' | 'sys', enabled: boolean): ChannelState {
    return {
      channel,
      enabled,
      active: false,
      preRoll: [],
      preRollSamples: 0,
      speechChunks: [],
      speechSamples: 0,
      speaking: false,
      utteranceStartMs: 0,
      lastSpeechMs: 0,
      lastTimestampMs: 0,
      lastInterimAtMs: 0,
      lastInterimSamples: 0,
      confirmedPrefix: '',
      lastRawInterim: '',
    };
  }

  async start(): Promise<void> {
    if (!this.options.bridge.isDesktop) {
      throw new Error('本地 Whisper 流式字幕仅在桌面端可用');
    }
    this.stopped = false;
    this.paused = false;
    this.consecutiveErrors = 0;
    this.droppedFinalCount = 0;
    this.channels.mic.active = this.channels.mic.enabled;
    this.channels.sys.active = this.channels.sys.enabled;
    this.options.callbacks.onStatus?.('本地 Whisper 流式字幕已启用');
  }

  setEchoGateEnabled(enabled: boolean): void {
    this.echoGateEnabled = enabled;
  }

  setCaptureChannels(captureMic: boolean, captureSystem: boolean): void {
    if (this.stopped) return;
    if (this.channels.mic.active && !captureMic) {
      this.flushChannelIfSpeaking(this.channels.mic);
      this.options.callbacks.onInterim('mic', '');
    }
    if (this.channels.sys.active && !captureSystem) {
      this.flushChannelIfSpeaking(this.channels.sys);
      this.options.callbacks.onInterim('sys', '');
    }
    this.channels.mic.enabled = captureMic;
    this.channels.mic.active = captureMic;
    this.channels.sys.enabled = captureSystem;
    this.channels.sys.active = captureSystem;
    this.pumpQueue();
  }

  pause(): void {
    this.paused = true;
    this.flushChannelIfSpeaking(this.channels.mic);
    this.flushChannelIfSpeaking(this.channels.sys);
    this.pendingInterim = null;
    this.pumpQueue();
  }

  resume(): void {
    this.paused = false;
  }

  isTrackActive(channel: 'mic' | 'sys'): boolean {
    return !this.stopped && this.channels[channel].active;
  }

  pushPcm(micSamples: Float32Array, sysSamples: Float32Array, timestampMs: number): void {
    if (this.stopped || this.paused) return;

    if (this.channels.sys.active && sysSamples.length > 0) {
      const sysRms = computeRms(sysSamples);
      this.lastSysRms = sysRms;
      this.ingestFrame(this.channels.sys, sysSamples, sysRms, timestampMs);
    } else if (sysSamples.length > 0) {
      this.lastSysRms = computeRms(sysSamples);
    } else {
      this.lastSysRms *= 0.85;
    }

    if (this.channels.mic.active && micSamples.length > 0) {
      let micRms = computeRms(micSamples);
      let effectiveMic = micSamples;
      if (this.echoGateEnabled && this.lastSysRms > 0.015 && micRms < this.lastSysRms * 0.45) {
        // 扬声器回声门控：系统音较强且麦克风较弱时视为回声，避免重复识别
        micRms = 0;
        effectiveMic = new Float32Array(micSamples.length);
      }
      this.ingestFrame(this.channels.mic, effectiveMic, micRms, timestampMs);
    }
  }

  private ingestFrame(
    ch: ChannelState,
    samples: Float32Array,
    rms: number,
    timestampMs: number,
  ): void {
    const frameCopy = samples.slice();
    ch.lastTimestampMs = timestampMs;
    const isSpeech = rms >= SPEECH_RMS_THRESHOLD;

    if (!ch.speaking) {
      ch.preRoll.push(frameCopy);
      ch.preRollSamples += frameCopy.length;
      while (ch.preRollSamples > PRE_ROLL_MAX_SAMPLES && ch.preRoll.length > 1) {
        const removed = ch.preRoll.shift();
        if (removed) ch.preRollSamples -= removed.length;
      }

      if (isSpeech) {
        const preRollMs = Math.round((ch.preRollSamples / SAMPLE_RATE) * 1000);
        ch.speaking = true;
        ch.utteranceStartMs = Math.max(0, timestampMs - preRollMs);
        ch.lastSpeechMs = timestampMs;
        ch.lastInterimAtMs = timestampMs;
        ch.lastInterimSamples = 0;
        ch.speechChunks = ch.preRoll.slice();
        ch.speechSamples = ch.preRollSamples;
        ch.preRoll = [];
        ch.preRollSamples = 0;
      }
      return;
    }

    // 正在说话状态：继续累积帧
    ch.speechChunks.push(frameCopy);
    ch.speechSamples += frameCopy.length;
    if (isSpeech) {
      ch.lastSpeechMs = timestampMs;
    }

    const silenceMs = timestampMs - ch.lastSpeechMs;
    const utteranceMs = timestampMs - ch.utteranceStartMs;

    if (silenceMs >= this.endSilenceMs || utteranceMs >= this.maxUtteranceMs) {
      this.flushChannelIfSpeaking(ch);
      this.pumpQueue();
      return;
    }

    // 节流触发增量实时预览（onInterim）
    if (
      ch.speechSamples >= this.minInterimSamples &&
      ch.speechSamples - ch.lastInterimSamples >= 6400 &&
      timestampMs - ch.lastInterimAtMs >= this.interimIntervalMs
    ) {
      ch.lastInterimAtMs = timestampMs;
      ch.lastInterimSamples = ch.speechSamples;
      this.pendingInterim = {
        channel: ch.channel,
        samples: concatFloat32(ch.speechChunks, ch.speechSamples),
        utteranceStartMs: ch.utteranceStartMs,
      };
      this.pumpQueue();
    }
  }

  private flushChannelIfSpeaking(ch: ChannelState): void {
    if (!ch.speaking) return;
    const samples = concatFloat32(ch.speechChunks, ch.speechSamples);
    const startMs = ch.utteranceStartMs;
    const endMs = Math.max(startMs + 200, ch.lastTimestampMs);

    ch.speaking = false;
    ch.speechChunks = [];
    ch.speechSamples = 0;
    ch.preRoll = [];
    ch.preRollSamples = 0;
    ch.lastInterimSamples = 0;
    ch.confirmedPrefix = '';
    ch.lastRawInterim = '';

    if (samples.length < this.minFinalSamples) {
      this.options.callbacks.onInterim(ch.channel, '');
      return;
    }

    if (this.pendingFinals.length >= MAX_PENDING_FINALS) {
      const dropped = this.pendingFinals.shift();
      this.droppedFinalCount += 1;
      const notice = `本地 Whisper 转写队列已满（累计丢弃 ${this.droppedFinalCount} 段较旧语音切片），建议切换更轻量的量化模型以防漏句`;
      logWarn('local-whisper-stream', notice, {
        event: 'stt.local_whisper.queue_overflow',
        data: {
          droppedChannel: dropped?.channel,
          droppedStartMs: dropped?.startMs,
          droppedEndMs: dropped?.endMs,
          droppedCount: this.droppedFinalCount,
          queueCapacity: MAX_PENDING_FINALS,
        },
      });
      this.options.callbacks.onStatus?.(notice);
    }
    this.pendingFinals.push({
      channel: ch.channel,
      samples,
      startMs,
      endMs,
    });
  }

  private pumpQueue(): void {
    if (this.inFlight) return;

    const finalJob = this.pendingFinals.shift();
    if (finalJob) {
      this.inFlight = true;
      void this.runFinalJob(finalJob).finally(() => {
        this.inFlight = false;
        this.pumpQueue();
        this.notifyDrainIfIdle();
      });
      return;
    }

    if (!this.stopped && !this.paused && this.pendingInterim) {
      const interimJob = this.pendingInterim;
      this.pendingInterim = null;
      this.inFlight = true;
      void this.runInterimJob(interimJob).finally(() => {
        this.inFlight = false;
        this.pumpQueue();
        this.notifyDrainIfIdle();
      });
      return;
    }

    this.notifyDrainIfIdle();
  }

  private async runLocalWhisper(samples: Float32Array): Promise<string> {
    const isAuto = this.options.language === 'auto';
    const lang = isAuto ? null : getLanguageOption(this.options.language);
    const baseHint = isAuto ? '' : lang!.whisperPromptHint;
    const mergedHint = [baseHint, this.options.glossaryHint?.trim()].filter(Boolean).join(' ');
    const wavBytes = encodeMono16kWav(samples, SAMPLE_RATE);
    const res = await this.options.bridge.runLocalStt({
      provider: 'local-whisper',
      wavBytes,
      language: isAuto ? 'auto' : lang!.whisperCode,
      model: this.options.model.trim() || 'ggml-base-q5_1',
      promptHint: mergedHint || undefined,
    });
    return sanitizeWhisperText(res.text || '');
  }

  private async runInterimJob(job: PendingInterimJob): Promise<void> {
    try {
      const text = await this.runLocalWhisper(job.samples);
      this.consecutiveErrors = 0;
      const ch = this.channels[job.channel];
      if (!this.stopped && !this.paused && ch.speaking && ch.utteranceStartMs === job.utteranceStartMs && text) {
        ch.confirmedPrefix = computeLocalAgreementPrefix(ch.lastRawInterim, text, ch.confirmedPrefix);
        ch.lastRawInterim = text;
        const stabilized = stabilizeInterimWithPrefix(text, ch.confirmedPrefix);
        this.options.callbacks.onInterim(job.channel, stabilized);
      }
    } catch (err) {
      this.handleInferenceError(job.channel, err);
    }
  }

  private async runFinalJob(job: PendingFinalJob): Promise<void> {
    try {
      const text = await this.runLocalWhisper(job.samples);
      this.consecutiveErrors = 0;
      if (text) {
        this.options.callbacks.onFinal(job.channel, text, job.startMs, job.endMs);
      } else {
        this.options.callbacks.onInterim(job.channel, '');
      }
    } catch (err) {
      this.options.callbacks.onInterim(job.channel, '');
      this.handleInferenceError(job.channel, err);
    }
  }

  private handleInferenceError(channel: 'mic' | 'sys', err: unknown): void {
    this.consecutiveErrors += 1;
    if (this.consecutiveErrors >= 2) {
      this.channels.mic.active = false;
      this.channels.sys.active = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.options.callbacks.onFallback?.(
        channel,
        `本地 Whisper 流式识别异常（${msg}），已切换为切片识别`,
      );
    }
  }

  private notifyDrainIfIdle(): void {
    if (!this.inFlight && this.pendingFinals.length === 0) {
      while (this.drainResolvers.length > 0) {
        this.drainResolvers.shift()?.();
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.pendingInterim = null;
    this.flushChannelIfSpeaking(this.channels.mic);
    this.flushChannelIfSpeaking(this.channels.sys);
    this.pumpQueue();

    if (this.inFlight || this.pendingFinals.length > 0) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 8000);
        this.drainResolvers.push(done);
      });
    }

    this.channels.mic.active = false;
    this.channels.sys.active = false;
  }
}
