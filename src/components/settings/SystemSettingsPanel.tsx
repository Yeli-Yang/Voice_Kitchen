import { useState } from 'react';
import { motion } from 'motion/react';
import { getPlatformBridge } from '../../services/platform';
import { useAppStore } from '../../store/app-store';
import { APPLE_SPRING_CRISP } from '../SpringPrimitives';

export function SystemSettingsPanel() {
  const bridge = getPlatformBridge();
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const [shortcutInput, setShortcutInput] = useState(settings.globalShortcut);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const applyShortcut = async () => {
    setErrMsg(null);
    setStatusMsg(null);
    updateSettings({ globalShortcut: shortcutInput });
    try {
      await bridge.updateGlobalShortcut(shortcutInput);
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
        <label className="block p-3.5 rounded-xl border space-y-1.5" style={{ borderColor: 'var(--vk-border)' }}>
          <span className="font-semibold">外观模式</span>
          <select
            value={settings.theme}
            onChange={(e) =>
              updateSettings({ theme: e.target.value as 'system' | 'light' | 'dark' })
            }
            className="w-full px-2.5 py-1.5 rounded-lg border bg-transparent"
            style={{ borderColor: 'var(--vk-border)' }}
          >
            <option value="system">跟随系统</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </label>

        {!bridge.isDesktop && (
          <label
            className="flex items-center justify-between gap-3 p-3.5 rounded-xl border cursor-pointer"
            style={{ borderColor: 'var(--vk-border)' }}
          >
            <div>
              <div className="font-semibold">仅当前会话保存密钥</div>
              <div style={{ color: 'var(--vk-text-secondary)' }}>
                关闭标签页自动清除密钥
              </div>
            </div>
            <input
              type="checkbox"
              checked={Boolean(settings.sessionOnlyKeys)}
              onChange={(e) => updateSettings({ sessionOnlyKeys: e.target.checked })}
            />
          </label>
        )}

        {bridge.isDesktop && (
          <>
            <label
              className="flex items-center justify-between p-3.5 rounded-xl border cursor-pointer"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <span className="font-semibold">开机自启动</span>
              <input
                type="checkbox"
                checked={settings.autoStart}
                onChange={(e) => {
                  const val = e.target.checked;
                  updateSettings({ autoStart: val });
                  void bridge.setAutoStart(val).catch((err) => {
                    setErrMsg(err instanceof Error ? err.message : String(err));
                  });
                }}
              />
            </label>

            <label
              className="flex items-center justify-between p-3.5 rounded-xl border cursor-pointer"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <span className="font-semibold">关闭窗口时最小化到托盘</span>
              <input
                type="checkbox"
                checked={settings.minimizeToTray}
                onChange={(e) => {
                  const val = e.target.checked;
                  updateSettings({ minimizeToTray: val });
                  void bridge.setMinimizeToTray(val);
                }}
              />
            </label>

            <label
              className="flex items-center justify-between p-3.5 rounded-xl border cursor-pointer"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <span className="font-semibold">录音时显示置顶悬浮窗</span>
              <input
                type="checkbox"
                checked={settings.showFloatingPill}
                onChange={(e) => updateSettings({ showFloatingPill: e.target.checked })}
              />
            </label>

            <label
              className="block p-3.5 rounded-xl border space-y-1.5"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold">全局开始/停止录音快捷键</span>
                {shortcutInput !== settings.globalShortcut && (
                  <button
                    type="button"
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
