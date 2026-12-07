import { useState } from 'react';
import { motion } from 'motion/react';
import { getPlatformBridge } from '../../services/platform';
import { useAppStore } from '../../store/app-store';
import { APPLE_SPRING_CRISP, AppleSelect, AppleSwitch } from '../SpringPrimitives';

export function SystemSettingsPanel() {
  const bridge = getPlatformBridge();
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const clearSessions = useAppStore((s) => s.clearSessions);
  const [shortcutInput, setShortcutInput] = useState(settings.globalShortcut);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [purging, setPurging] = useState(false);

  const isMac = bridge.platformName === 'macos';

  const handlePurgeForUninstall = async () => {
    if (purging) return;
    const confirmed = window.confirm(
      isMac
        ? '确定执行 macOS 一键纯净卸载吗？\n\n将关闭开机自启动、彻底清空应用内部缓存录音、模板、配置与保存的 API 密钥，并自动把 VoiceKitchen.app 移入废纸篓后退出。\n（存放在「文档/VoiceKitchen Exports」或任意位置已导出的 WAV / MD / PDF 成品文件不受任何影响）'
        : '确定彻底清理所有本地数据吗？\n\n将关闭开机自启动，并删除应用内缓存的录音、逐字稿、模板、配置与保存的 API 密钥。\n（存放在「文档/VoiceKitchen Exports」或任意位置已导出的 WAV / MD / PDF 成品文件不受任何影响）',
    );
    if (!confirmed) return;
    setErrMsg(null);
    setStatusMsg(null);
    setPurging(true);
    try {
      await bridge.setAutoStart(false).catch(() => {});
      updateSettings({ autoStart: false });
      try {
        window.localStorage?.clear();
        window.sessionStorage?.clear();
      } catch {
        // ignore
      }
      await bridge.purgeAllLocalData?.({ moveAppToTrash: isMac });
      clearSessions([]);
      setStatusMsg(
        isMac
          ? '全部本地数据、配置与自启动项已清空，正在将 VoiceKitchen.app 移入废纸篓并退出…'
          : '全部本地数据、配置与开机自启项已清空；现在可正常卸载 VoiceKitchen。',
      );
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setPurging(false);
    }
  };

  const applyShortcut = async () => {
    const trimmed = shortcutInput.trim();
    if (!trimmed || trimmed === settings.globalShortcut) return;
    setErrMsg(null);
    setStatusMsg(null);
    try {
      await bridge.updateGlobalShortcut(trimmed);
      updateSettings({ globalShortcut: trimmed });
      setStatusMsg('快捷键已更新');
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING_CRISP}
      className="vk-card p-5 space-y-4 text-xs"
    >
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="block p-3.5 rounded-xl border space-y-1.5" style={{ borderColor: 'var(--vk-border)' }}>
          <span className="font-semibold block">外观模式</span>
          <AppleSelect
            ariaLabel="外观模式"
            size="md"
            className="w-full"
            value={settings.theme}
            options={[
              { value: 'system', label: '跟随系统' },
              { value: 'light', label: '浅色' },
              { value: 'dark', label: '深色' },
            ]}
            onChange={(val) => updateSettings({ theme: val as 'system' | 'light' | 'dark' })}
          />
        </div>

        {!bridge.isDesktop && (
          <div
            onClick={() => updateSettings({ sessionOnlyKeys: !settings.sessionOnlyKeys })}
            className="flex items-center justify-between gap-3 p-3.5 rounded-xl border cursor-pointer select-none"
            style={{ borderColor: 'var(--vk-border)' }}
          >
            <div>
              <div className="font-semibold">仅当前会话保存密钥</div>
              <div style={{ color: 'var(--vk-text-secondary)' }}>
                关闭标签页自动清除密钥
              </div>
            </div>
            <AppleSwitch
              ariaLabel="仅当前会话保存密钥"
              checked={Boolean(settings.sessionOnlyKeys)}
              onChange={(val) => updateSettings({ sessionOnlyKeys: val })}
            />
          </div>
        )}

        {bridge.isDesktop && (
          <>
            <div
              onClick={() => {
                const val = !settings.autoStart;
                updateSettings({ autoStart: val });
                void bridge.setAutoStart(val).catch((err) => {
                  setErrMsg(err instanceof Error ? err.message : String(err));
                });
              }}
              className="flex items-center justify-between p-3.5 rounded-xl border cursor-pointer select-none"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <span className="font-semibold">开机自启动</span>
              <AppleSwitch
                ariaLabel="开机自启动"
                checked={settings.autoStart}
                onChange={(val) => {
                  updateSettings({ autoStart: val });
                  void bridge.setAutoStart(val).catch((err) => {
                    setErrMsg(err instanceof Error ? err.message : String(err));
                  });
                }}
              />
            </div>

            <div
              onClick={() => {
                const val = !settings.minimizeToTray;
                updateSettings({ minimizeToTray: val });
                void bridge.setMinimizeToTray(val);
              }}
              className="flex items-center justify-between p-3.5 rounded-xl border cursor-pointer select-none"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <span className="font-semibold">关闭窗口时最小化到托盘</span>
              <AppleSwitch
                ariaLabel="关闭窗口时最小化到托盘"
                checked={settings.minimizeToTray}
                onChange={(val) => {
                  updateSettings({ minimizeToTray: val });
                  void bridge.setMinimizeToTray(val);
                }}
              />
            </div>

            <div
              onClick={() => updateSettings({ showFloatingPill: !settings.showFloatingPill })}
              className="flex items-center justify-between p-3.5 rounded-xl border cursor-pointer select-none"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <span className="font-semibold">录音时显示置顶悬浮窗</span>
              <AppleSwitch
                ariaLabel="录音时显示置顶悬浮窗"
                checked={settings.showFloatingPill}
                onChange={(val) => updateSettings({ showFloatingPill: val })}
              />
            </div>

            <label
              className="block p-3.5 rounded-xl border space-y-1.5"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold">全局开始/停止录音快捷键</span>
                {shortcutInput.trim() !== settings.globalShortcut && (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void applyShortcut()}
                    className="text-[11px] font-semibold"
                    style={{ color: 'var(--vk-accent)' }}
                  >
                    应用
                  </button>
                )}
              </div>
              <input
                type="text"
                value={shortcutInput}
                onChange={(e) => setShortcutInput(e.target.value)}
                onBlur={() => {
                  if (shortcutInput !== settings.globalShortcut) void applyShortcut();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void applyShortcut();
                }}
                className="w-full px-2.5 py-1.5 rounded-lg border bg-transparent font-mono"
                style={{ borderColor: 'var(--vk-border)' }}
              />
            </label>

            <div
              className="md:col-span-2 p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3"
              style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
            >
              <div className="space-y-0.5">
                <div className="font-semibold">
                  {isMac ? 'macOS 一键纯净卸载' : '纯净卸载准备 · 清理全部本地数据'}
                </div>
                <div style={{ color: 'var(--vk-text-secondary)' }}>
                  {isMac
                    ? '关闭自启、清空全部本地数据/密钥，并自动把 VoiceKitchen.app 移入废纸篓（已导出文件完整保留）。'
                    : '关闭开机自启动并删除应用内缓存录音、模板、配置与密钥（已导出文件完整保留）。'}
                </div>
              </div>
              <button
                type="button"
                disabled={purging}
                onClick={() => void handlePurgeForUninstall()}
                className="vk-pressable px-3 py-1.5 rounded-xl font-semibold border shrink-0 disabled:opacity-50"
                style={{
                  borderColor: 'var(--vk-red)',
                  background: 'var(--vk-red-soft)',
                  color: 'var(--vk-red)',
                }}
              >
                {purging ? '处理中…' : isMac ? '一键纯净卸载' : '清理全部本地数据'}
              </button>
            </div>
          </>
        )}
      </div>

      {errMsg && (
        <div
          className="px-3 py-2 rounded-xl font-medium"
          style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
        >
          {errMsg}
        </div>
      )}
      {statusMsg && !errMsg && (
        <div
          className="px-3 py-2 rounded-xl font-medium"
          style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
        >
          {statusMsg}
        </div>
      )}
    </motion.div>
  );
}
