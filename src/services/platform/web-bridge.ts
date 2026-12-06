import type { RecordingSession } from '../../types/domain';
import {
  decodeWavBlobTo16kStereo,
  downsampleWavBlobTo16kMono,
} from '../audio/wav-encoder';
import { sanitizeFilename } from '../../utils/time';
import {
  deleteSessionMetaFromBrowserDb,
  deleteWavFromBrowserDb,
  listOrphanWavChunkSessionIds,
  loadAllSessionsFromBrowserDb,
  loadSessionWavBlobFromBrowserDb,
  recoverOrphanWavSessionFromBrowserDb,
  saveSessionMetaToBrowserDb,
  saveWavBlobToBrowserDb,
  triggerBrowserDownload,
  type PlatformBridge,
  type PlatformHttpResponse,
} from './platform-bridge';
import { createWebCaptureController } from './web-capture';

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
    async readSessionWav16kStereo(sessionId) {
      const wavBlob = await loadSessionWavBlobFromBrowserDb(sessionId);
      if (!wavBlob) return null;
      return await decodeWavBlobTo16kStereo(wavBlob);
    },
    async deleteSessionData(sessionId) {
      await deleteWavFromBrowserDb(sessionId);
      await deleteSessionMetaFromBrowserDb(sessionId);
    },
    async saveTemplatesToDisk() {},
    async saveLocalSttCommand() {
      return false;
    },
    async exportBinaryFile(filename, bytes) {
      return triggerBrowserDownload(
        sanitizeFilename(filename),
        bytes,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
    },
    async exportTextFile(filename, content) {
      return triggerBrowserDownload(sanitizeFilename(filename), content, 'text/markdown;charset=utf-8');
    },
    async setAutoStart() {},
    async setMinimizeToTray() {},
    async updateGlobalShortcut() {},
    async setOverlayVisible() {},
    async runLocalStt() {
      throw new Error('Web 网页端无法直接执行本机 CLI / 内置 Whisper 引擎，请切换到云端 STT 或使用桌面端安装包。');
    },
    async proxyHttp(params): Promise<PlatformHttpResponse> {
      // 1. 回环地址（如本地 Ollama / faster-whisper HTTP）直接由浏览器请求，不经过远程 Workers 代理
      if (!isLoopbackUrl(params.url)) {
        let proxyResponded = false;
        try {
          const proxyResp = await fetch('/api/proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
          });
          const contentType = proxyResp.headers.get('content-type') ?? '';
          if (proxyResp.status !== 404 && proxyResp.status !== 405 && contentType.includes('application/json')) {
            proxyResponded = true;
            return (await proxyResp.json()) as PlatformHttpResponse;
          }
          // 同源代理明确返回 400/403/413/502 策略错误时，禁止回退浏览器直连暴露 API Key
          if (proxyResp.status === 400 || proxyResp.status === 403 || proxyResp.status === 413) {
            proxyResponded = true;
            const errBody = await proxyResp.text();
            return {
              ok: false,
              status: proxyResp.status,
              bodyText: errBody || '请求被同源安全代理拦截',
            };
          }
        } catch (proxyErr) {
          if (proxyResponded) throw proxyErr;
          // 仅在未部署同源代理（静态站点直连模式）时回退浏览器直连尝试
        }
      }

      // 2. 浏览器直连
      const init: RequestInit = {
        method: params.method,
        headers: { ...params.headers },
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
        let hostLabel = params.url;
        try {
          hostLabel = new URL(params.url).hostname || params.url;
        } catch {
          // ignore malformed url
        }
        throw new Error(
          `浏览器跨域 (CORS) 或网络请求被拦截，无法直连 ${hostLabel}。若使用自建网关，请在 Cloudflare Workers EXTRA_ALLOWED_HOSTS 中放行，或使用桌面端。(${err instanceof Error ? err.message : String(err)})`,
        );
      }
    },
    async getMcpInstallPaths() {
      return {
        dataDir: 'Browser IndexedDB (Web 端无需配置本地 MCP)',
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
