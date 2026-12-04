import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MotionConfig } from 'motion/react';
import {
  Mic,
  Sparkles,
  LayoutTemplate,
  History,
  Settings,
  Cable,
  AudioWaveform,
  Sun,
  Moon,
  Monitor,
} from 'lucide-react';
import { getPlatformBridge } from './services/platform';
import { isTauriEnvironment } from './services/platform/platform-bridge';
import {
  pauseRecordingSession,
  resumeRecordingSession,
  startRecordingSession,
  stopRecordingSession,
} from './services/recording-controller';
import { useAppStore, type ActiveNavTab } from './store/app-store';
import { useRuntimeStore } from './store/runtime-store';
import { DraggablePillShell } from './components/SpringPrimitives';
import { FloatingPill } from './components/FloatingPill';
import { StudioView } from './components/StudioView';
import { SummaryView } from './components/SummaryView';
import { TemplatesView } from './components/TemplatesView';
import { HistoryView } from './components/HistoryView';
import { SettingsView } from './components/SettingsView';
import { McpConnectView } from './components/McpConnectView';

const NAV_ITEMS: Array<{ id: ActiveNavTab; label: string; icon: typeof Mic }> = [
  { id: 'studio', label: '录音室', icon: Mic },
  { id: 'summary', label: '总结工坊', icon: Sparkles },
  { id: 'templates', label: '模板管理', icon: LayoutTemplate },
  { id: 'history', label: '历史记录', icon: History },
  { id: 'settings', label: '服务与配置', icon: Settings },
  { id: 'mcp', label: 'Agent 联动', icon: Cable },
];

function resolveThemeName(settingTheme: 'system' | 'light' | 'dark'): 'light' | 'dark' {
  if (settingTheme === 'light' || settingTheme === 'dark') return settingTheme;
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

/**
 * 隔离高频状态向桌面端独立悬浮窗推送的订阅器：避免根组件 `App` 随 20fps 波形电平重渲染全部导航与主视图。
 */
function DesktopOverlaySync() {
  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const recordingDurationMs = useRuntimeStore((s) => s.recordingDurationMs);
  const micLevel = useRuntimeStore((s) => s.micLevel);
  const sysLevel = useRuntimeStore((s) => s.sysLevel);
  const pipelineError = useRuntimeStore((s) => s.pipelineError);

  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const liveSttEnabled = useAppStore((s) => s.settings.liveSttEnabled);
  const liveTranslateEnabled = useAppStore((s) => s.settings.liveTranslateEnabled);
  const themeSetting = useAppStore((s) => s.settings.theme);

  const lastSyncRef = useRef(0);
  const trailingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const recentSegments = activeSession?.segments.slice(-5) ?? [];
  const lastSegKey = recentSegments.map((s) => `${s.id}:${s.translation ?? ''}`).join('|');

  useEffect(() => {
    const emitNow = () => {
      lastSyncRef.current = Date.now();
      void import('@tauri-apps/api/event').then(({ emit }) =>
        emit('vk-overlay-state', {
          recordingStatus,
          recordingDurationMs,
          micLevel,
          sysLevel,
          liveSttEnabled,
          liveTranslateEnabled,
          recentSegments,
          pipelineError,
          theme: resolveThemeName(themeSetting),
        }),
      );
    };

    if (trailingTimerRef.current) {
      clearTimeout(trailingTimerRef.current);
      trailingTimerRef.current = null;
    }

    const elapsed = Date.now() - lastSyncRef.current;
    if (elapsed >= 150 || recordingStatus !== 'recording') {
      emitNow();
    } else {
      trailingTimerRef.current = setTimeout(() => {
        trailingTimerRef.current = null;
        emitNow();
      }, 150 - elapsed);
    }

    return () => {
      if (trailingTimerRef.current) {
        clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = null;
      }
    };
  }, [
    recordingStatus,
    recordingDurationMs,
    micLevel,
    sysLevel,
    pipelineError,
    liveSttEnabled,
    liveTranslateEnabled,
    themeSetting,
    lastSegKey,
  ]);

  return null;
}

/**
 * 在非「录音室」页签下展示重要流水线错误/上限停录提醒，避免后台触发 2 小时上限停录时用户无感知。
 */
function NonStudioPipelineAlert() {
  const pipelineError = useRuntimeStore((s) => s.pipelineError);
  const pipelineMessage = useRuntimeStore((s) => s.pipelineMessage);
  const setPipelineStatus = useRuntimeStore((s) => s.setPipelineStatus);

  if (!pipelineError) return null;

  return (
    <div
      className="mb-3 px-4 py-2.5 rounded-xl text-xs font-medium border flex items-center justify-between gap-2 shrink-0"
      style={{
        background: 'var(--vk-red-soft)',
        color: 'var(--vk-red)',
        borderColor: 'var(--vk-red)',
      }}
    >
      <span>{pipelineError}</span>
      <button
        type="button"
        onClick={() => setPipelineStatus(pipelineMessage, null)}
        className="underline shrink-0"
      >
        关闭
      </button>
    </div>
  );
}

export function App() {
  const activeTab = useAppStore((s) => s.activeTab);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const theme = useAppStore((s) => s.settings.theme);
  const showFloatingPill = useAppStore((s) => s.settings.showFloatingPill);
  const minimizeToTray = useAppStore((s) => s.settings.minimizeToTray);
  const globalShortcut = useAppStore((s) => s.settings.globalShortcut);
  const templates = useAppStore((s) => s.templates);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const setSessions = useAppStore((s) => s.setSessions);

  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);

  const isDesktop = isTauriEnvironment();
  const pipWinRef = useRef<Window | null>(null);
  const [pipContainer, setPipContainer] = useState<HTMLElement | null>(null);

  const visibleNavItems = isDesktop
    ? NAV_ITEMS
    : NAV_ITEMS.filter((item) => item.id !== 'mcp');

  useEffect(() => {
    if (!isDesktop && activeTab === 'mcp') {
      setActiveTab('studio');
    }
  }, [isDesktop, activeTab, setActiveTab]);

  // 启动时从磁盘 / IndexedDB 恢复持久化历史录音会话（并在 Web 端自动打捞因崩溃/关标签留下的孤儿分块）
  useEffect(() => {
    const bridge = getPlatformBridge();
    void (async () => {
      try {
        const loaded = await bridge.loadSessions();
        if (loaded.length > 0) {
          setSessions(loaded);
        }
        if (!isDesktop && bridge.recoverOrphanRecordings) {
          const recovered = await bridge.recoverOrphanRecordings();
          if (recovered.length > 0) {
            for (const item of recovered) {
              const existing = useAppStore.getState().sessions.find((s) => s.id === item.sessionId);
              if (existing) {
                const updated = {
                  ...existing,
                  durationMs: Math.max(existing.durationMs, item.durationMs),
                  wavSizeBytes: item.wavSizeBytes,
                };
                useAppStore.getState().upsertSession(updated);
                await bridge.saveSessionData(item.sessionId, JSON.stringify(updated, null, 2));
              }
            }
            useRuntimeStore
              .getState()
              .setPipelineStatus(
                `已自动恢复 ${recovered.length} 条上次未正常结束的浏览器录音音频，可在「历史记录」回放或重新转写`,
                null,
              );
          }
        }
      } catch {
        // 忽略无可用存储环境
      }
    })();
  }, [isDesktop, setSessions]);

  // 同步浅色/深色主题（含置顶 PiP 窗口）
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const resolved = resolveThemeName(theme);
      root.setAttribute('data-theme', resolved);
      if (pipWinRef.current && !pipWinRef.current.closed) {
        pipWinRef.current.document.documentElement.setAttribute('data-theme', resolved);
      }
    };
    apply();
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [theme]);

  const handleOpenPipWindow = async (): Promise<boolean> => {
    if (!('documentPictureInPicture' in window)) {
      return false;
    }
    try {
      if (pipWinRef.current && !pipWinRef.current.closed) {
        pipWinRef.current.focus();
        return true;
      }
      // @ts-expect-error Document Picture-in-Picture API
      const pipWin: Window = await window.documentPictureInPicture.requestWindow({
        width: 420,
        height: 340,
      });
      pipWinRef.current = pipWin;

      const currentTheme = document.documentElement.getAttribute('data-theme') || 'light';
      pipWin.document.documentElement.setAttribute('data-theme', currentTheme);
      document.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => {
        pipWin.document.head.appendChild(node.cloneNode(true));
      });

      pipWin.document.body.style.margin = '0';
      pipWin.document.body.style.padding = '8px';
      pipWin.document.body.style.background = 'var(--vk-bg)';

      const mount = pipWin.document.createElement('div');
      pipWin.document.body.appendChild(mount);
      setPipContainer(mount);

      pipWin.addEventListener('pagehide', () => {
        pipWinRef.current = null;
        setPipContainer(null);
      });
      return true;
    } catch {
      return false;
    }
  };

  // 启动时将系统设置（托盘/快捷键）同步至桌面原生后端（已与模板变更解耦）
  useEffect(() => {
    if (!isDesktop) return;
    const bridge = getPlatformBridge();
    void bridge.setMinimizeToTray(minimizeToTray);
    if (globalShortcut.trim()) {
      void bridge.updateGlobalShortcut(globalShortcut).catch((err) => {
        useRuntimeStore
          .getState()
          .setPipelineStatus(
            null,
            `快捷键注册失败：${err instanceof Error ? err.message : String(err)}`,
          );
      });
    }
  }, [isDesktop, minimizeToTray, globalShortcut]);

  // 模板变更时同步完整模板列表到 templates.json（支持内置模板修改与删除）
  useEffect(() => {
    if (!isDesktop) return;
    void getPlatformBridge().saveTemplatesToDisk(JSON.stringify(templates));
  }, [isDesktop, templates]);

  // 监听桌面全局快捷键 / 托盘菜单 / 独立悬浮窗操作 / 采集异常事件
  useEffect(() => {
    if (!isDesktop) return;
    let unlistenShortcut: (() => void) | undefined;
    let unlistenOverlay: (() => void) | undefined;
    let unlistenAudioErr: (() => void) | undefined;
    let unlistenAudioLimit: (() => void) | undefined;
    let unlistenShortcutErr: (() => void) | undefined;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      unlistenShortcut = await listen('vk-toggle-recording-shortcut', () => {
        const status = useRuntimeStore.getState().recordingStatus;
        if (status === 'idle') {
          void startRecordingSession();
        } else {
          void stopRecordingSession();
        }
      });
      unlistenAudioErr = await listen<string>('vk-audio-error', (ev) => {
        useRuntimeStore.getState().setPipelineStatus(null, ev.payload);
      });
      unlistenAudioLimit = await listen<number>('vk-audio-limit-reached', () => {
        if (useRuntimeStore.getState().recordingStatus !== 'idle') {
          void stopRecordingSession({ reason: 'limit-reached' });
        }
      });
      unlistenShortcutErr = await listen<string>('vk-shortcut-error', (ev) => {
        useRuntimeStore.getState().setPipelineStatus(null, ev.payload);
      });
      unlistenOverlay = await listen<string>('vk-overlay-action', (ev) => {
        const s = useAppStore.getState();
        switch (ev.payload) {
          case 'pause':
            void pauseRecordingSession();
            break;
          case 'resume':
            void resumeRecordingSession();
            break;
          case 'stop':
            void stopRecordingSession();
            break;
          case 'toggle-stt':
            s.updateSettings({ liveSttEnabled: !s.settings.liveSttEnabled });
            break;
          case 'toggle-translate':
            s.updateSettings({ liveTranslateEnabled: !s.settings.liveTranslateEnabled });
            break;
        }
      });
    });
    return () => {
      unlistenShortcut?.();
      unlistenOverlay?.();
      unlistenAudioErr?.();
      unlistenAudioLimit?.();
      unlistenShortcutErr?.();
    };
  }, [isDesktop]);

  return (
    <MotionConfig reducedMotion="user">
      {isDesktop && <DesktopOverlaySync />}
      <div className="h-screen w-screen flex flex-col md:flex-row overflow-hidden" style={{ background: 'var(--vk-bg)' }}>
        {/* 左侧/移动端顶部 导航栏 */}
        <aside className="vk-sidebar-material w-full md:w-56 shrink-0 flex flex-col justify-between p-3 md:p-4 border-b md:border-b-0">
          <div className="space-y-3 md:space-y-6">
            <div className="flex items-center justify-between md:justify-start gap-2.5 px-2 pt-1">
              <div className="flex items-center gap-2.5">
                <div
                  className="w-9 h-9 rounded-2xl flex items-center justify-center text-white shadow-sm shrink-0"
                  style={{ background: 'linear-gradient(135deg, #0a84ff, #5e5ce6)' }}
                >
                  <AudioWaveform className="w-5 h-5" />
                </div>
                <div>
                  <h1 className="vk-display-title text-base">语音厨房</h1>
                  <div className="vk-caption" style={{ color: 'var(--vk-text-tertiary)' }}>
                    Voice Kitchen · {isDesktop ? '桌面端' : 'Web 版'}
                  </div>
                </div>
              </div>
            </div>

            <nav className="flex md:flex-col gap-1 overflow-x-auto pb-1 md:pb-0" aria-label="主导航">
              {visibleNavItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveTab(item.id)}
                    className="vk-pressable shrink-0 md:w-full flex items-center gap-2 px-3 py-2 md:py-2.5 rounded-xl text-sm font-medium text-left"
                    style={{
                      background: active ? 'var(--vk-accent-soft)' : 'transparent',
                      color: active ? 'var(--vk-accent)' : 'var(--vk-text-primary)',
                    }}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="hidden md:block space-y-2.5">
            <div
              className="flex items-center justify-between gap-1 p-1 rounded-xl border"
              style={{ background: 'var(--vk-surface-subtle)', borderColor: 'var(--vk-border)' }}
              title="切换外观"
            >
              {[
                { id: 'system' as const, icon: Monitor, label: '自动' },
                { id: 'light' as const, icon: Sun, label: '浅色' },
                { id: 'dark' as const, icon: Moon, label: '深色' },
              ].map((m) => {
                const Icon = m.icon;
                const active = theme === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => updateSettings({ theme: m.id })}
                    className="vk-pressable flex-1 py-1 rounded-lg text-[11px] font-medium inline-flex items-center justify-center gap-1"
                    style={{
                      background: active ? 'var(--vk-surface-solid)' : 'transparent',
                      color: active ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                    }}
                  >
                    <Icon className="w-3 h-3" />
                    {m.label}
                  </button>
                );
              })}
            </div>

            <div
              className="p-3 rounded-2xl text-xs leading-relaxed border"
              style={{
                background: 'var(--vk-surface-subtle)',
                borderColor: 'var(--vk-border)',
                color: 'var(--vk-text-secondary)',
              }}
            >
              录音、STT、AI 三子系统彼此独立解耦，按需配置即可立即可用。
            </div>
          </div>
        </aside>

        {/* 主工作区 */}
        <main className="flex-1 min-w-0 p-3 md:p-5 overflow-hidden relative flex flex-col">
          {activeTab !== 'studio' && <NonStudioPipelineAlert />}
          <div className="flex-1 min-h-0">
            {activeTab === 'studio' && <StudioView onOpenPip={handleOpenPipWindow} />}
            {activeTab === 'summary' && <SummaryView />}
            {activeTab === 'templates' && <TemplatesView />}
            {activeTab === 'history' && <HistoryView />}
            {activeTab === 'settings' && <SettingsView />}
            {isDesktop && activeTab === 'mcp' && <McpConnectView />}
          </div>

          {/* Web 端录音时若未弹出系统 PiP 窗，自动显示页内可拖拽悬浮胶囊 */}
          {!isDesktop && showFloatingPill && recordingStatus !== 'idle' && !pipContainer && (
            <div className="fixed bottom-24 right-8 z-50">
              <DraggablePillShell>
                <FloatingPill />
              </DraggablePillShell>
            </div>
          )}

          {/* 浏览器 Document Picture-in-Picture 真实 React 置顶窗 */}
          {pipContainer && createPortal(<FloatingPill isPipWindow defaultExpanded />, pipContainer)}
        </main>
      </div>
    </MotionConfig>
  );
}

export default App;
