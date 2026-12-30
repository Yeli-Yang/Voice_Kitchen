import type { RecordingSession } from '../../types/domain';
import { buildStereoWavHeader, encodeStereoWav } from '../audio/wav-encoder';

export interface PlatformAudioChunkEvent {
  sessionId: string;
  channel?: 'mic' | 'sys' | 'mixed';
  micSamples: Float32Array;
  sysSamples: Float32Array;
  sampleRate: number;
  startMs: number;
  endMs: number;
}

export interface PlatformPcmFrameEvent {
  sessionId: string;
  micSamples: Float32Array;
  sysSamples: Float32Array;
  timestampMs: number;
}

export interface PlatformHttpResponse {
  ok: boolean;
  status: number;
  bodyText: string;
}

export interface PlatformLogEntry {
  ts: string;
  level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
  module: string;
  event?: string;
  msg: string;
  sessionId?: string;
  data?: Record<string, unknown>;
}

export interface CapturedKeyframeResult {
  imagePath: string;
  base64DataUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface ImportedAudioFileResult {
  wavPath?: string;
  wavSizeBytes: number;
  durationMs: number;
  channels: number;
  fileName: string;
}

export interface SessionWavStereoChunk {
  sampleRate: number;
  channels: number;
  totalFrames: number;
  offsetFrames: number;
  frameCount: number;
  eof: boolean;
  micSamples: Float32Array;
  sysSamples: Float32Array;
  hasStereo: boolean;
}

export interface PlatformBridge {
  isDesktop: boolean;
  platformName: 'windows' | 'macos' | 'web';
  startCapture: (options: {
    sessionId: string;
    captureMic: boolean;
    captureSystem: boolean;
    echoGateEnabled?: boolean;
    streamPcmEnabled?: boolean;
    onEchoGateChange?: (enabled: boolean) => void;
    onChunk: (chunk: PlatformAudioChunkEvent) => void;
    onPcmFrame?: (frame: PlatformPcmFrameEvent) => void;
    onLevels: (micLevel: number, sysLevel: number, durationMs: number) => void;
    onStatus?: (message: string) => void;
    onError?: (message: string) => void;
    onFatalPressure?: (message: string) => void;
  }) => Promise<void>;
  pauseCapture: () => Promise<void>;
  resumeCapture: () => Promise<void>;
  updateCaptureChannels?: (captureMic: boolean, captureSystem: boolean) => Promise<void>;
  stopCapture: () => Promise<{ wavBytes?: Uint8Array; wavPath?: string; wavSizeBytes?: number; durationMs: number }>;
  loadSessions: () => Promise<RecordingSession[]>;
  saveSessionData: (sessionId: string, metadataJson: string, wavBytes?: Uint8Array) => Promise<string | undefined>;
  readSessionLiveQueue: (
    sessionId: string,
  ) => Promise<Array<{ segmentId: string; translation: string; sourceText?: string }>>;
  readSessionSummary: (sessionId: string) => Promise<{
    summaryMarkdown: string;
    summaryTemplateId?: string;
    summaryTemplateName?: string;
    summaryMode?: 'audio-multimodal' | 'transcript-text' | 'mcp-agent';
    summaryTargetLanguage?: string;
    updatedAt?: number;
  } | null>;
  exportSessionWav: (sessionId: string, filename: string, wavPath?: string) => Promise<boolean>;
  importAudioFile?: (sessionId: string, filePath?: string) => Promise<ImportedAudioFileResult | null>;
  getPlaybackAudioUrl: (sessionId: string, wavPath?: string) => Promise<string | null>;
  readSessionWav16k: (sessionId: string) => Promise<Uint8Array | null>;
  readSessionWavBlob?: (sessionId: string) => Promise<Blob | null>;
  readSessionWav16kStereo: (
    sessionId: string,
  ) => Promise<{ micSamples: Float32Array; sysSamples: Float32Array; hasStereo: boolean } | null>;
  readSessionWav16kStereoChunk?: (
    sessionId: string,
    offsetFrames: number,
    maxFrames: number,
  ) => Promise<SessionWavStereoChunk | null>;
  deleteSessionData: (sessionId: string) => Promise<void>;
  purgeAllLocalData?: (options?: { moveAppToTrash?: boolean }) => Promise<void>;
  saveTemplatesToDisk: (templatesJson: string) => Promise<void>;
  saveLocalSttCommand: (command: string) => Promise<boolean>;
  exportTextFile: (filename: string, content: string, filters: Array<{ name: string; extensions: string[] }>) => Promise<boolean>;
  setAutoStart: (enabled: boolean) => Promise<void>;
  setMinimizeToTray: (enabled: boolean) => Promise<void>;
  showMainWindow?: () => Promise<void>;
  minimizeMainWindow?: () => Promise<void>;
  updateGlobalShortcut: (shortcut: string) => Promise<void>;
  updateCaptureShortcut?: (shortcut: string) => Promise<void>;
  setOverlayVisible: (visible: boolean, expanded?: boolean, heightOverride?: number) => Promise<void>;
  captureScreenKeyframe?: (sessionId: string) => Promise<CapturedKeyframeResult>;
  startInteractiveSnip?: (sessionId: string) => Promise<CapturedKeyframeResult | null>;
  readKeyframeBase64?: (imagePath: string) => Promise<string>;
  deleteKeyframeFile?: (imagePath: string) => Promise<void>;
  getLocalAssetUrl?: (filePath: string) => string;
  prewarmAudioPermission?: () => Promise<'granted' | 'denied' | 'unsupported'>;
  openExternalUrl: (url: string) => Promise<void>;
  getMcpInstallPaths: () => Promise<{ dataDir: string; defaultMcpEntry: string }>;
  recoverOrphanRecordings?: () => Promise<Array<{ sessionId: string; wavSizeBytes: number; durationMs: number }>>;
  listLocalWhisperModels?: () => Promise<string[]>;
  getLocalWhisperStatus?: () => Promise<{
    installed: boolean;
    binaryReady: boolean;
    modelReady: boolean;
    models: string[];
    installDir: string;
  }>;
  installLocalWhisper?: (
    onProgress?: (progress: { stage: string; percent: number; message: string }) => void,
  ) => Promise<{
    installed: boolean;
    binaryReady: boolean;
    modelReady: boolean;
    models: string[];
    installDir: string;
  }>;
  uninstallLocalWhisper?: () => Promise<{
    installed: boolean;
    binaryReady: boolean;
    modelReady: boolean;
    models: string[];
    installDir: string;
  }>;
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
    /** 可选单次请求超时（毫秒）；未指定时沿用底层默认超时（桌面端 180s / Workers 90s） */
    timeoutMs?: number;
  }) => Promise<PlatformHttpResponse>;
  writeLogs?: (entries: PlatformLogEntry[]) => Promise<void>;
}

export function isTauriEnvironment(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const DB_NAME = 'voice-kitchen-db';
const DB_VERSION = 3;
const STORE_WAV_BLOBS = 'wav-blobs';
const STORE_WAV_CHUNKS = 'wav-chunks';
const STORE_SESSIONS = 'sessions';
const STORE_KEYFRAMES = 'keyframes';

let cachedDbPromise: Promise<IDBDatabase> | null = null;

async function openDb(): Promise<IDBDatabase> {
  if (cachedDbPromise) {
    return cachedDbPromise;
  }
  cachedDbPromise = new Promise((resolve, reject) => {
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
      if (!db.objectStoreNames.contains(STORE_KEYFRAMES)) {
        db.createObjectStore(STORE_KEYFRAMES);
      }
    };
    req.onblocked = () => {
      cachedDbPromise = null;
      reject(new Error('浏览器本地数据库正被其他「Voice Kitchen」标签页占用，请关闭多余标签页后刷新重试'));
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        cachedDbPromise = null;
      };
      db.onclose = () => {
        cachedDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      cachedDbPromise = null;
      reject(req.error);
    };
  });
  return cachedDbPromise;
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

export async function loadWavChunksFromBrowserDb(sessionId: string): Promise<Blob[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openDb();
  const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]);
  return await new Promise<Blob[]>((resolve, reject) => {
    const tx = db.transaction(STORE_WAV_CHUNKS, 'readonly');
    const req = tx.objectStore(STORE_WAV_CHUNKS).getAll(range);
    req.onsuccess = () => {
      const rows = ((req.result as Array<{ seq: number; blob: Blob }>) ?? []).sort(
        (a, b) => a.seq - b.seq,
      );
      resolve(rows.map((r) => r.blob));
    };
    req.onerror = () => reject(req.error);
  });
}

export async function clearWavChunksFromBrowserDb(sessionId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_WAV_CHUNKS, 'readwrite');
    tx.objectStore(STORE_WAV_CHUNKS).delete(range);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listOrphanWavChunkSessionIds(): Promise<string[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openDb();
  const savedChunkBackedIds = new Set<string>();
  try {
    const sessions = await loadAllSessionsFromBrowserDb();
    for (const s of sessions) {
      if ((s.wavSizeBytes ?? 0) > 0) {
        savedChunkBackedIds.add(s.id);
      }
    }
  } catch {
    // ignore
  }
  return await new Promise<string[]>((resolve, reject) => {
    const tx = db.transaction(STORE_WAV_CHUNKS, 'readonly');
    const req = tx.objectStore(STORE_WAV_CHUNKS).getAllKeys();
    req.onsuccess = () => {
      const ids = new Set<string>();
      for (const k of (req.result as unknown[]) ?? []) {
        if (Array.isArray(k) && typeof k[0] === 'string' && k[0] && !savedChunkBackedIds.has(k[0])) {
          ids.add(k[0]);
        }
      }
      resolve(Array.from(ids));
    };
    req.onerror = () => reject(req.error);
  });
}

export async function recoverOrphanWavSessionFromBrowserDb(
  sessionId: string,
  sampleRate = 16000,
): Promise<{ wavSizeBytes: number; durationMs: number } | null> {
  if (typeof indexedDB === 'undefined') return null;
  const chunks = await loadWavChunksFromBrowserDb(sessionId);
  if (chunks.length === 0) return null;
  const totalPcmBytes = chunks.reduce((sum, b) => sum + b.size, 0);
  if (totalPcmBytes <= 0) {
    await clearWavChunksFromBrowserDb(sessionId);
    return null;
  }
  const rate = sampleRate > 0 ? sampleRate : 16000;
  const header = buildStereoWavHeader(totalPcmBytes, rate);
  const wavBlob = new Blob([header.buffer as ArrayBuffer, ...chunks], { type: 'audio/wav' });
  await saveWavBlobToBrowserDb(sessionId, wavBlob);
  await clearWavChunksFromBrowserDb(sessionId);
  const bytesPerSec = rate * 2 * 2;
  const durationMs = Math.round((totalPcmBytes / bytesPerSec) * 1000);
  return { wavSizeBytes: wavBlob.size, durationMs };
}

export async function saveWavBlobToBrowserDb(sessionId: string, wav: Blob | Uint8Array): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_WAV_BLOBS, 'readwrite');
    tx.objectStore(STORE_WAV_BLOBS).put(wav, sessionId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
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

/**
 * 统一读取 Web 录音 WAV Blob：兼容旧版整包 STORE_WAV_BLOBS，并支持零复制按分块 Blob 直接组合（避免 IndexedDB 双倍占用）。
 */
export async function loadSessionWavBlobFromBrowserDb(
  sessionId: string,
  sampleRate?: number,
): Promise<Blob | null> {
  const legacyBlob = await loadWavBlobFromBrowserDb(sessionId);
  if (legacyBlob) return legacyBlob;
  const chunks = await loadWavChunksFromBrowserDb(sessionId);
  if (chunks.length === 0) return null;
  const totalPcmBytes = chunks.reduce((sum, b) => sum + b.size, 0);
  if (totalPcmBytes <= 0) return null;
  let rate = sampleRate && sampleRate > 0 ? sampleRate : 0;
  if (!rate) {
    const sessions = await loadAllSessionsFromBrowserDb().catch(() => []);
    rate = sessions.find((s) => s.id === sessionId)?.sampleRate || 16000;
  }
  const header = buildStereoWavHeader(totalPcmBytes, rate);
  return new Blob([header.buffer as ArrayBuffer, ...chunks], { type: 'audio/wav' });
}

export async function deleteWavFromBrowserDb(sessionId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_WAV_BLOBS, STORE_WAV_CHUNKS], 'readwrite');
    tx.objectStore(STORE_WAV_BLOBS).delete(sessionId);
    const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]);
    tx.objectStore(STORE_WAV_CHUNKS).delete(range);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export async function saveKeyframeToBrowserDb(key: string, dataUrl: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_KEYFRAMES, 'readwrite');
    tx.objectStore(STORE_KEYFRAMES).put(dataUrl, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export async function loadKeyframeFromBrowserDb(key: string): Promise<string | null> {
  if (typeof indexedDB === 'undefined') return null;
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_KEYFRAMES, 'readonly');
    const req = tx.objectStore(STORE_KEYFRAMES).get(key);
    req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteKeyframeFromBrowserDb(key: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_KEYFRAMES, 'readwrite');
    tx.objectStore(STORE_KEYFRAMES).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteSessionKeyframesFromBrowserDb(sessionId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  const prefix = `web-kf://${sessionId}/`;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_KEYFRAMES, 'readwrite');
    const store = tx.objectStore(STORE_KEYFRAMES);
    const req = store.getAllKeys();
    req.onsuccess = () => {
      for (const k of (req.result as unknown[]) ?? []) {
        if (typeof k === 'string' && k.startsWith(prefix)) {
          store.delete(k);
        }
      }
    };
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
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}

export function createPlaceholderWav(): Uint8Array {
  return encodeStereoWav(new Float32Array(160), new Float32Array(160), 16000);
}
