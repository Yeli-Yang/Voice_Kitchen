import { useState } from 'react';
import { CheckCircle2, DownloadCloud, ExternalLink, RefreshCw, X } from 'lucide-react';
import {
  consumeCompletedUpdateNotice,
  dismissUpdate,
  isUpdateDismissed,
  runSharedOneClickUpdate,
  type CompletedUpdateNotice,
} from '../services/updater';
import { getPlatformBridge } from '../services/platform';
import { useRuntimeStore } from '../store/runtime-store';

export function UpdateBanner() {
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const info = useRuntimeStore((s) => s.updateInfo);
  const updating = useRuntimeStore((s) => s.updateApplying);
  const progress = useRuntimeStore((s) => s.updateProgress);
  const error = useRuntimeStore((s) => s.updateError);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [completedNotice, setCompletedNotice] = useState<CompletedUpdateNotice | null>(() =>
    consumeCompletedUpdateNotice(),
  );

  const showAvailableUpdate = Boolean(
    info?.hasUpdate &&
      dismissedVersion !== info.latestVersion &&
      !isUpdateDismissed(info.latestVersion),
  );

  if (!showAvailableUpdate) {
    if (!completedNotice) {
      return null;
    }
    return (
      <div
        className="mb-3 px-4 py-2.5 rounded-2xl border flex items-center justify-between gap-3 shrink-0"
        style={{
          background: 'var(--vk-green-soft)',
          borderColor: 'var(--vk-green)',
        }}
      >
        <div className="flex items-center gap-2 text-xs font-semibold min-w-0">
          <CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: 'var(--vk-green)' }} />
          <span className="truncate" style={{ color: 'var(--vk-green)' }}>
            已完成更新，当前版本 v{completedNotice.currentVersion}
            <span className="font-normal opacity-80">（原 v{completedNotice.previousVersion}）</span>
          </span>
        </div>
        <button
          type="button"
          aria-label="关闭更新完成提示"
          onClick={() => setCompletedNotice(null)}
          className="vk-pressable p-1.5 rounded-lg opacity-75 hover:opacity-100 shrink-0"
          style={{ color: 'var(--vk-green)' }}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  if (!info) return null;

  const isRecording = recordingStatus !== 'idle';
  const noteLine = (info.releaseNotes ?? '')
    .split('\n')
    .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
    .find(Boolean);

  return (
    <div
      className="mb-3 px-4 py-2.5 rounded-2xl border flex flex-wrap items-center justify-between gap-3 shrink-0"
      style={{
        background: 'var(--vk-accent-soft)',
        borderColor: 'var(--vk-accent)',
      }}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
          <DownloadCloud className="w-4 h-4 shrink-0" style={{ color: 'var(--vk-accent)' }} />
          <span>
            发现新版本 v{info.latestVersion}
            <span className="font-normal opacity-75">（当前 v{info.currentVersion}）</span>
          </span>
          {info.source === 'web-deploy' && (
            <span
              className="px-2 py-0.5 rounded-full text-[10px] font-medium"
              style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
            >
              Web 版已就绪
            </span>
          )}
        </div>
        {noteLine && !updating && !error && (
          <p className="text-[11px] truncate" style={{ color: 'var(--vk-text-secondary)' }}>
            {noteLine}
          </p>
        )}
        {updating && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--vk-accent)' }}>
              <span>
                {info.source === 'desktop-github'
                  ? (progress?.percent ?? 0) >= 100
                    ? '正在安装更新，完成后将自动重新打开应用…'
                    : `正在下载安装包… ${progress?.percent ?? 0}%`
                  : '正在刷新加载最新版本…'}
              </span>
              {progress && progress.totalBytes > 0 && (
                <span>
                  {(progress.downloadedBytes / (1024 * 1024)).toFixed(1)} /{' '}
                  {(progress.totalBytes / (1024 * 1024)).toFixed(1)} MB
                </span>
              )}
            </div>
            {progress && (
              <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--vk-surface-solid)' }}>
                <div
                  className="h-full transition-all"
                  style={{ width: `${progress.percent}%`, background: 'var(--vk-accent)' }}
                />
              </div>
            )}
          </div>
        )}
        {error && (
          <p className="text-[11px]" style={{ color: 'var(--vk-red)' }}>
            更新失败：{error}
          </p>
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {info.canOneClickUpdate ? (
          <button
            type="button"
            disabled={updating || isRecording}
            title={isRecording ? '请先停止录音后再更新' : undefined}
            onClick={() => void runSharedOneClickUpdate(info)}
            className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1 disabled:opacity-50"
            style={{ background: 'var(--vk-accent)' }}
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${updating ? 'animate-spin motion-reduce:animate-none' : ''}`}
            />
            {updating ? '更新中…' : info.source === 'web-deploy' ? '立即刷新更新' : '立即下载安装'}
          </button>
        ) : (
          info.releaseUrl && (
            <button
              type="button"
              onClick={() => void getPlatformBridge().openExternalUrl(info.releaseUrl!)}
              className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1"
              style={{ background: 'var(--vk-accent)' }}
            >
              <ExternalLink className="w-3.5 h-3.5" />
              前往 GitHub 查看
            </button>
          )
        )}

        {info.releaseUrl && info.canOneClickUpdate && (
          <button
            type="button"
            onClick={() => void getPlatformBridge().openExternalUrl(info.releaseUrl!)}
            className="vk-pressable px-2.5 py-1.5 rounded-xl text-xs border"
            style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
          >
            更新日志
          </button>
        )}

        <button
          type="button"
          aria-label="稍后提醒"
          onClick={() => {
            dismissUpdate(info.latestVersion);
            setDismissedVersion(info.latestVersion);
          }}
          className="vk-pressable p-1.5 rounded-lg opacity-70 hover:opacity-100"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
