import type { RecordingSession } from '../../types/domain';
import {
  decodeWavBlobTo16kStereo,
  downsampleWavBlobTo16kMono,
  parseWavDataHeader,
  readWavSample,
  resampleLinear,
} from '../audio/wav-encoder';
import { sanitizeFilename } from '../../utils/time';
import {
  deleteKeyframeFromBrowserDb,
  deleteSessionKeyframesFromBrowserDb,
  deleteSessionMetaFromBrowserDb,
  deleteWavFromBrowserDb,
  listOrphanWavChunkSessionIds,
  loadAllSessionsFromBrowserDb,
  loadKeyframeFromBrowserDb,
  loadSessionWavBlobFromBrowserDb,
  recoverOrphanWavSessionFromBrowserDb,
  saveKeyframeToBrowserDb,
  saveSessionMetaToBrowserDb,
  saveWavBlobToBrowserDb,
  triggerBrowserDownload,
  type CapturedKeyframeResult,
  type PlatformBridge,
  type PlatformHttpResponse,
} from './platform-bridge';
import { createWebCaptureController } from './web-capture';
import { runWebInteractiveSnip } from './web-snipper';

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
  } catch {
    return false;
  }
}

export function createWebBridge(): PlatformBridge {
  const recorder = createWebCaptureController();
  let micPrewarmAttempted = false;
  const webKeyframeCache = new Map<string, string>();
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
    updateCaptureChannels: recorder.updateChannels,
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
    async readSessionWavBlob(sessionId) {
      return await loadSessionWavBlobFromBrowserDb(sessionId);
    },
    async readSessionWav16kStereo(sessionId) {
      const wavBlob = await loadSessionWavBlobFromBrowserDb(sessionId);
      if (!wavBlob) return null;
      return await decodeWavBlobTo16kStereo(wavBlob);
    },
    async readSessionWav16kStereoChunk(sessionId, offsetFrames, maxFrames) {
      const wavBlob = await loadSessionWavBlobFromBrowserDb(sessionId);
      if (!wavBlob || wavBlob.size <= 44) return null;
      const headBuf = await wavBlob.slice(0, Math.min(wavBlob.size, 4096)).arrayBuffer();
      const hdr = parseWavDataHeader(new Uint8Array(headBuf));
      if (!hdr) return null;

      const bytesPerSample = Math.max(1, Math.floor(hdr.bitsPerSample / 8));
      const blockAlign = hdr.channels * bytesPerSample;
      if (blockAlign <= 0 || hdr.sampleRate <= 0) return null;

      const dataBytes = Math.max(0, Math.min(wavBlob.size - hdr.dataOffset, hdr.dataSize));
      const srcTotalFrames = Math.floor(dataBytes / blockAlign);
      const ratio = hdr.sampleRate / 16000;
      const totalFrames16k =
        hdr.sampleRate === 16000
          ? srcTotalFrames
          : Math.max(0, Math.floor(srcTotalFrames / ratio));

      if (offsetFrames >= totalFrames16k) {
        return {
          sampleRate: 16000,
          channels: hdr.channels,
          totalFrames: totalFrames16k,
          offsetFrames,
          frameCount: 0,
          eof: true,
          micSamples: new Float32Array(0),
          sysSamples: new Float32Array(0),
          hasStereo: hdr.channels >= 2,
        };
      }

      const targetFrames16k = Math.min(Math.max(1, maxFrames), totalFrames16k - offsetFrames);
      const srcStartFrame =
        hdr.sampleRate === 16000 ? offsetFrames : Math.floor(offsetFrames * ratio);
      const srcEndFrame = Math.min(
        srcTotalFrames,
        hdr.sampleRate === 16000
          ? offsetFrames + targetFrames16k
          : Math.ceil((offsetFrames + targetFrames16k) * ratio),
      );
      const byteStart = hdr.dataOffset + srcStartFrame * blockAlign;
      const byteEnd = hdr.dataOffset + srcEndFrame * blockAlign;
      const buf = await wavBlob.slice(byteStart, byteEnd).arrayBuffer();
      const view = new DataView(buf);
      const readSrcFrames = Math.floor(buf.byteLength / blockAlign);

      const micRaw = new Float32Array(readSrcFrames);
      const sysRaw = hdr.channels >= 2 ? new Float32Array(readSrcFrames) : new Float32Array(0);
      for (let i = 0; i < readSrcFrames; i++) {
        const base = i * blockAlign;
        micRaw[i] = readWavSample(view, base, hdr.audioFormat, hdr.bitsPerSample);
        if (hdr.channels >= 2) {
          sysRaw[i] = readWavSample(view, base + bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
        }
      }

      const micSamples =
        hdr.sampleRate === 16000 ? micRaw : resampleLinear(micRaw, hdr.sampleRate, 16000);
      const sysSamples =
        hdr.channels >= 2
          ? hdr.sampleRate === 16000
            ? sysRaw
            : resampleLinear(sysRaw, hdr.sampleRate, 16000)
          : new Float32Array(0);
      const frameCount = micSamples.length;
      const nextOffset = offsetFrames + frameCount;

      return {
        sampleRate: 16000,
        channels: hdr.channels,
        totalFrames: totalFrames16k,
        offsetFrames,
        frameCount,
        eof: nextOffset >= totalFrames16k || srcEndFrame >= srcTotalFrames,
        micSamples,
        sysSamples,
        hasStereo: hdr.channels >= 2,
      };
    },
    async deleteSessionData(sessionId) {
      await deleteWavFromBrowserDb(sessionId);
      await deleteSessionKeyframesFromBrowserDb(sessionId).catch(() => {});
      const prefix = `web-kf://${sessionId}/`;
      for (const k of webKeyframeCache.keys()) {
        if (k.startsWith(prefix)) webKeyframeCache.delete(k);
      }
      await deleteSessionMetaFromBrowserDb(sessionId);
    },
    async saveTemplatesToDisk() {},
    async saveLocalSttCommand() {
      return false;
    },
    async exportTextFile(filename, content) {
      const mimeType = filename.toLowerCase().endsWith('.html')
        ? 'text/html;charset=utf-8'
        : 'text/markdown;charset=utf-8';
      return triggerBrowserDownload(sanitizeFilename(filename), content, mimeType);
    },
    async setAutoStart() {},
    async setMinimizeToTray() {},
    async showMainWindow() {},
    async minimizeMainWindow() {},
    async updateGlobalShortcut() {},
    async updateCaptureShortcut() {},
    async setOverlayVisible() {},
    async startInteractiveSnip(sessionId): Promise<CapturedKeyframeResult | null> {
      const encoded = await runWebInteractiveSnip();
      if (!encoded) return null;
      const key = `web-kf://${sessionId}/kf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`;
      webKeyframeCache.set(key, encoded.base64DataUrl);
      await saveKeyframeToBrowserDb(key, encoded.base64DataUrl).catch(() => {});
      return {
        imagePath: key,
        base64DataUrl: encoded.base64DataUrl,
        width: encoded.width,
        height: encoded.height,
        sizeBytes: encoded.sizeBytes,
      };
    },
    async captureScreenKeyframe(sessionId): Promise<CapturedKeyframeResult> {
      const res = await this.startInteractiveSnip!(sessionId);
      if (!res) {
        throw new Error('已取消抓屏');
      }
      return res;
    },
    async readKeyframeBase64(imagePath) {
      if (imagePath.startsWith('data:image/')) return imagePath;
      const cached = webKeyframeCache.get(imagePath);
      if (cached) return cached;
      const fromDb = await loadKeyframeFromBrowserDb(imagePath);
      if (fromDb) {
        webKeyframeCache.set(imagePath, fromDb);
        return fromDb;
      }
      throw new Error('关键帧截图不存在或已被浏览器清理');
    },
    async deleteKeyframeFile(imagePath) {
      webKeyframeCache.delete(imagePath);
      await deleteKeyframeFromBrowserDb(imagePath).catch(() => {});
    },
    getLocalAssetUrl(filePath) {
      if (filePath.startsWith('data:image/')) return filePath;
      return webKeyframeCache.get(filePath) ?? '';
    },
    async runLocalStt() {
      throw new Error('Web 版不支持本机 CLI / 本地 Whisper，请切换云端 STT 或使用桌面端。');
    },
    async proxyHttp(params): Promise<PlatformHttpResponse> {
      const requestedTimeoutMs =
        typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
          ? Math.min(180_000, Math.max(1_000, Math.round(params.timeoutMs)))
          : undefined;

      // 1. 回环地址（如本地 Ollama / faster-whisper HTTP）直接由浏览器请求，不经过远程 Workers 代理
      if (!isLoopbackUrl(params.url)) {
        let proxyResponded = false;
        let proxyTimedOut = false;
        const proxyController = requestedTimeoutMs ? new AbortController() : null;
        // 客户端略宽于 Workers 上游超时 2s，优先接收 Workers 返回的结构化 504
        const proxyTimer =
          proxyController && requestedTimeoutMs
            ? setTimeout(() => {
                proxyTimedOut = true;
                proxyController.abort();
              }, requestedTimeoutMs + 2_000)
            : null;
        try {
          const proxyResp = await fetch('/api/proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
            ...(proxyController ? { signal: proxyController.signal } : {}),
          });
          const contentType = proxyResp.headers.get('content-type') ?? '';
          if (proxyResp.status !== 404 && proxyResp.status !== 405 && contentType.includes('application/json')) {
            proxyResponded = true;
            return (await proxyResp.json()) as PlatformHttpResponse;
          }
          // 同源代理明确返回非 404/405 响应（含 400/403/413/500/502/504 等）时，禁止回退浏览器直连暴露 API Key
          if (proxyResp.status !== 404 && proxyResp.status !== 405) {
            proxyResponded = true;
            const errBody = await proxyResp.text();
            return {
              ok: false,
              status: proxyResp.status,
              bodyText: errBody || `请求被同源安全代理拦截或上游网关异常 (${proxyResp.status})`,
            };
          }
        } catch (proxyErr) {
          if (proxyTimedOut && requestedTimeoutMs) {
            throw new Error(`HTTP 请求发送失败: 请求超时（${Math.round(requestedTimeoutMs / 1000)}s）`);
          }
          if (proxyResponded) throw proxyErr;
          // 仅在未部署同源代理（静态站点直连模式）时回退浏览器直连尝试
        } finally {
          if (proxyTimer) clearTimeout(proxyTimer);
        }
      }

      // 2. 浏览器直连
      let directTimedOut = false;
      const directController = requestedTimeoutMs ? new AbortController() : null;
      const directTimer =
        directController && requestedTimeoutMs
          ? setTimeout(() => {
              directTimedOut = true;
              directController.abort();
            }, requestedTimeoutMs)
          : null;
      const init: RequestInit = {
        method: params.method,
        headers: { ...params.headers },
        ...(directController ? { signal: directController.signal } : {}),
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
        if (directTimedOut && requestedTimeoutMs) {
          throw new Error(`HTTP 请求发送失败: 请求超时（${Math.round(requestedTimeoutMs / 1000)}s）`);
        }
        let hostLabel = params.url;
        try {
          hostLabel = new URL(params.url).hostname || params.url;
        } catch {
          // ignore malformed url
        }
        throw new Error(
          `浏览器跨域 (CORS) 或网络请求被拦截，无法直连 ${hostLabel}。若使用自建网关，请在 Cloudflare Workers EXTRA_ALLOWED_HOSTS 中放行，或使用桌面端。(${err instanceof Error ? err.message : String(err)})`,
        );
      } finally {
        if (directTimer) clearTimeout(directTimer);
      }
    },
    async getMcpInstallPaths() {
      return {
        dataDir: 'Browser IndexedDB（Web 版无需配置本地 MCP）',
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
