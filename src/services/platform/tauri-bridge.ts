import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { disable as disableAutostart, enable as enableAutostart } from '@tauri-apps/plugin-autostart';
import { base64ToUint8Array, uint8ArrayToBase64 } from '../audio/wav-encoder';
import {
  createPlaceholderWav,
  type PlatformBridge,
  type PlatformHttpResponse,
} from './platform-bridge';

interface NativeChunkPayload {
  sessionId: string;
  micBase64: string;
  sysBase64: string;
  sampleRate: number;
  startMs: number;
  endMs: number;
}

interface NativeLevelPayload {
  micLevel: number;
  sysLevel: number;
  durationMs: number;
}

function decodeF32Base64(b64: string): Float32Array {
  if (!b64) return new Float32Array(0);
  const bytes = base64ToUint8Array(b64);
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
}

export function createTauriBridge(): PlatformBridge {
  let unlistenChunk: UnlistenFn | null = null;
  let unlistenLevel: UnlistenFn | null = null;
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

  return {
    isDesktop: true,
    platformName: isMac ? 'macos' : 'windows',

    async startCapture(options) {
      unlistenChunk?.();
      unlistenLevel?.();

      unlistenChunk = await listen<NativeChunkPayload>('vk-audio-chunk', (ev) => {
        options.onChunk({
          sessionId: ev.payload.sessionId,
          micSamples: decodeF32Base64(ev.payload.micBase64),
          sysSamples: decodeF32Base64(ev.payload.sysBase64),
          sampleRate: ev.payload.sampleRate,
          startMs: ev.payload.startMs,
          endMs: ev.payload.endMs,
        });
      });

      unlistenLevel = await listen<NativeLevelPayload>('vk-audio-levels', (ev) => {
        options.onLevels(ev.payload.micLevel, ev.payload.sysLevel, ev.payload.durationMs);
      });

      await invoke('start_audio_capture', {
        sessionId: options.sessionId,
        captureMic: options.captureMic,
        captureSystem: options.captureSystem,
      });
    },

    async pauseCapture() {
      await invoke('pause_audio_capture');
    },

    async resumeCapture() {
      await invoke('resume_audio_capture');
    },

    async stopCapture() {
      unlistenChunk?.();
      unlistenLevel?.();
      unlistenChunk = null;
      unlistenLevel = null;

      const res = await invoke<{ wavPath: string; wavBase64?: string; durationMs: number }>('stop_audio_capture');
      const wavBytes = res.wavBase64 ? base64ToUint8Array(res.wavBase64) : createPlaceholderWav();
      return {
        wavBytes,
        wavPath: res.wavPath,
        durationMs: res.durationMs,
      };
    },

    async saveSessionData(sessionId, metadataJson, wavBytes) {
      return await invoke<string>('save_session_data', {
        sessionId,
        metadataJson,
        wavBase64: wavBytes ? uint8ArrayToBase64(wavBytes) : null,
      });
    },

    async readSessionLiveQueue(sessionId) {
      return await invoke<Array<{ segmentId: string; translation: string }>>('read_session_live_queue', {
        sessionId,
      });
    },

    async exportWavFile(filename, wavBytes) {
      const target = await save({
        defaultPath: filename.endsWith('.wav') ? filename : `${filename}.wav`,
        filters: [{ name: '无损 WAV 音频', extensions: ['wav'] }],
      });
      if (!target) return false;
      await writeFile(target, wavBytes);
      return true;
    },

    async exportBinaryFile(filename, bytes, filters) {
      const target = await save({ defaultPath: filename, filters });
      if (!target) return false;
      await writeFile(target, bytes);
      return true;
    },

    async exportTextFile(filename, content, filters) {
      const target = await save({ defaultPath: filename, filters });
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

    async updateGlobalShortcut(shortcut) {
      await invoke('update_global_shortcut', { shortcut });
    },

    async setOverlayVisible(visible, expanded = false) {
      await invoke('set_overlay_visible', { visible, expanded });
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

    async getDataDirectory() {
      return await invoke<string>('get_data_directory');
    },
  };
}
