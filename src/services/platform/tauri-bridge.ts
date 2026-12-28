import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { save } from '@tauri-apps/plugin-dialog';
import { writeTextFile } from '@tauri-apps/plugin-fs';
import { disable as disableAutostart, enable as enableAutostart } from '@tauri-apps/plugin-autostart';
import type { RecordingSession } from '../../types/domain';
import { base64ToUint8Array, uint8ArrayToBase64 } from '../audio/wav-encoder';
import { sanitizeFilename } from '../../utils/time';
import type {
  CapturedKeyframeResult,
  ImportedAudioFileResult,
  PlatformAudioChunkEvent,
  PlatformBridge,
  PlatformHttpResponse,
  PlatformPcmFrameEvent,
} from './platform-bridge';

interface NativeChunkPayload {
  sessionId: string;
  channel?: 'mic' | 'sys' | 'mixed';
  micI16Base64: string;
  sysI16Base64: string;
  sampleRate: number;
  startMs: number;
  endMs: number;
}

interface NativeLevelPayload {
  micLevel: number;
  sysLevel: number;
  durationMs: number;
}

interface NativePcmFramePayload {
  sessionId: string;
  micI16Base64: string;
  sysI16Base64: string;
  timestampMs: number;
}

function decodeI16Base64ToFloat32(b64: string): Float32Array {
  if (!b64) return new Float32Array(0);
  const bytes = base64ToUint8Array(b64);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function createTauriBridge(): PlatformBridge {
  let unlistenChunk: UnlistenFn | null = null;
  let unlistenLevel: UnlistenFn | null = null;
  let unlistenPcm: UnlistenFn | null = null;
  let unlistenStatus: UnlistenFn | null = null;
  let unlistenError: UnlistenFn | null = null;
  let unlistenFatalPressure: UnlistenFn | null = null;
  let unlistenEchoGate: UnlistenFn | null = null;
  let savedOnChunk: ((chunk: PlatformAudioChunkEvent) => void) | null = null;
  let savedOnPcmFrame: ((frame: PlatformPcmFrameEvent) => void) | null = null;
  let activeSnipCancel: (() => void) | null = null;
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

  const cleanupListeners = () => {
    unlistenChunk?.();
    unlistenLevel?.();
    unlistenPcm?.();
    unlistenStatus?.();
    unlistenError?.();
    unlistenFatalPressure?.();
    unlistenEchoGate?.();
    unlistenChunk = null;
    unlistenLevel = null;
    unlistenPcm = null;
    unlistenStatus = null;
    unlistenError = null;
    unlistenFatalPressure = null;
    unlistenEchoGate = null;
    savedOnChunk = null;
    savedOnPcmFrame = null;
  };

  return {
    isDesktop: true,
    platformName: isMac ? 'macos' : 'windows',

    async startCapture(options) {
      cleanupListeners();
      savedOnChunk = options.onChunk;
      savedOnPcmFrame = options.onPcmFrame ?? null;

      try {
        unlistenChunk = await listen<NativeChunkPayload>('vk-audio-chunk', (ev) => {
          options.onChunk({
            sessionId: ev.payload.sessionId,
            channel: ev.payload.channel,
            micSamples: decodeI16Base64ToFloat32(ev.payload.micI16Base64),
            sysSamples: decodeI16Base64ToFloat32(ev.payload.sysI16Base64),
            sampleRate: ev.payload.sampleRate || 16000,
            startMs: ev.payload.startMs,
            endMs: ev.payload.endMs,
          });
        });

        unlistenLevel = await listen<NativeLevelPayload>('vk-audio-levels', (ev) => {
          options.onLevels(ev.payload.micLevel, ev.payload.sysLevel, ev.payload.durationMs);
        });

        if (savedOnPcmFrame) {
          unlistenPcm = await listen<NativePcmFramePayload>('vk-audio-pcm', (ev) => {
            savedOnPcmFrame?.({
              sessionId: ev.payload.sessionId,
              micSamples: decodeI16Base64ToFloat32(ev.payload.micI16Base64),
              sysSamples: decodeI16Base64ToFloat32(ev.payload.sysI16Base64),
              timestampMs: ev.payload.timestampMs,
            });
          });
        }

        unlistenStatus = await listen<string>('vk-audio-status', (ev) => {
          options.onStatus?.(ev.payload);
        });

        unlistenError = await listen<string>('vk-audio-error', (ev) => {
          options.onError?.(ev.payload);
        });

        unlistenFatalPressure = await listen<string>('vk-audio-fatal-pressure', (ev) => {
          options.onFatalPressure?.(ev.payload);
        });

        if (options.onEchoGateChange) {
          unlistenEchoGate = await listen<boolean>('vk-audio-echo-gate', (ev) => {
            options.onEchoGateChange?.(Boolean(ev.payload));
          });
        }

        await invoke('start_audio_capture', {
          sessionId: options.sessionId,
          captureMic: options.captureMic,
          captureSystem: options.captureSystem,
          echoGateEnabled: options.echoGateEnabled ?? options.captureSystem,
          streamPcmEnabled: Boolean(options.streamPcmEnabled),
        });
      } catch (err) {
        cleanupListeners();
        throw err;
      }
    },

    async pauseCapture() {
      await invoke('pause_audio_capture');
    },

    async resumeCapture() {
      await invoke('resume_audio_capture');
    },

    async updateCaptureChannels(captureMic, captureSystem) {
      await invoke('update_capture_channels', {
        captureMic,
        captureSystem,
      });
    },

    async stopCapture() {
      const chunkCb = savedOnChunk;
      try {
        const res = await invoke<{
          wavPath: string;
          wavSizeBytes: number;
          durationMs: number;
          trailingChunks?: NativeChunkPayload[];
        }>('stop_audio_capture');
        if (chunkCb && Array.isArray(res.trailingChunks)) {
          for (const item of res.trailingChunks) {
            chunkCb({
              sessionId: item.sessionId,
              channel: item.channel,
              micSamples: decodeI16Base64ToFloat32(item.micI16Base64),
              sysSamples: decodeI16Base64ToFloat32(item.sysI16Base64),
              sampleRate: item.sampleRate || 16000,
              startMs: item.startMs,
              endMs: item.endMs,
            });
          }
        }
        return {
          wavPath: res.wavPath,
          wavSizeBytes: res.wavSizeBytes,
          durationMs: res.durationMs,
        };
      } finally {
        cleanupListeners();
      }
    },

    async loadSessions() {
      return await invoke<RecordingSession[]>('list_sessions_from_disk');
    },

    async saveSessionData(sessionId, metadataJson, wavBytes) {
      return await invoke<string>('save_session_data', {
        sessionId,
        metadataJson,
        wavBase64: wavBytes ? uint8ArrayToBase64(wavBytes) : null,
      });
    },

    async readSessionLiveQueue(sessionId) {
      return await invoke<Array<{ segmentId: string; translation: string; sourceText?: string }>>(
        'read_session_live_queue',
        { sessionId },
      );
    },

    async readSessionSummary(sessionId) {
      return await invoke<{
        summaryMarkdown: string;
        summaryTemplateId?: string;
        summaryTemplateName?: string;
        summaryMode?: 'audio-multimodal' | 'transcript-text' | 'mcp-agent';
        summaryTargetLanguage?: string;
        updatedAt?: number;
      } | null>('read_session_summary', {
        sessionId,
      });
    },

    async exportSessionWav(sessionId, filename) {
      return await invoke<boolean>('export_session_wav', {
        sessionId,
        suggestedName: sanitizeFilename(filename),
      });
    },

    async importAudioFile(sessionId, filePath) {
      return await invoke<ImportedAudioFileResult | null>('import_audio_file_to_session', {
        sessionId,
        filePath: filePath ?? null,
      });
    },

    async getPlaybackAudioUrl(sessionId, wavPath) {
      if (wavPath) {
        return convertFileSrc(wavPath);
      }
      const root = await invoke<string>('get_data_directory');
      const sep = root.includes('\\') ? '\\' : '/';
      return convertFileSrc(`${root}${sep}sessions${sep}${sessionId}${sep}audio.wav`);
    },

    async readSessionWav16k(sessionId) {
      const b64 = await invoke<string>('read_session_wav_16k_base64', { sessionId });
      return b64 ? base64ToUint8Array(b64) : null;
    },

    async readSessionWav16kStereo(sessionId) {
      const res = await invoke<{
        micI16Base64: string;
        sysI16Base64: string;
        hasStereo: boolean;
      }>('read_session_wav_16k_stereo_base64', { sessionId });
      return {
        micSamples: decodeI16Base64ToFloat32(res.micI16Base64),
        sysSamples: decodeI16Base64ToFloat32(res.sysI16Base64),
        hasStereo: Boolean(res.hasStereo),
      };
    },

    async readSessionWav16kStereoChunk(sessionId, offsetFrames, maxFrames) {
      const res = await invoke<{
        sampleRate: number;
        channels: number;
        totalFrames: number;
        offsetFrames: number;
        frameCount: number;
        eof: boolean;
        micI16Base64: string;
        sysI16Base64: string;
      }>('read_session_wav_chunk_16k_stereo', {
        sessionId,
        offsetFrames,
        maxFrames,
      });
      return {
        sampleRate: res.sampleRate || 16000,
        channels: res.channels || 1,
        totalFrames: res.totalFrames || 0,
        offsetFrames: res.offsetFrames || offsetFrames,
        frameCount: res.frameCount || 0,
        eof: Boolean(res.eof),
        micSamples: decodeI16Base64ToFloat32(res.micI16Base64),
        sysSamples: decodeI16Base64ToFloat32(res.sysI16Base64),
        hasStereo: (res.channels || 1) >= 2,
      };
    },

    async deleteSessionData(sessionId) {
      await invoke('delete_session_data', { sessionId });
    },

    async purgeAllLocalData(options) {
      await invoke('purge_all_local_data', {
        moveAppToTrash: Boolean(options?.moveAppToTrash),
      });
    },

    async saveTemplatesToDisk(templatesJson) {
      await invoke('save_templates_to_disk', { templatesJson });
    },

    async saveLocalSttCommand(command) {
      return await invoke<boolean>('save_local_stt_command', { command });
    },

    async exportTextFile(filename, content, filters) {
      const exportDir = await invoke<string>('get_default_export_directory').catch(() => '');
      const cleanName = sanitizeFilename(filename);
      const sep = isMac ? '/' : '\\';
      const defaultPath = exportDir
        ? `${exportDir.replace(/[\\/]+$/, '')}${sep}${cleanName}`
        : cleanName;
      const target = await save({ defaultPath, filters });
      if (!target) return false;
      await writeTextFile(target, content);
      return true;
    },

    async setAutoStart(enabled) {
      if (enabled) {
        await enableAutostart();
      } else {
        await disableAutostart();
      }
    },

    async setMinimizeToTray(enabled) {
      await invoke('set_minimize_to_tray', { enabled });
    },

    async showMainWindow() {
      await invoke('show_main_window');
    },

    async minimizeMainWindow() {
      await invoke('minimize_main_window');
    },

    async updateGlobalShortcut(shortcut) {
      await invoke('update_global_shortcut', { shortcut });
    },

    async updateCaptureShortcut(shortcut) {
      await invoke('update_capture_shortcut', { shortcut });
    },

    async setOverlayVisible(visible, expanded = false, heightOverride) {
      await invoke('set_overlay_visible', {
        visible,
        expanded,
        heightOverride: heightOverride ?? null,
      });
    },

    async captureScreenKeyframe(sessionId) {
      return await invoke<CapturedKeyframeResult>('capture_screen_keyframe', { sessionId });
    },

    async startInteractiveSnip(sessionId) {
      if (activeSnipCancel) {
        activeSnipCancel();
      }
      const SNIP_TIMEOUT_MS = 120_000;
      return await new Promise<CapturedKeyframeResult | null>((resolve, reject) => {
        let settled = false;
        let unlistenCaptured: (() => void) | undefined;
        let unlistenCancelled: (() => void) | undefined;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;

        const cleanup = () => {
          if (timeoutId !== null) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          unlistenCaptured?.();
          unlistenCancelled?.();
          unlistenCaptured = undefined;
          unlistenCancelled = undefined;
          if (activeSnipCancel === cancelPrevious) {
            activeSnipCancel = null;
          }
        };

        const cancelPrevious = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(null);
        };

        activeSnipCancel = cancelPrevious;

        timeoutId = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          void invoke('cancel_interactive_snip').catch(() => {});
          resolve(null);
        }, SNIP_TIMEOUT_MS);

        void Promise.all([
          listen<CapturedKeyframeResult>('vk-snip-captured', (ev) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(ev.payload);
          }),
          listen('vk-snip-cancelled', () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(null);
          }),
        ])
          .then(([fnCap, fnCancel]) => {
            if (settled) {
              fnCap();
              fnCancel();
              return;
            }
            unlistenCaptured = fnCap;
            unlistenCancelled = fnCancel;
            return invoke('start_interactive_snip', { sessionId });
          })
          .catch((err) => {
            if (settled) return;
            settled = true;
            cleanup();
            void invoke('cancel_interactive_snip').catch(() => {});
            reject(err);
          });
      });
    },

    async readKeyframeBase64(imagePath) {
      return await invoke<string>('read_keyframe_base64', { imagePath });
    },

    async deleteKeyframeFile(imagePath) {
      await invoke('delete_keyframe_file', { imagePath });
    },

    getLocalAssetUrl(filePath) {
      return convertFileSrc(filePath);
    },

    async runLocalStt(params) {
      const text = await invoke<string>('run_local_stt', {
        provider: params.provider,
        wavBase64: uint8ArrayToBase64(params.wavBytes),
        language: params.language,
        model: params.model,
        command: params.command ?? '',
        promptHint: params.promptHint ?? '',
      });
      return { text };
    },

    async proxyHttp(params): Promise<PlatformHttpResponse> {
      return await invoke<PlatformHttpResponse>('proxy_http_request', {
        request: params,
      });
    },

    async getMcpInstallPaths() {
      return await invoke<{ dataDir: string; defaultMcpEntry: string }>('get_mcp_install_paths');
    },

    async listLocalWhisperModels() {
      return await invoke<string[]>('list_local_whisper_models');
    },

    async getLocalWhisperStatus() {
      return await invoke<{
        installed: boolean;
        binaryReady: boolean;
        modelReady: boolean;
        models: string[];
        installDir: string;
      }>('get_local_whisper_status');
    },

    async installLocalWhisper(onProgress) {
      let unlisten: UnlistenFn | null = null;
      if (onProgress) {
        unlisten = await listen<{ stage: string; percent: number; message: string }>(
          'vk-whisper-install-progress',
          (ev) => onProgress(ev.payload),
        );
      }
      try {
        return await invoke<{
          installed: boolean;
          binaryReady: boolean;
          modelReady: boolean;
          models: string[];
          installDir: string;
        }>('install_local_whisper');
      } finally {
        unlisten?.();
      }
    },

    async uninstallLocalWhisper() {
      return await invoke<{
        installed: boolean;
        binaryReady: boolean;
        modelReady: boolean;
        models: string[];
        installDir: string;
      }>('uninstall_local_whisper');
    },

    async openExternalUrl(url) {
      await invoke('open_external_url', { url });
    },

    async writeLogs(entries) {
      if (!entries.length) return;
      try {
        await invoke('write_log_entries', { entries });
      } catch {
        // 静默忽略日志通道错误，防止递归异常
      }
    },
  };
}
