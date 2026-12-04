import type { RecordingSession } from '../../types/domain';
import { encodeStereoWav } from '../audio/wav-encoder';

export interface PlatformAudioChunkEvent {
  sessionId: string;
  channel?: 'mic' | 'sys' | 'mixed';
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
  loadSessions: () => Promise<RecordingSession[]>;
  saveSessionData: (sessionId: string, metadataJson: string, wavBytes?: Uint8Array) => Promise<string | undefined>;
  readSessionLiveQueue: (sessionId: string) => Promise<Array<{ segmentId: string; translation: string }>>;
  readSessionSummary: (sessionId: string) => Promise<{ summaryMarkdown: string; summaryTemplateId?: string } | null>;
  exportWavFile: (filename: string, wavBytes: Uint8Array) => Promise<boolean>;
  exportSessionWav: (sessionId: string, filename: string, wavPath?: string) => Promise<boolean>;
  getPlaybackAudioUrl: (sessionId: string, wavPath?: string) => Promise<string | null>;
  readSessionWav16k: (sessionId: string) => Promise<Uint8Array | null>;
  deleteSessionData: (sessionId: string) => Promise<void>;
  saveTemplatesToDisk: (templatesJson: string) => Promise<void>;
  saveLocalSttCommand: (command: string) => Promise<boolean>;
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

const DB_NAME = 'voice-kitchen-db';
const DB_VERSION = 2;
const STORE_WAV_BLOBS = 'wav-blobs';
const STORE_WAV_CHUNKS = 'wav-chunks';
const STORE_SESSIONS = 'sessions';

async function openDb(): Promise<IDBDatabase> {
  return await new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_WAV_BLOBS)) {
        db.createObjectStore(STORE_WAV_BLOBS);
      }
      if (!db.objectStoreNames.contains(STORE_WAV_CHUNKS)) {
        db.createObjectStore(STORE_WAV_CHUNKS, { keyPath: ['sessionId', 'seq'] });
      }
      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        db.createObjectStore(STORE_SESSIONS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveSessionMetaToBrowserDb(session: RecordingSession): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readwrite');
    tx.objectStore(STORE_SESSIONS).put(session);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadAllSessionsFromBrowserDb(): Promise<RecordingSession[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readonly');
    const req = tx.objectStore(STORE_SESSIONS).getAll();
    req.onsuccess = () => {
      const rows = (req.result as RecordingSession[] | undefined) ?? [];
      resolve(rows.sort((a, b) => b.createdAt - a.createdAt));
    };
    req.onerror = () => reject(req.error);
  });
}

export async function deleteSessionMetaFromBrowserDb(sessionId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readwrite');
    tx.objectStore(STORE_SESSIONS).delete(sessionId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function putWavChunkToBrowserDb(
  sessionId: string,
  seq: number,
  pcmBytes: Uint8Array,
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_WAV_CHUNKS, 'readwrite');
    tx.objectStore(STORE_WAV_CHUNKS).put({
      sessionId,
      seq,
      blob: new Blob([new Uint8Array(pcmBytes).buffer]),
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadAndClearWavChunksFromBrowserDb(sessionId: string): Promise<Blob[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openDb();
  const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]);
  const blobs = await new Promise<Blob[]>((resolve, reject) => {
    const tx = db.transaction(STORE_WAV_CHUNKS, 'readwrite');
    const store = tx.objectStore(STORE_WAV_CHUNKS);
    const req = store.getAll(range);
    req.onsuccess = () => {
      const rows = ((req.result as Array<{ seq: number; blob: Blob }>) ?? []).sort(
        (a, b) => a.seq - b.seq,
      );
      store.delete(range);
      resolve(rows.map((r) => r.blob));
    };
    req.onerror = () => reject(req.error);
  });
  return blobs;
}

export async function saveWavBlobToBrowserDb(sessionId: string, wav: Blob | Uint8Array): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_WAV_BLOBS, 'readwrite');
    tx.objectStore(STORE_WAV_BLOBS).put(wav, sessionId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadWavBlobFromBrowserDb(sessionId: string): Promise<Blob | null> {
  if (typeof indexedDB === 'undefined') return null;
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_WAV_BLOBS, 'readonly');
    const req = tx.objectStore(STORE_WAV_BLOBS).get(sessionId);
    req.onsuccess = () => {
      const val = req.result as Blob | Uint8Array | undefined;
      if (!val) {
        resolve(null);
      } else if (val instanceof Blob) {
        resolve(val);
      } else {
        resolve(new Blob([new Uint8Array(val).buffer], { type: 'audio/wav' }));
      }
    };
    req.onerror = () => reject(req.error);
  });
}

export async function loadWavFromBrowserDb(sessionId: string): Promise<Uint8Array | null> {
  const blob = await loadWavBlobFromBrowserDb(sessionId);
  if (!blob) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

export async function deleteWavFromBrowserDb(sessionId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_WAV_BLOBS, 'readwrite');
    tx.objectStore(STORE_WAV_BLOBS).delete(sessionId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function triggerBrowserDownload(
  filename: string,
  data: Blob | Uint8Array | string,
  mimeType: string,
): boolean {
  const blob =
    data instanceof Blob
      ? data
      : new Blob([typeof data === 'string' ? data : new Uint8Array(data).buffer], { type: mimeType });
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
