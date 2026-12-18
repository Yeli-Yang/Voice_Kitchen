import { useState } from 'react';
import { motion } from 'motion/react';
import { getPlatformBridge } from '../../services/platform';
import {
  isAiEntryFailoverEligible,
  listAllAiProviders,
} from '../../services/provider-registry';
import { useAppStore } from '../../store/app-store';
import { useProviderSlice } from '../../store/useProviderSlice';
import {
  clearPersistedAppCache,
  createInitialAiConfigs,
  createInitialSearchConfigs,
  createInitialSttConfigs,
  DEFAULT_WEB_SEARCH_SETTINGS,
  getDefaultSttProvider,
} from '../../store/persistence';
import { useRuntimeStore } from '../../store/runtime-store';
import {
  APPLE_SPRING_CRISP,
  AppleConfirmDialog,
  AppleSelect,
  AppleSwitch,
} from '../SpringPrimitives';

export function SystemSettingsPanel() {
  const bridge = getPlatformBridge();
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const clearSessions = useAppStore((s) => s.clearSessions);
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const retranscribingSessionId = useRuntimeStore((s) => s.retranscribingSessionId);
  const importingAudio = useRuntimeStore((s) => s.importingAudio);
  const summarizingSessionId = useRuntimeStore((s) => s.summarizingSessionId);
  const [shortcutInput, setShortcutInput] = useState(settings.globalShortcut);
  const [captureShortcutInput, setCaptureShortcutInput] = useState(
    settings.screenCaptureShortcut || 'Alt+A',
  );
  const providerSlice = useProviderSlice();
  const isWindowsDesktop = bridge.isDesktop && bridge.platformName === 'windows';
  const eligibleVisionModels = listAllAiProviders(providerSlice, bridge.isDesktop).filter(
    (entry) => entry.baseId !== 'claude-code-mcp' && isAiEntryFailoverEligible(entry, bridge.isDesktop),
  );
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [purging, setPurging] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);

  const isMac = bridge.platformName === 'macos';
  const isBusy =
    recordingStatus !== 'idle' ||
    importingAudio ||
    Boolean(retranscribingSessionId) ||
    Boolean(summarizingSessionId);

  const executePurgeForUninstall = async () => {
    setConfirmPurge(false);
    if (purging || isBusy) return;
    setErrMsg(null);
    setStatusMsg(null);
    setPurging(true);
    try {
      await bridge.setAutoStart(false).catch(() => {});
      await bridge.purgeAllLocalData?.({ moveAppToTrash: isMac });
      clearPersistedAppCache();
      useAppStore.setState((prev) => ({
        sttConfigs: createInitialSttConfigs(bridge.isDesktop),
        customSttProviders: [],
        sttFailoverChain: [],
        activeSttId: getDefaultSttProvider(bridge.isDesktop),
        aiConfigs: createInitialAiConfigs(),
        customAiProviders: [],
        aiFailoverChain: [],
        searchConfigs: createInitialSearchConfigs(),
        customSearchProviders: [],
        searchFailoverChain: [],
        sessions: [],
        activeSessionId: null,
        settings: {
          ...prev.settings,
          autoStart: false,
          glossaryGroups: [],
          translationAiProviderKey: '',
          webSearch: { ...DEFAULT_WEB_SEARCH_SETTINGS },
        },
      }));
      try {
        window.localStorage?.clear();
        window.sessionStorage?.clear();
      } catch {
        // ignore
      }
      clearPersistedAppCache();
      clearSessions([]);
      setStatusMsg(
        isMac
          ? '全部本地数据、配置与自启动项已清空，正在将 VisionKitchen.app 移入废纸篓并退出…'
          : '全部本地数据、配置与开机自启项已清空；现在可正常卸载 Vision Kitchen。',
      );
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setPurging(false);
    }
  };

  const handleToggleAutoStart = (val: boolean) => {
    setErrMsg(null);
    updateSettings({ autoStart: val });
    void bridge.setAutoStart(val).catch((err) => {
      updateSettings({ autoStart: !val });
      setErrMsg(err instanceof Error ? err.message : String(err));
    });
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

        <div
          onClick={() => updateSettings({ filterFillerWords: !(settings.filterFillerWords ?? true) })}
          className="flex items-center justify-between gap-3 p-3.5 rounded-xl border cursor-pointer select-none"
          style={{ borderColor: 'var(--vk-border)' }}
        >
          <div>
            <div className="font-semibold">过滤 STT 语气词</div>
            <div style={{ color: 'var(--vk-text-secondary)' }}>
              自动过滤中 / 英 / 日 / 意语中的「嗯、额、um、えーと、ehm」等填充词
            </div>
          </div>
          <AppleSwitch
            ariaLabel="过滤 STT 语气词"
            checked={settings.filterFillerWords ?? true}
            onChange={(val) => updateSettings({ filterFillerWords: val })}
          />
        </div>

        <div
          className="p-3.5 rounded-xl border space-y-3 select-none"
          style={{ borderColor: 'var(--vk-border)' }}
        >
          <div
            onClick={() =>
              updateSettings({ liveRefinementEnabled: !(settings.liveRefinementEnabled ?? true) })
            }
            className="flex items-center justify-between gap-3 cursor-pointer"
          >
            <div>
              <div className="font-semibold">AI 实时精修（合句纠错）</div>
              <div style={{ color: 'var(--vk-text-secondary)' }}>
                后台每 4–5 句自动合并机械断句、修正错词与数字，并校准实时译文（手动改过的句子跳过）
              </div>
            </div>
            <AppleSwitch
              ariaLabel="AI 实时精修（合句纠错）"
              checked={settings.liveRefinementEnabled ?? true}
              onChange={(val) => updateSettings({ liveRefinementEnabled: val })}
            />
          </div>

          {(settings.liveRefinementEnabled ?? true) && (
            <div
              onClick={() =>
                updateSettings({
                  liveRefinementAudioEnabled: !(settings.liveRefinementAudioEnabled ?? true),
                })
              }
              className="flex items-center justify-between gap-3 pt-2.5 pl-3 border-t cursor-pointer"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <div>
                <div className="font-medium">附带原声校准</div>
                <div style={{ color: 'var(--vk-text-secondary)' }}>
                  附带对应十几秒原声，靠真实发音救回听岔的生僻词（自动优先音频多模态模型，不支持时退回纯文本）
                </div>
              </div>
              <AppleSwitch
                size="sm"
                ariaLabel="附带原声校准"
                checked={settings.liveRefinementAudioEnabled ?? true}
                onChange={(val) => updateSettings({ liveRefinementAudioEnabled: val })}
              />
            </div>
          )}
        </div>

        {!bridge.isDesktop && (
          <div
            onClick={() => updateSettings({ sessionOnlyKeys: !settings.sessionOnlyKeys })}
            className="flex items-center justify-between gap-3 p-3.5 rounded-xl border cursor-pointer select-none"
            style={{ borderColor: 'var(--vk-border)' }}
          >
            <div>
              <div className="font-semibold">仅本次会话保存 API Key</div>
              <div style={{ color: 'var(--vk-text-secondary)' }}>
                关闭标签页后自动清除 API Key
              </div>
            </div>
            <AppleSwitch
              ariaLabel="仅本次会话保存 API Key"
              checked={Boolean(settings.sessionOnlyKeys)}
              onChange={(val) => updateSettings({ sessionOnlyKeys: val })}
            />
          </div>
        )}

        {bridge.isDesktop && (
          <>
            <div
              onClick={() => handleToggleAutoStart(!settings.autoStart)}
              className="flex items-center justify-between p-3.5 rounded-xl border cursor-pointer select-none"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              <span className="font-semibold">开机自启动</span>
              <AppleSwitch
                ariaLabel="开机自启动"
                checked={settings.autoStart}
                onChange={handleToggleAutoStart}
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
              <span className="font-semibold">录音时显示悬浮窗</span>
              <AppleSwitch
                ariaLabel="录音时显示悬浮窗"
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
                className="vk-input w-full px-2.5 py-1.5 rounded-lg font-mono"
              />
            </label>

            {isWindowsDesktop && (
              <>
                <label
                  className="block p-3.5 rounded-xl border space-y-1.5"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">一键抓屏分析快捷键（Beta）</span>
                    {captureShortcutInput.trim() !== (settings.screenCaptureShortcut || 'Alt+A') && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={async () => {
                          const next = captureShortcutInput.trim();
                          setErrMsg(null);
                          try {
                            await bridge.updateCaptureShortcut?.(next);
                            updateSettings({ screenCaptureShortcut: next });
                            setStatusMsg(next ? `抓屏快捷键已更新为 ${next}` : '已关闭抓屏全局快捷键');
                          } catch (err) {
                            setErrMsg(err instanceof Error ? err.message : '抓屏快捷键注册失败');
                            setCaptureShortcutInput(settings.screenCaptureShortcut || 'Alt+A');
                          }
                        }}
                        className="text-[11px] font-semibold"
                        style={{ color: 'var(--vk-accent)' }}
                      >
                        应用
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    value={captureShortcutInput}
                    onChange={(e) => setCaptureShortcutInput(e.target.value)}
                    placeholder="默认 Alt+A（留空关闭）"
                    className="vk-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                  />
                </label>

                <div
                  className="p-3.5 rounded-xl border space-y-1.5"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <span className="font-semibold block">视觉分析 Model（抓屏专用）</span>
                  <AppleSelect
                    ariaLabel="视觉分析 Model"
                    size="sm"
                    className="w-full"
                    value={settings.visionAiProviderKey || ''}
                    options={[
                      { value: '', label: '沿用主用 Model（默认）' },
                      ...eligibleVisionModels.map((m) => ({
                        value: m.key,
                        label: `${m.name}${m.config.model ? ` · ${m.config.model}` : ''}`,
                      })),
                    ]}
                    onChange={(val) => updateSettings({ visionAiProviderKey: val })}
                  />
                </div>
              </>
            )}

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
                    ? '关闭自启、清空全部本地数据与 API Key，并将 VisionKitchen.app 移入废纸篓（已导出文件不受影响）。'
                    : '关闭开机自启动并删除应用内缓存录音、模板、配置与 API Key（已导出文件不受影响）。'}
                </div>
              </div>
              <button
                type="button"
                disabled={purging || isBusy}
                title={isBusy ? '录音、转写或总结进行中，暂不可清理本地数据' : undefined}
                onClick={() => setConfirmPurge(true)}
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

      <AppleConfirmDialog
        open={confirmPurge}
        title={isMac ? 'macOS 一键纯净卸载' : '清理全部本地数据'}
        message={
          isMac
            ? '将关闭开机自启动、彻底清空应用内部缓存录音、转写稿、模板、配置与保存的 API Key，并自动把 VisionKitchen.app 移入废纸篓后退出。（已导出的 WAV / Markdown / PDF 成品文件不受影响）'
            : '将关闭开机自启动，并删除应用内缓存的录音、转写稿、模板、配置与保存的 API Key。（已导出的 WAV / Markdown / PDF 成品文件不受影响）'
        }
        confirmLabel={isMac ? '确认卸载' : '确认清理'}
        destructive
        onConfirm={() => void executePurgeForUninstall()}
        onCancel={() => setConfirmPurge(false)}
      />
    </motion.div>
  );
}
