import type * as SpeechSdkNamespace from 'microsoft-cognitiveservices-speech-sdk';
import {
  AZURE_AUTO_DETECT_CANDIDATES,
  getLanguageOption,
  normalizeLanguageCode,
} from '../../config/languages';
import type {
  SourceLanguageCode,
  SttProviderConfig,
  SupportedLanguageCode,
} from '../../types/domain';
import { computeRms } from '../audio/wav-encoder';
import type { PlatformBridge } from '../platform/platform-bridge';
import { fetchAzureSpeechToken, resolveAzureStreamingTarget } from './azure';

type SpeechSdkType = typeof SpeechSdkNamespace;

export interface AzureStreamCallbacks {
  onInterim: (channel: 'mic' | 'sys', text: string, speakerId?: string) => void;
  onFinal: (
    channel: 'mic' | 'sys',
    text: string,
    startMs: number,
    endMs: number,
    speakerId?: string,
    detectedLanguage?: SupportedLanguageCode,
  ) => void;
  onStatus?: (message: string) => void;
  onFallback?: (channel: 'mic' | 'sys', reason: string) => void;
}

interface AzureStreamOptions {
  providerId: 'azure-china' | 'azure-global';
  config: SttProviderConfig;
  language: SourceLanguageCode;
  glossaryPhrases?: string[];
  captureMic: boolean;
  captureSystem: boolean;
  echoGateEnabled: boolean;
  bridge: PlatformBridge;
  callbacks: AzureStreamCallbacks;
}

interface SpeechWindow extends Window {
  SpeechSDK?: SpeechSdkType;
}

async function loadBrowserSpeechSdk(): Promise<SpeechSdkType> {
  await import('microsoft-cognitiveservices-speech-sdk/distrib/browser/microsoft.cognitiveservices.speech.sdk.bundle-min.js');
  const sdk = (typeof window !== 'undefined' ? (window as SpeechWindow).SpeechSDK : undefined);
  if (!sdk) {
    throw new Error('未能加载 Azure Speech SDK 浏览器运行包');
  }
  return sdk;
}

function float32ToInt16ArrayBuffer(samples: Float32Array): ArrayBuffer {
  const buf = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
  }
  return buf;
}

function createSilenceArrayBuffer(sampleCount: number): ArrayBuffer {
  return new ArrayBuffer(sampleCount * 2);
}

type TrackHandle = {
  channel: 'mic' | 'sys';
  pushStream: SpeechSdkNamespace.PushAudioInputStream;
  recognizer: SpeechSdkNamespace.SpeechRecognizer;
  speechConfig: SpeechSdkNamespace.SpeechConfig;
  active: boolean;
};

/**
 * Azure 双轨真流式 STT 会话：
 * - 麦克风轨：SpeechRecognizer 逐字实时识别（我方）
 * - 系统音轨：SpeechRecognizer 逐字实时识别（对方）
 */
export class AzureDualStreamSession {
  private readonly options: AzureStreamOptions;
  private sdk: SpeechSdkType | null = null;
  private tracks: Partial<Record<'mic' | 'sys', TrackHandle>> = {};
  private paused = false;
  private stopped = false;
  private tokenRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private lastSysRms = 0;
  private lastTimestampMs = 0;
  private cachedTarget: { region: string; wssHost: string; isStandardCloudHost: boolean } | null = null;
  private cachedKey = '';
  private cachedAuthToken: string | null = null;
  private cachedAzureLang = 'auto';

  constructor(options: AzureStreamOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    const key = this.options.config.apiKey.trim();
    if (!key) {
      throw new Error('缺少 Azure API Key');
    }

    const sdk = await loadBrowserSpeechSdk();
    this.sdk = sdk;

    let authToken: string | null = null;
    try {
      authToken = await fetchAzureSpeechToken(
        this.options.providerId,
        this.options.config,
        this.options.bridge,
      );
    } catch {
      authToken = null;
    }

    const target = resolveAzureStreamingTarget(
      this.options.providerId,
      this.options.config.region,
      this.options.config.endpoint,
    );
    const isAutoLang = this.options.language === 'auto';
    const azureLang = isAutoLang ? 'auto' : getLanguageOption(this.options.language).azureCode;
    this.cachedTarget = target;
    this.cachedKey = key;
    this.cachedAuthToken = authToken;
    this.cachedAzureLang = azureLang;

    try {
      if (this.options.captureMic) {
        await this.startMicTrack(sdk, target, key, authToken, azureLang);
      }
      if (this.options.captureSystem) {
        await this.startSystemRecognizer(sdk, target, key, authToken, azureLang);
      }
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }

    if (authToken) {
      this.tokenRefreshTimer = setInterval(() => {
        if (this.stopped) return;
        void fetchAzureSpeechToken(
          this.options.providerId,
          this.options.config,
          this.options.bridge,
        )
          .then((fresh) => {
            this.cachedAuthToken = fresh;
            for (const track of Object.values(this.tracks)) {
              if (track && track.active) {
                track.speechConfig.authorizationToken = fresh;
                (track.recognizer as unknown as { authorizationToken?: string }).authorizationToken = fresh;
              }
            }
          })
          .catch(() => {});
      }, 8 * 60 * 1000);
    }
  }

  private buildSpeechConfig(
    sdk: SpeechSdkType,
    target: { region: string; wssHost: string; isStandardCloudHost: boolean },
    key: string,
    authToken: string | null,
    azureLang: string,
  ): SpeechSdkNamespace.SpeechConfig {
    let cfg: SpeechSdkNamespace.SpeechConfig;
    if (target.isStandardCloudHost) {
      cfg = authToken
        ? sdk.SpeechConfig.fromAuthorizationToken(authToken, target.region)
        : sdk.SpeechConfig.fromSubscription(key, target.region);
    } else {
      cfg = authToken
        ? sdk.SpeechConfig.fromHost(new URL(target.wssHost))
        : sdk.SpeechConfig.fromHost(new URL(target.wssHost), key);
      if (authToken) {
        cfg.authorizationToken = authToken;
      }
    }
    if (azureLang === 'auto') {
      cfg.setProperty(sdk.PropertyId.SpeechServiceConnection_LanguageIdMode, 'Continuous');
    } else {
      cfg.speechRecognitionLanguage = azureLang;
    }
    cfg.setProperty(sdk.PropertyId.SpeechServiceConnection_InitialSilenceTimeoutMs, '60000');
    cfg.setProperty(sdk.PropertyId.SpeechServiceConnection_EndSilenceTimeoutMs, '650');
    return cfg;
  }

  private applyPhraseList(
    sdk: SpeechSdkType,
    recognizer: SpeechSdkNamespace.SpeechRecognizer,
  ): void {
    const phrases = this.options.glossaryPhrases;
    if (!phrases || phrases.length === 0) return;
    try {
      const phraseList = sdk.PhraseListGrammar?.fromRecognizer(recognizer);
      if (!phraseList) return;
      for (const phrase of phrases.slice(0, 80)) {
        const clean = phrase.trim();
        if (clean) {
          phraseList.addPhrase(clean);
        }
      }
    } catch {
      // 个别区域/环境若不支持 PhraseListGrammar，静默回退不影响正常识别
    }
  }

  private createSpeechRecognizer(
    sdk: SpeechSdkType,
    speechConfig: SpeechSdkNamespace.SpeechConfig,
    audioConfig: SpeechSdkNamespace.AudioConfig,
    azureLang: string,
  ): SpeechSdkNamespace.SpeechRecognizer {
    const recognizer =
      azureLang === 'auto'
        ? sdk.SpeechRecognizer.FromConfig(
            speechConfig,
            sdk.AutoDetectSourceLanguageConfig.fromLanguages(AZURE_AUTO_DETECT_CANDIDATES),
            audioConfig,
          )
        : new sdk.SpeechRecognizer(speechConfig, audioConfig);
    this.applyPhraseList(sdk, recognizer);
    return recognizer;
  }

  private extractDetectedLanguage(
    sdk: SpeechSdkType,
    result: SpeechSdkNamespace.SpeechRecognitionResult,
    azureLang: string,
  ): SupportedLanguageCode | undefined {
    if (azureLang !== 'auto') return undefined;
    try {
      const detected = sdk.AutoDetectSourceLanguageResult.fromResult(result)?.language;
      if (detected) {
        return normalizeLanguageCode(detected);
      }
    } catch {
      // ignore SDK property absence
    }
    return undefined;
  }

  private async startMicTrack(
    sdk: SpeechSdkType,
    target: { region: string; wssHost: string; isStandardCloudHost: boolean },
    key: string,
    authToken: string | null,
    azureLang: string,
  ): Promise<void> {
    const speechConfig = this.buildSpeechConfig(sdk, target, key, authToken, azureLang);
    const format = sdk.AudioStreamFormat.getWaveFormatPCM(16000, 16, 1);
    const pushStream = sdk.AudioInputStream.createPushStream(format);
    const audioConfig = sdk.AudioConfig.fromStreamInput(pushStream);
    const recognizer = this.createSpeechRecognizer(sdk, speechConfig, audioConfig, azureLang);

    const handle: TrackHandle = {
      channel: 'mic',
      pushStream,
      recognizer,
      speechConfig,
      active: true,
    };
    this.tracks.mic = handle;

    recognizer.recognizing = (_s, ev) => {
      if (this.stopped || !handle.active) return;
      const text = ev.result?.text?.trim() ?? '';
      if (text) {
        this.options.callbacks.onInterim('mic', text);
      }
    };

    recognizer.recognized = (_s, ev) => {
      if (this.stopped || !handle.active) return;
      if (ev.result?.reason === sdk.ResultReason.RecognizedSpeech) {
        const text = ev.result.text?.trim() ?? '';
        if (text) {
          const offsetMs = Math.round((ev.result.offset ?? 0) / 10_000);
          const durMs = Math.max(400, Math.round((ev.result.duration ?? 0) / 10_000));
          const endMs = this.lastTimestampMs > 0 ? this.lastTimestampMs : offsetMs + durMs;
          const startMs = Math.max(0, endMs - durMs);
          const detectedLang = this.extractDetectedLanguage(sdk, ev.result, azureLang);
          this.options.callbacks.onFinal('mic', text, startMs, endMs, undefined, detectedLang);
        } else {
          this.options.callbacks.onInterim('mic', '');
        }
      } else {
        this.options.callbacks.onInterim('mic', '');
      }
    };

    recognizer.canceled = (_s, ev) => {
      if (this.stopped || !handle.active) return;
      if (ev.reason === sdk.CancellationReason.Error) {
        handle.active = false;
        try {
          pushStream.close();
          recognizer.close();
        } catch {
          // ignore
        }
        this.options.callbacks.onFallback?.(
          'mic',
          ev.errorDetails || 'Azure 麦克风流式连接中断，已切换为切片识别',
        );
      }
    };

    await new Promise<void>((resolve, reject) => {
      recognizer.startContinuousRecognitionAsync(
        () => {
          if (this.stopped) {
            handle.active = false;
            delete this.tracks.mic;
            try {
              pushStream.close();
              recognizer.stopContinuousRecognitionAsync(
                () => recognizer.close(),
                () => recognizer.close(),
              );
            } catch {
              // ignore
            }
          }
          resolve();
        },
        (err) => {
          handle.active = false;
          try {
            pushStream.close();
            recognizer.close();
          } catch {
            // ignore
          }
          delete this.tracks.mic;
          reject(new Error(typeof err === 'string' ? err : String(err)));
        },
      );
    });
  }

  private async startSystemRecognizer(
    sdk: SpeechSdkType,
    target: { region: string; wssHost: string; isStandardCloudHost: boolean },
    key: string,
    authToken: string | null,
    azureLang: string,
  ): Promise<void> {
    const speechConfig = this.buildSpeechConfig(sdk, target, key, authToken, azureLang);
    const format = sdk.AudioStreamFormat.getWaveFormatPCM(16000, 16, 1);
    const pushStream = sdk.AudioInputStream.createPushStream(format);
    const audioConfig = sdk.AudioConfig.fromStreamInput(pushStream);
    const recognizer = this.createSpeechRecognizer(sdk, speechConfig, audioConfig, azureLang);

    const handle: TrackHandle = {
      channel: 'sys',
      pushStream,
      recognizer,
      speechConfig,
      active: true,
    };
    this.tracks.sys = handle;

    recognizer.recognizing = (_s, ev) => {
      if (this.stopped || !handle.active) return;
      const text = ev.result?.text?.trim() ?? '';
      if (text) {
        this.options.callbacks.onInterim('sys', text);
      }
    };

    recognizer.recognized = (_s, ev) => {
      if (this.stopped || !handle.active) return;
      if (ev.result?.reason === sdk.ResultReason.RecognizedSpeech) {
        const text = ev.result.text?.trim() ?? '';
        if (text) {
          const offsetMs = Math.round((ev.result.offset ?? 0) / 10_000);
          const durMs = Math.max(400, Math.round((ev.result.duration ?? 0) / 10_000));
          const endMs = this.lastTimestampMs > 0 ? this.lastTimestampMs : offsetMs + durMs;
          const startMs = Math.max(0, endMs - durMs);
          const detectedLang = this.extractDetectedLanguage(sdk, ev.result, azureLang);
          this.options.callbacks.onFinal('sys', text, startMs, endMs, undefined, detectedLang);
        } else {
          this.options.callbacks.onInterim('sys', '');
        }
      } else {
        this.options.callbacks.onInterim('sys', '');
      }
    };

    recognizer.canceled = (_s, ev) => {
      if (this.stopped || !handle.active) return;
      if (ev.reason === sdk.CancellationReason.Error) {
        handle.active = false;
        try {
          pushStream.close();
          recognizer.close();
        } catch {
          // ignore
        }
        this.options.callbacks.onFallback?.(
          'sys',
          ev.errorDetails || 'Azure 系统音流式连接中断，已切换为切片识别',
        );
      }
    };

    await new Promise<void>((resolve, reject) => {
      recognizer.startContinuousRecognitionAsync(
        () => {
          if (this.stopped) {
            handle.active = false;
            delete this.tracks.sys;
            try {
              pushStream.close();
              recognizer.stopContinuousRecognitionAsync(
                () => recognizer.close(),
                () => recognizer.close(),
              );
            } catch {
              // ignore
            }
          }
          resolve();
        },
        (err) => {
          handle.active = false;
          try {
            pushStream.close();
            recognizer.close();
          } catch {
            // ignore
          }
          delete this.tracks.sys;
          reject(new Error(typeof err === 'string' ? err : String(err)));
        },
      );
    });
  }

  setEchoGateEnabled(enabled: boolean): void {
    this.options.echoGateEnabled = enabled;
    if (!enabled) {
      this.lastSysRms = 0;
    }
  }

  private async closeTrack(channel: 'mic' | 'sys'): Promise<void> {
    const track = this.tracks[channel];
    if (!track) return;
    track.active = false;
    delete this.tracks[channel];
    this.options.callbacks.onInterim(channel, '');
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try {
          track.recognizer.close();
        } catch {
          // ignore
        }
        resolve();
      };
      const timer = setTimeout(finish, 1500);
      try {
        track.pushStream.close();
      } catch {
        // ignore
      }
      const onDone = () => {
        clearTimeout(timer);
        finish();
      };
      track.recognizer.stopContinuousRecognitionAsync(onDone, onDone);
    });
  }

  async setCaptureChannels(captureMic: boolean, captureSystem: boolean): Promise<void> {
    if (this.stopped) return;
    this.options.captureMic = captureMic;
    this.options.captureSystem = captureSystem;

    if (!captureMic && this.tracks.mic) {
      await this.closeTrack('mic');
    }
    if (!captureSystem && this.tracks.sys) {
      this.lastSysRms = 0;
      await this.closeTrack('sys');
    }
    if (this.stopped) return;
    if (this.sdk && this.cachedTarget) {
      if (captureMic && !this.tracks.mic?.active) {
        await this.startMicTrack(
          this.sdk,
          this.cachedTarget,
          this.cachedKey,
          this.cachedAuthToken,
          this.cachedAzureLang,
        ).catch(() => {
          // 轨启动失败时交由 VAD 切片识别自动兜底
        });
      }
      if (this.stopped) return;
      if (captureSystem && !this.tracks.sys?.active) {
        await this.startSystemRecognizer(
          this.sdk,
          this.cachedTarget,
          this.cachedKey,
          this.cachedAuthToken,
          this.cachedAzureLang,
        ).catch(() => {
          // 轨启动失败时交由 VAD 切片识别自动兜底
        });
      }
    }
  }

  pushPcm(micSamples: Float32Array, sysSamples: Float32Array, timestampMs: number): void {
    if (this.stopped || this.paused) return;
    this.lastTimestampMs = timestampMs;

    const sysTrack = this.tracks.sys;
    const micTrack = this.tracks.mic;

    if (sysSamples.length > 0) {
      this.lastSysRms = this.lastSysRms * 0.65 + computeRms(sysSamples) * 0.35;
      if (sysTrack?.active) {
        sysTrack.pushStream.write(float32ToInt16ArrayBuffer(sysSamples));
      }
    } else {
      this.lastSysRms *= 0.85;
      // 防止 Windows WASAPI Loopback 静音期或未共享系统音时 sys WebSocket 因无帧输入触发 1007 超时断连
      if (sysTrack?.active && micSamples.length > 0) {
        sysTrack.pushStream.write(createSilenceArrayBuffer(micSamples.length));
      }
    }

    if (micSamples.length > 0) {
      if (micTrack?.active) {
        const micRms = computeRms(micSamples);
        const bleedMasked =
          this.options.echoGateEnabled &&
          this.lastSysRms > 0.015 &&
          micRms < this.lastSysRms * 0.45;
        micTrack.pushStream.write(
          bleedMasked
            ? createSilenceArrayBuffer(micSamples.length)
            : float32ToInt16ArrayBuffer(micSamples),
        );
      }
    } else if (micTrack?.active && sysSamples.length > 0) {
      micTrack.pushStream.write(createSilenceArrayBuffer(sysSamples.length));
    }
  }

  pause(): void {
    this.paused = true;
    this.options.callbacks.onInterim('mic', '');
    this.options.callbacks.onInterim('sys', '');
  }

  resume(): void {
    this.paused = false;
  }

  isTrackActive(channel: 'mic' | 'sys'): boolean {
    return Boolean(!this.stopped && this.tracks[channel]?.active);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.tokenRefreshTimer) {
      clearInterval(this.tokenRefreshTimer);
      this.tokenRefreshTimer = null;
    }

    const entries = Object.values(this.tracks).filter((t): t is TrackHandle => Boolean(t));
    this.tracks = {};

    await Promise.all(
      entries.map(
        (track) =>
          new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              try {
                track.recognizer.close();
              } catch {
                // ignore
              }
              resolve();
            };
            const timer = setTimeout(finish, 2500);
            try {
              track.pushStream.close();
            } catch {
              // ignore
            }
            const onDone = () => {
              clearTimeout(timer);
              finish();
            };
            track.recognizer.stopContinuousRecognitionAsync(onDone, onDone);
          }),
      ),
    );
    void this.sdk;
  }
}
