import { encodeStereoWav } from '../audio/wav-encoder';

export interface PlatformAudioChunkEvent {
  sessionId: string;
  micSamples: Float32Array;
  sysSamples: Float32Array;
  sampleRate: number;
  startMs: number;
  endMs: number;
}

export interface PlatformHttpResponse {
  ok: boolean;
  status: number;
  bodyText: string;
}

export interface PlatformBridge {
  isDesktop: boolean;
  platformName: 'windows' | 'macos' | 'web';
  startCapture: (options: {
    sessionId: string;
    captureMic: boolean;
    captureSystem: boolean;
    onChunk: (chunk: PlatformAudioChunkEvent) => void;
    onLevels: (micLevel: number, sysLevel: number, durationMs: number) => void;
  }) => Promise<void>;
  pauseCapture: () => Promise<void>;
  resumeCapture: () => Promise<void>;
  stopCapture: () => Promise<{ wavBytes?: Uint8Array; wavPath?: string; wavSizeBytes?: number; durationMs: number }>;
  saveSessionData: (sessionId: string, metadataJson: string, wavBytes?: Uint8Array) => Promise<string | undefined>;
  readSessionLiveQueue: (sessionId: string) => Promise<Array<{ segmentId: string; translation: string }>>;
  readSessionSummary: (sessionId: string) => Promise<{ summaryMarkdown: string; summaryTemplateId?: string } | null>;
  exportWavFile: (filename: string, wavBytes: Uint8Array) => Promise<boolean>;
  exportSessionWav: (sessionId: string, filename: string, wavPath?: string) => Promise<boolean>;
  getPlaybackAudioUrl: (sessionId: string, wavPath?: string) => Promise<string | null>;
  readSessionWav16k: (sessionId: string) => Promise<Uint8Array | null>;
  deleteSessionData: (sessionId: string) => Promise<void>;
  saveTemplatesToDisk: (templatesJson: string) => Promise<void>;
  saveLocalSttCommand: (command: string) => Promise<void>;
  exportBinaryFile: (filename: string, bytes: Uint8Array, filters: Array<{ name: string; extensions: string[] }>) => Promise<boolean>;
  exportTextFile: (filename: string, content: string, filters: Array<{ name: string; extensions: string[] }>) => Promise<boolean>;
  setAutoStart: (enabled: boolean) => Promise<void>;
  setMinimizeToTray: (enabled: boolean) => Promise<void>;
  updateGlobalShortcut: (shortcut: string) => Promise<void>;
  setOverlayVisible: (visible: boolean, expanded?: boolean) => Promise<void>;
  runLocalStt: (params: {
    provider: 'local-whisper' | 'faster-whisper' | 'local-command';
    wavBytes: Uint8Array;
    language: string;
    model: string;
    command?: string;
    promptHint?: string;
  }) => Promise<{ text: string }>;
  proxyHttp: (params: {
    url: string;
    method: string;
    headers: Record<string, string>;
    bodyBase64?: string;
    bodyText?: string;
    multipart?: {
      fieldName: string;
      filename: string;
      mimeType: string;
      fileBase64: string;
      extraFields: Record<string, string>;
    };
  }) => Promise<PlatformHttpResponse>;
  getDataDirectory: () => Promise<string>;
}

export function isTauriEnvironment(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * 内存级 IndexedDB / Blob 辅助工具（Web 端持久化和导出）
 */
const DB_NAME = 'voice-kitchen-db';
const STORE_NAME = 'wav-blobs';

async function openDb(): Promise<IDBDatabase> {
  return await new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveWavToBrowserDb(sessionId: string, wavBytes: Uint8Array): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(wavBytes, sessionId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadWavFromBrowserDb(sessionId: string): Promise<Uint8Array | null> {
  if (typeof indexedDB === 'undefined') return null;
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(sessionId);
    req.onsuccess = () => resolve((req.result as Uint8Array | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteWavFromBrowserDb(sessionId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(sessionId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function triggerBrowserDownload(filename: string, data: Uint8Array | string, mimeType: string): boolean {
  const payload =
    typeof data === 'string'
      ? data
      : new Uint8Array(data).buffer;
  const blob = new Blob([payload], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

export function createPlaceholderWav(): Uint8Array {
  return encodeStereoWav(new Float32Array(480), new Float32Array(480), 48000);
}
