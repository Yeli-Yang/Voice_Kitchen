import { useState } from 'react';
import { motion } from 'motion/react';
import {
  AudioWaveform,
  BookOpen,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  DownloadCloud,
  ExternalLink,
  Github,
  RefreshCw,
} from 'lucide-react';
import { getPlatformBridge } from '../services/platform';
import {
  getCurrentAppVersion,
  getCurrentBuildTime,
  GITHUB_REPO_URL,
  runSharedOneClickUpdate,
  runSharedUpdateCheck,
} from '../services/updater';
import { useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import { APPLE_SPRING_CRISP, AppleSelect } from './SpringPrimitives';

const INTERVAL_OPTIONS: Array<{ hours: number; label: string }> = [
  { hours: 0, label: '自动检查：关闭' },
  { hours: 6, label: '自动检查：每 6 小时' },
  { hours: 12, label: '自动检查：每 12 小时' },
  { hours: 24, label: '自动检查：每 24 小时' },
];

export function AboutView() {
  const bridge = getPlatformBridge();
  const intervalHours = useAppStore((s) => s.settings.updateCheckIntervalHours ?? 12);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const updateInfo = useRuntimeStore((s) => s.updateInfo);
  const updateChecking = useRuntimeStore((s) => s.updateChecking);
  const updateLastCheckedAt = useRuntimeStore((s) => s.updateLastCheckedAt);
  const updateError = useRuntimeStore((s) => s.updateError);
  const updateApplying = useRuntimeStore((s) => s.updateApplying);
  const updateProgress = useRuntimeStore((s) => s.updateProgress);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);

  const [copiedUrl, setCopiedUrl] = useState(false);

  const currentVersion = getCurrentAppVersion();
  const buildTime = getCurrentBuildTime();
  const formattedBuildTime = buildTime
    ? new Date(buildTime).toLocaleString()
    : null;
  const formattedLastChecked = updateLastCheckedAt
    ? new Date(updateLastCheckedAt).toLocaleString()
    : '尚未检查';

  const handleCopyRepo = () => {
    void navigator.clipboard
      ?.writeText(GITHUB_REPO_URL)
      .then(() => {
        setCopiedUrl(true);
        setTimeout(() => setCopiedUrl(false), 1800);
      })
      .catch(() => {});
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING_CRISP}
      className="h-full overflow-y-auto pr-1 pb-6"
    >
      <div className="max-w-2xl mx-auto space-y-5 pt-4">
        {/* 居中品牌英雄区 */}
        <div className="vk-card p-6 flex flex-col items-center text-center space-y-3">
          <div
            className="w-20 h-20 rounded-[24px] flex items-center justify-center text-white shadow-lg"
            style={{
              background: 'linear-gradient(135deg, var(--vk-accent), var(--vk-indigo))',
              boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.4), var(--vk-shadow-md)',
            }}
          >
            <AudioWaveform className="w-10 h-10" />
          </div>

          <div className="space-y-1">
            <h2 className="vk-display-title text-2xl">Voice Kitchen</h2>
            <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
              <span
                className="px-2.5 py-0.5 rounded-full font-mono font-semibold"
                style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
              >
                v{currentVersion}
              </span>
              <span
                className="px-2.5 py-0.5 rounded-full font-medium"
                style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-secondary)' }}
              >
                {bridge.isDesktop
                  ? `桌面端（${bridge.platformName === 'macos' ? 'macOS' : 'Windows'}）`
                  : 'Web 版'}
              </span>
            </div>
            {formattedBuildTime && (
              <p className="vk-caption" style={{ color: 'var(--vk-text-tertiary)' }}>
                构建时间：{formattedBuildTime}
              </p>
            )}
            <div className="pt-2">
              <button
                type="button"
                onClick={() => updateSettings({ onboardingDismissed: false })}
                className="vk-pressable px-3.5 py-1.5 rounded-xl border text-xs font-medium inline-flex items-center gap-1.5"
                style={{
                  borderColor: 'var(--vk-border)',
                  background: 'var(--vk-surface-solid)',
                  color: 'var(--vk-text-primary)',
                }}
              >
                <BookOpen className="w-3.5 h-3.5" style={{ color: 'var(--vk-accent)' }} />
                重新查看新手指引
              </button>
            </div>
          </div>
        </div>

        {/* GitHub 项目地址 */}
        <div className="vk-card p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
              style={{ background: 'var(--vk-surface-subtle)' }}
            >
              <Github className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="font-semibold">GitHub 开源仓库</div>
              <div className="font-mono truncate" style={{ color: 'var(--vk-text-secondary)' }}>
                {GITHUB_REPO_URL}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleCopyRepo}
              className="vk-pressable px-3 py-1.5 rounded-xl border inline-flex items-center gap-1 font-medium"
              style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
            >
              {copiedUrl ? <Check className="w-3.5 h-3.5" style={{ color: 'var(--vk-green)' }} /> : <Copy className="w-3.5 h-3.5" />}
              {copiedUrl ? '已复制' : '复制'}
            </button>
            <button
              type="button"
              onClick={() => void bridge.openExternalUrl(GITHUB_REPO_URL)}
              className="vk-pressable px-3 py-1.5 rounded-xl font-semibold text-white inline-flex items-center gap-1"
              style={{ background: 'var(--vk-accent)' }}
            >
              <ExternalLink className="w-3.5 h-3.5" />
              打开项目页
            </button>
          </div>
        </div>

        {/* 软件更新面板（定时 + 手动 + 一键更新） */}
        <div className="vk-card p-5 space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="vk-section-title text-sm">软件更新</h3>
              <p className="inline-flex items-center gap-1 mt-0.5" style={{ color: 'var(--vk-text-tertiary)' }}>
                <Clock className="w-3 h-3" />
                上次检查：{formattedLastChecked}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <AppleSelect
                ariaLabel="自动检查更新频率"
                value={String(intervalHours)}
                options={INTERVAL_OPTIONS.map((opt) => ({
                  value: String(opt.hours),
                  label: opt.label,
                }))}
                onChange={(val) => updateSettings({ updateCheckIntervalHours: Number(val) })}
              />

              <button
                type="button"
                disabled={updateChecking || updateApplying}
                onClick={() => void runSharedUpdateCheck()}
                className="vk-pressable px-3 py-1.5 rounded-xl font-medium border inline-flex items-center gap-1.5 disabled:opacity-50"
                style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-solid)' }}
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${updateChecking ? 'animate-spin motion-reduce:animate-none' : ''}`}
                />
                {updateChecking ? '检查中…' : '立即检查更新'}
              </button>
            </div>
          </div>

          {updateError && (
            <div
              className="px-3.5 py-2.5 rounded-xl"
              style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
            >
              检查更新失败：{updateError}
            </div>
          )}

          {updateInfo?.hasUpdate ? (
            <div
              className="p-4 rounded-2xl border space-y-3"
              style={{
                background: 'var(--vk-accent-soft)',
                borderColor: 'var(--vk-accent)',
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold">
                  <DownloadCloud className="w-4 h-4" style={{ color: 'var(--vk-accent)' }} />
                  <span>发现新版本 v{updateInfo.latestVersion}</span>
                </div>

                <div className="flex items-center gap-2">
                  {updateInfo.canOneClickUpdate && (
                    <button
                      type="button"
                      disabled={updateApplying || recordingStatus !== 'idle'}
                      title={recordingStatus !== 'idle' ? '请先停止录音后再更新' : undefined}
                      onClick={() => void runSharedOneClickUpdate(updateInfo)}
                      className="vk-pressable px-3.5 py-1.5 rounded-xl font-semibold text-white inline-flex items-center gap-1.5 disabled:opacity-50"
                      style={{ background: 'var(--vk-accent)' }}
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${updateApplying ? 'animate-spin motion-reduce:animate-none' : ''}`}
                      />
                      {updateApplying
                        ? updateInfo.source === 'desktop-github'
                          ? (updateProgress?.percent ?? 0) >= 100
                            ? '安装中，完成后自动重启…'
                            : `下载中 ${updateProgress?.percent ?? 0}%`
                          : '正在刷新…'
                        : `更新到 v${updateInfo.latestVersion}`}
                    </button>
                  )}

                  {updateInfo.releaseUrl && (
                    <button
                      type="button"
                      onClick={() => void bridge.openExternalUrl(updateInfo.releaseUrl!)}
                      className="vk-pressable px-3 py-1.5 rounded-xl border font-medium"
                      style={{
                        borderColor: 'var(--vk-border)',
                        background: 'var(--vk-surface-solid)',
                      }}
                    >
                      更新日志
                    </button>
                  )}
                </div>
              </div>

              {updateInfo.releaseNotes && (
                <div
                  className="text-[11px] leading-relaxed whitespace-pre-line max-h-40 overflow-y-auto"
                  style={{ color: 'var(--vk-text-secondary)' }}
                >
                  {updateInfo.releaseNotes}
                </div>
              )}

              {updateApplying && updateProgress && updateProgress.totalBytes > 0 && (
                <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--vk-surface-solid)' }}>
                  <div
                    className="h-full transition-all"
                    style={{ width: `${updateProgress.percent}%`, background: 'var(--vk-accent)' }}
                  />
                </div>
              )}
            </div>
          ) : updateInfo && !updateError ? (
            <div
              className="px-3.5 py-2.5 rounded-xl inline-flex items-center gap-2 font-medium"
              style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>当前 v{updateInfo.currentVersion} 已是最新版本</span>
            </div>
          ) : null}
        </div>
      </div>
    </motion.div>
  );
}
