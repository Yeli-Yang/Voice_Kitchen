import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getPlatformBridge } from './platform';
import { isTauriEnvironment } from './platform/platform-bridge';
import { useRuntimeStore } from '../store/runtime-store';

export const GITHUB_REPO_URL = 'https://github.com/Yeli-Yang/Voice_Kitchen';
const GITHUB_RELEASES_API_BASE =
  'https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases';
const GITHUB_RELEASES_PER_PAGE = 100;
const GITHUB_RELEASES_MAX_PAGES = 5;
const DISMISS_STORAGE_KEY = 'vision-kitchen-dismissed-update-v1';
const LAST_SEEN_VERSION_STORAGE_KEY = 'vision-kitchen-last-seen-version-v1';
const DISMISS_TTL_MS = 12 * 60 * 60 * 1000;

export interface CompletedUpdateNotice {
  previousVersion: string;
  currentVersion: string;
}

export interface UpdateInfo {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  source: 'desktop-github' | 'web-deploy' | 'web-github';
  canOneClickUpdate: boolean;
  releaseUrl?: string;
  releaseNotes?: string;
  assetName?: string;
  downloadUrl?: string;
  assetSizeBytes?: number;
  checksumUrl?: string;
}

export interface UpdateProgress {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}

function parseSemver(raw: string): [number, number, number] {
  const cleaned = raw.trim().replace(/^[vV]/, '').split('-')[0] ?? '';
  const parts = cleaned.split('.').map((p) => Number.parseInt(p, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

export function getCurrentAppVersion(): string {
  return typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.8';
}

export function getCurrentBuildTime(): string {
  return typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : '';
}

export function isUpdateDismissed(version: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    const raw = window.localStorage.getItem(DISMISS_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { version?: string; until?: number };
    return parsed.version === version && typeof parsed.until === 'number' && parsed.until > Date.now();
  } catch {
    return false;
  }
}

export function dismissUpdate(version: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      DISMISS_STORAGE_KEY,
      JSON.stringify({ version, until: Date.now() + DISMISS_TTL_MS }),
    );
  } catch {
    // ignore storage failure
  }
}

/**
 * 检测是否刚刚从旧版本升级到当前版本；仅在首次启动新版本时返回一次完成提示，并同步更新本地记录版本。
 */
export function consumeCompletedUpdateNotice(
  currentVersion = getCurrentAppVersion(),
): CompletedUpdateNotice | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const cleanCurrent = currentVersion.trim().replace(/^[vV]/, '');
    if (!cleanCurrent) return null;
    const previous = (window.localStorage.getItem(LAST_SEEN_VERSION_STORAGE_KEY) ?? '')
      .trim()
      .replace(/^[vV]/, '');
    window.localStorage.setItem(LAST_SEEN_VERSION_STORAGE_KEY, cleanCurrent);
    if (previous && compareSemver(cleanCurrent, previous) > 0) {
      return {
        previousVersion: previous,
        currentVersion: cleanCurrent,
      };
    }
    return null;
  } catch {
    return null;
  }
}

interface DesktopUpdateCheckPayload {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
  releaseNotes: string;
  assetName?: string | null;
  downloadUrl?: string | null;
  assetSizeBytes?: number | null;
  checksumUrl?: string | null;
}

export async function checkForAppUpdate(): Promise<UpdateInfo> {
  const currentVersion = getCurrentAppVersion();
  const currentBuildTime = getCurrentBuildTime();

  if (isTauriEnvironment()) {
    const res = await invoke<DesktopUpdateCheckPayload>('check_github_release_update', {
      currentVersion,
    });
    return {
      hasUpdate: res.hasUpdate,
      currentVersion: res.currentVersion,
      latestVersion: res.latestVersion,
      source: 'desktop-github',
      canOneClickUpdate: Boolean(res.downloadUrl && res.checksumUrl),
      releaseUrl: res.releaseUrl,
      releaseNotes: res.releaseNotes,
      assetName: res.assetName ?? undefined,
      downloadUrl: res.downloadUrl ?? undefined,
      assetSizeBytes: res.assetSizeBytes ?? undefined,
      checksumUrl: res.checksumUrl ?? undefined,
    };
  }

  // Web 优先探测同源部署产物 dist/version.json（检测到新版或重新构建部署即可一键热刷新）
  try {
    const res = await fetch(`./version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as { version?: string; buildTime?: string };
      const remoteVersion = (data.version ?? '').trim();
      const remoteBuild = (data.buildTime ?? '').trim();
      const newerSemver = remoteVersion ? compareSemver(remoteVersion, currentVersion) > 0 : false;
      const newerBuild = Boolean(remoteBuild && currentBuildTime && remoteBuild !== currentBuildTime);
      if (newerSemver || newerBuild) {
        return {
          hasUpdate: true,
          currentVersion,
          latestVersion: remoteVersion || currentVersion,
          source: 'web-deploy',
          canOneClickUpdate: true,
          releaseNotes: '检测到 Web 版已部署新版本，点击「立即更新」刷新加载。',
        };
      }
    }
  } catch {
    // 忽略本地开发或静态站点无 version.json 情况
  }

  // 若站点尚未同步最新代码，进一步比对 GitHub Releases 中的 Vision Kitchen 独立通道（v0.* + VisionKitchen 安装包）
  try {
    type GithubReleaseEntry = {
      tag_name?: string;
      html_url?: string;
      body?: string;
      draft?: boolean;
      assets?: Array<{ name?: string }>;
    };
    for (let page = 1; page <= GITHUB_RELEASES_MAX_PAGES; page++) {
      const ghResp = await fetch(
        `${GITHUB_RELEASES_API_BASE}?per_page=${GITHUB_RELEASES_PER_PAGE}&page=${page}`,
        {
          headers: { Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(8000),
        },
      );
      if (!ghResp.ok) break;
      const releases = (await ghResp.json()) as GithubReleaseEntry[];
      if (!Array.isArray(releases) || releases.length === 0) break;
      const visionReleases = releases.filter((r) => {
        if (r.draft) return false;
        const tag = (r.tag_name ?? '').trim().toLowerCase();
        if (!tag.startsWith('v0.') && !tag.startsWith('0.')) return false;
        return (
          Array.isArray(r.assets) &&
          r.assets.some((a) => {
            const name = (a.name ?? '').toLowerCase();
            return name.startsWith('visionkitchen') && name.endsWith('.exe');
          })
        );
      });
      if (visionReleases.length > 0) {
        visionReleases.sort((a, b) =>
          compareSemver((b.tag_name ?? '').trim(), (a.tag_name ?? '').trim()),
        );
        const gh = visionReleases[0];
        const latestVersion = (gh?.tag_name ?? '').trim().replace(/^[vV]/, '');
        if (gh && latestVersion && compareSemver(latestVersion, currentVersion) > 0) {
          return {
            hasUpdate: true,
            currentVersion,
            latestVersion,
            source: 'web-github',
            canOneClickUpdate: false,
            releaseUrl: gh.html_url,
            releaseNotes: gh.body ?? '',
          };
        }
        break;
      }
      if (releases.length < GITHUB_RELEASES_PER_PAGE) break;
    }
  } catch {
    // 静默忽略离线或限流错误
  }

  return {
    hasUpdate: false,
    currentVersion,
    latestVersion: currentVersion,
    source: 'web-deploy',
    canOneClickUpdate: false,
  };
}

export async function applyOneClickUpdate(
  info: UpdateInfo,
  onProgress?: (progress: UpdateProgress) => void,
): Promise<void> {
  const bridge = getPlatformBridge();

  if (info.source === 'desktop-github' && isTauriEnvironment()) {
    if (!info.downloadUrl || !info.assetName) {
      if (info.releaseUrl) {
        await bridge.openExternalUrl(info.releaseUrl);
      }
      return;
    }

    let unlisten: UnlistenFn | null = null;
    try {
      if (onProgress) {
        unlisten = await listen<UpdateProgress>('vk-update-progress', (ev) => {
          onProgress(ev.payload);
        });
      }
      await invoke<string>('download_and_install_update', {
        downloadUrl: info.downloadUrl,
        assetName: info.assetName,
        checksumUrl: info.checksumUrl ?? null,
      });
    } finally {
      unlisten?.();
    }
    return;
  }

  if (info.source === 'web-deploy') {
    if (typeof window !== 'undefined') {
      if ('caches' in window) {
        const keys = await window.caches.keys().catch(() => [] as string[]);
        await Promise.all(keys.map((k) => window.caches.delete(k).catch(() => false)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
        await Promise.all(regs.map((r) => r.update().catch(() => {})));
      }
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set('vk_v', `${info.latestVersion}-${Date.now()}`);
      window.location.replace(nextUrl.toString());
    }
    return;
  }

  if (info.releaseUrl) {
    await bridge.openExternalUrl(info.releaseUrl);
  }
}

export async function runSharedUpdateCheck(options?: { silent?: boolean }): Promise<UpdateInfo | null> {
  const rt = useRuntimeStore.getState();
  if (rt.updateChecking) return rt.updateInfo;
  rt.setUpdateState({ updateChecking: true, ...(options?.silent ? {} : { updateError: null }) });
  try {
    const info = await checkForAppUpdate();
    useRuntimeStore.getState().setUpdateState({
      updateInfo: info,
      updateChecking: false,
      updateLastCheckedAt: Date.now(),
      updateError: null,
    });
    return info;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    useRuntimeStore.getState().setUpdateState({
      updateChecking: false,
      updateLastCheckedAt: Date.now(),
      ...(options?.silent ? {} : { updateError: msg }),
    });
    return null;
  }
}

export async function runSharedOneClickUpdate(info?: UpdateInfo | null): Promise<void> {
  const rt = useRuntimeStore.getState();
  const target = info ?? rt.updateInfo;
  if (!target?.hasUpdate || rt.updateApplying) return;
  rt.setUpdateState({ updateApplying: true, updateProgress: null, updateError: null });
  try {
    await applyOneClickUpdate(target, (p) => {
      useRuntimeStore.getState().setUpdateState({ updateProgress: p });
    });
    if (target.source !== 'web-deploy') {
      useRuntimeStore.getState().setUpdateState({ updateApplying: false });
    }
  } catch (err) {
    useRuntimeStore.getState().setUpdateState({
      updateApplying: false,
      updateError: err instanceof Error ? err.message : String(err),
    });
  }
}
