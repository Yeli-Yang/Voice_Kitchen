import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MotionConfig } from 'motion/react';
import {
  Mic,
  Sparkles,
  LayoutTemplate,
  History,
  Settings,
  SlidersHorizontal,
  Sun,
  Moon,
  Monitor,
  Info,
} from 'lucide-react';
import { getPlatformBridge } from './services/platform';
import { isTauriEnvironment } from './services/platform/platform-bridge';
import {
  pauseRecordingSession,
  resumeRecordingSession,
  startRecordingSession,
  stopRecordingSession,
} from './services/recording-controller';
import { triggerScreenCaptureAnalysis } from './services/screen-assistant';
import { computeVisionOverlayHeight } from './utils/overlay-layout';
import { getCurrentAppVersion, runSharedUpdateCheck } from './services/updater';
import { useAppStore, type ActiveNavTab } from './store/app-store';
import { useRuntimeStore } from './store/runtime-store';
import { DraggablePillShell } from './components/SpringPrimitives';
import { FloatingPill } from './components/FloatingPill';
import { ErrorBoundary } from './components/ErrorBoundary';
import { OnboardingTour } from './components/OnboardingTour';
import { AppleTooltipHost } from './components/AppleTooltipHost';
import { StudioView } from './components/StudioView';
import { UpdateBanner } from './components/UpdateBanner';

const SummaryView = lazy(() =>
  import('./components/SummaryView').then((m) => ({ default: m.SummaryView })),
);
const TemplatesHubView = lazy(() =>
  import('./components/TemplatesHubView').then((m) => ({ default: m.TemplatesHubView })),
);
const HistoryView = lazy(() =>
  import('./components/HistoryView').then((m) => ({ default: m.HistoryView })),
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView })),
);
const SystemSettingsPanel = lazy(() =>
  import('./components/settings/SystemSettingsPanel').then((m) => ({
    default: m.SystemSettingsPanel,
  })),
);
const AboutView = lazy(() =>
  import('./components/AboutView').then((m) => ({ default: m.AboutView })),
);

const NAV_ITEMS: Array<{ id: ActiveNavTab; label: string; icon: typeof Mic }> = [
  { id: 'studio', label: '录音', icon: Mic },
  { id: 'summary', label: 'AI总结', icon: Sparkles },
  { id: 'history', label: '历史记录', icon: History },
  { id: 'templates', label: '模板与词库', icon: LayoutTemplate },
  { id: 'settings', label: '服务配置', icon: SlidersHorizontal },
];

function resolveThemeName(settingTheme: 'system' | 'light' | 'dark'): 'light' | 'dark' {
  if (settingTheme === 'light' || settingTheme === 'dark') return settingTheme;
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

/**
 * 无重渲染同步器：通过 Zustand `.subscribe()` 与节流定时器向桌面端独立悬浮窗推送状态，零 React 重渲染开销。
 */
function DesktopOverlaySync() {
  useEffect(() => {
    let lastSentAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const emitNow = () => {
      lastSentAt = Date.now();
      const rt = useRuntimeStore.getState();
      const app = useAppStore.getState();
      const activeSession =
        app.sessions.find((s) => s.id === app.activeSessionId) ?? app.sessions[0];
      const recentSegments = activeSession?.segments.slice(-25) ?? [];
      const interimSegments = Object.values(rt.interimSegments).filter(Boolean);
      void import('@tauri-apps/api/event').then(({ emit }) =>
        emit('vk-overlay-state', {
          recordingStatus: rt.recordingStatus,
          recordingDurationMs: rt.recordingDurationMs,
          micLevel: rt.micLevel,
          sysLevel: rt.sysLevel,
          liveSttEnabled: app.settings.liveSttEnabled,
          liveTranslateEnabled: app.settings.liveTranslateEnabled,
          recentSegments,
          interimSegments,
          pipelineError: rt.pipelineError,
          retranscribingSessionId: rt.retranscribingSessionId,
          importingAudio: rt.importingAudio,
          screenAssistant: rt.screenAssistant,
          screenToast: rt.screenToast,
          theme: resolveThemeName(app.settings.theme),
        }),
      );
    };

    const scheduleEmit = () => {
      const rt = useRuntimeStore.getState();
      const elapsed = Date.now() - lastSentAt;
      if (elapsed >= 150 || rt.recordingStatus !== 'recording') {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        emitNow();
      } else if (!timer) {
        timer = setTimeout(() => {
          timer = null;
          emitNow();
        }, 150 - elapsed);
      }
    };

    let unlistenReady: (() => void) | undefined;
    let cancelled = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const fn = await listen('vk-overlay-ready', () => {
        emitNow();
      });
      if (cancelled) {
        fn();
      } else {
        unlistenReady = fn;
      }
    });

    emitNow();
    const unsubRuntime = useRuntimeStore.subscribe(scheduleEmit);
    const unsubApp = useAppStore.subscribe(scheduleEmit);

    return () => {
      cancelled = true;
      unlistenReady?.();
      unsubRuntime();
      unsubApp();
      if (timer) clearTimeout(timer);
    };
  }, []);

  return null;
}

/**
 * 在非「录音室」页签下展示重要流水线错误/设备上限停录提醒，避免后台触发保护性停录时用户无感知。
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
  const updateCheckIntervalHours = useAppStore((s) => s.settings.updateCheckIntervalHours ?? 12);
  const templates = useAppStore((s) => s.templates);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const setSessions = useAppStore((s) => s.setSessions);

  const recordingStatus = useRuntimeStore((s) => s.recordingStatus);
  const hasAppUpdate = useRuntimeStore((s) => Boolean(s.updateInfo?.hasUpdate));

  const isDesktop = isTauriEnvironment();
  const currentVersion = getCurrentAppVersion();
  const pipWinRef = useRef<Window | null>(null);
  const [pipContainer, setPipContainer] = useState<HTMLElement | null>(null);

  const visibleNavItems = NAV_ITEMS;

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

  // 桌面端首帧渲染就绪后再显示主窗口，避免 Win11 WebView2 冷启动暴露未绘制黑帧
  useEffect(() => {
    if (!isDesktop) return;
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        void getPlatformBridge().showMainWindow?.().catch(() => {});
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [isDesktop]);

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

  // 仅在启动时同步一次系统设置（托盘/快捷键/本地 Whisper 真实安装态）至桌面原生后端
  const desktopInitSyncedRef = useRef(false);
  useEffect(() => {
    if (!isDesktop || desktopInitSyncedRef.current) return;
    desktopInitSyncedRef.current = true;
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
    const captureShortcut = useAppStore.getState().settings.screenCaptureShortcut?.trim();
    if (bridge.platformName === 'windows' && bridge.updateCaptureShortcut && captureShortcut) {
      void bridge.updateCaptureShortcut(captureShortcut).catch((err) => {
        useRuntimeStore
          .getState()
          .setPipelineStatus(
            null,
            `抓屏快捷键注册失败：${err instanceof Error ? err.message : String(err)}`,
          );
      });
    }
    if (bridge.getLocalWhisperStatus) {
      void bridge
        .getLocalWhisperStatus()
        .then((st) => {
          const store = useAppStore.getState();
          if (st.installed && st.models.length > 0) {
            const existingModel = store.sttConfigs['local-whisper']?.model?.trim() ?? '';
            const keptModel = st.models.includes(existingModel) ? existingModel : st.models[0];
            store.updateSttConfig('local-whisper', {
              cachedModels: st.models.map((m) => ({
                id: m,
                source: 'local',
                isSpeechModel: true,
              })),
              model: keptModel,
              verified: true,
            });
          } else {
            store.updateSttConfig('local-whisper', {
              cachedModels: undefined,
              verified: undefined,
              lastCheckMessage: undefined,
              lastCheckError: undefined,
            });
            if (store.sttFailoverChain.includes('local-whisper')) {
              store.setSttFailoverChain(
                store.sttFailoverChain.filter((k) => k !== 'local-whisper'),
              );
            }
          }
        })
        .catch(() => {});
    }
  }, [isDesktop, minimizeToTray, globalShortcut]);

  // 模板变更时同步完整模板列表到 templates.json（支持内置模板修改与删除）
  useEffect(() => {
    if (!isDesktop) return;
    void getPlatformBridge().saveTemplatesToDisk(JSON.stringify(templates));
  }, [isDesktop, templates]);

  // Web 端快捷键支持 Ctrl/Cmd + Shift + R 开始/停止录音
  useEffect(() => {
    if (isDesktop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'r') {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        e.preventDefault();
        const status = useRuntimeStore.getState().recordingStatus;
        if (status === 'idle') {
          void startRecordingSession().catch((err) => {
            useRuntimeStore
              .getState()
              .setPipelineStatus(null, err instanceof Error ? err.message : String(err));
          });
        } else {
          void stopRecordingSession().catch(() => {});
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDesktop]);

  // 定时自动版本检查（0 表示仅手动检查）
  useEffect(() => {
    if (updateCheckIntervalHours <= 0) return;
    const initTimer = setTimeout(() => {
      void runSharedUpdateCheck({ silent: true });
    }, 3000);
    const intervalMs = Math.max(1, updateCheckIntervalHours) * 60 * 60 * 1000;
    const periodic = setInterval(() => {
      void runSharedUpdateCheck({ silent: true });
    }, intervalMs);
    return () => {
      clearTimeout(initTimer);
      clearInterval(periodic);
    };
  }, [updateCheckIntervalHours]);

  // 监听桌面全局快捷键 / 托盘菜单 / 独立悬浮窗操作 / 采集异常事件
  useEffect(() => {
    if (!isDesktop) return;
    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const register = async <T,>(eventName: string, handler: (ev: { payload: T }) => void) => {
        const fn = await listen<T>(eventName, handler);
        if (cancelled) {
          fn();
        } else {
          unlisteners.push(fn);
        }
      };
      await register('vk-toggle-recording-shortcut', () => {
        const status = useRuntimeStore.getState().recordingStatus;
        if (status === 'idle') {
          void startRecordingSession().catch((err) => {
            useRuntimeStore
              .getState()
              .setPipelineStatus(null, err instanceof Error ? err.message : String(err));
          });
        } else {
          void stopRecordingSession().catch(() => {});
        }
      });
      await register('vk-capture-screen-shortcut', () => {
        void triggerScreenCaptureAnalysis();
      });
      await register<string>('vk-audio-error', (ev) => {
        useRuntimeStore.getState().setPipelineStatus(null, ev.payload);
      });
      await register<number>('vk-audio-limit-reached', () => {
        if (useRuntimeStore.getState().recordingStatus !== 'idle') {
          void stopRecordingSession({ reason: 'limit-reached' }).catch(() => {});
        }
      });
      await register<string>('vk-shortcut-error', (ev) => {
        useRuntimeStore.getState().setPipelineStatus(null, ev.payload);
      });
      await register<string>('vk-overlay-action', (ev) => {
        const s = useAppStore.getState();
        switch (ev.payload) {
          case 'start':
            void startRecordingSession().catch((err) => {
              useRuntimeStore
                .getState()
                .setPipelineStatus(null, err instanceof Error ? err.message : String(err));
            });
            break;
          case 'pause':
            void pauseRecordingSession().catch(() => {});
            break;
          case 'resume':
            void resumeRecordingSession().catch(() => {});
            break;
          case 'stop':
            void stopRecordingSession({ keepOverlay: true }).catch(() => {});
            break;
          case 'toggle-stt':
            s.updateSettings({ liveSttEnabled: !s.settings.liveSttEnabled });
            break;
          case 'toggle-translate':
            s.updateSettings({ liveTranslateEnabled: !s.settings.liveTranslateEnabled });
            break;
          case 'capture-screen':
            void triggerScreenCaptureAnalysis();
            break;
          case 'dismiss-assistant': {
            useRuntimeStore.getState().dismissScreenAssistant();
            const rt = useRuntimeStore.getState();
            const shouldKeepOverlay = rt.recordingStatus !== 'idle' && s.settings.showFloatingPill;
            if (shouldKeepOverlay) {
              const keepExpanded = rt.overlayExpanded;
              void getPlatformBridge()
                .setOverlayVisible(
                  true,
                  keepExpanded,
                  computeVisionOverlayHeight(keepExpanded, false, false),
                )
                .catch(() => {});
            } else {
              rt.setOverlayExpanded(false);
              void getPlatformBridge().setOverlayVisible(false, false).catch(() => {});
            }
            break;
          }
          case 'toggle-assistant-collapse': {
            useRuntimeStore.getState().toggleScreenAssistantCollapsed();
            const rt = useRuntimeStore.getState();
            const collapsedNow = rt.screenAssistant.collapsed;
            const keepExpanded = rt.overlayExpanded;
            void getPlatformBridge()
              .setOverlayVisible(
                true,
                keepExpanded,
                computeVisionOverlayHeight(keepExpanded, true, collapsedNow),
              )
              .catch(() => {});
            break;
          }
          case 'expand-overlay': {
            const rt = useRuntimeStore.getState();
            rt.setOverlayExpanded(true);
            const height = computeVisionOverlayHeight(
              true,
              rt.screenAssistant.visible,
              rt.screenAssistant.collapsed,
            );
            void getPlatformBridge().setOverlayVisible(true, true, height).catch(() => {});
            break;
          }
          case 'collapse-overlay': {
            const rt = useRuntimeStore.getState();
            rt.setOverlayExpanded(false);
            if (rt.screenAssistant.visible) {
              rt.setScreenAssistant({ collapsed: true });
            }
            const height = computeVisionOverlayHeight(false, rt.screenAssistant.visible, true);
            void getPlatformBridge().setOverlayVisible(true, false, height).catch(() => {});
            break;
          }
        }
      });
    });
    return () => {
      cancelled = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [isDesktop]);

  return (
    <MotionConfig reducedMotion="user">
      {isDesktop && <DesktopOverlaySync />}
      <div className="h-dvh w-dvw flex flex-col md:flex-row overflow-hidden" style={{ background: 'var(--vk-bg)' }}>
        {/* 左侧/移动端顶部 导航栏 */}
        <aside className="vk-sidebar-material w-full md:w-56 shrink-0 flex flex-col justify-between p-3 md:p-4 border-b md:border-b-0">
          <div className="space-y-3 md:space-y-6">
            <div className="flex items-center justify-between md:justify-start gap-2.5 px-2 pt-1">
              <div className="flex items-center gap-2.5">
                <img
                  src="/icons/vision-kitchen.svg"
                  alt="Vision Kitchen"
                  className="w-9 h-9 rounded-2xl shadow-sm shrink-0"
                />
                <div>
                  <h1 className="vk-display-title text-base">Vision Kitchen</h1>
                  <div className="vk-caption" style={{ color: 'var(--vk-text-tertiary)' }}>
                    {isDesktop ? '桌面端' : 'Web 版'}
                  </div>
                </div>
              </div>
              <div className="md:hidden flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const next =
                      theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
                    updateSettings({ theme: next });
                  }}
                  aria-label="切换外观主题"
                  title={`当前主题：${theme === 'system' ? '自动' : theme === 'light' ? '浅色' : '深色'}（点击切换）`}
                  className="vk-pressable p-1.5 rounded-xl border"
                  style={{
                    background: 'var(--vk-surface-subtle)',
                    borderColor: 'var(--vk-border)',
                    color: 'var(--vk-text-secondary)',
                  }}
                >
                  {theme === 'light' ? (
                    <Sun className="w-3.5 h-3.5" />
                  ) : theme === 'dark' ? (
                    <Moon className="w-3.5 h-3.5" />
                  ) : (
                    <Monitor className="w-3.5 h-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  data-tour="nav-system"
                  onClick={() => setActiveTab('system')}
                  aria-label="设置"
                  title="设置"
                  className="vk-pressable p-1.5 rounded-xl border"
                  style={{
                    background: activeTab === 'system' ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
                    borderColor: activeTab === 'system' ? 'var(--vk-accent)' : 'var(--vk-border)',
                    color: activeTab === 'system' ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                  }}
                >
                  <Settings className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-tour="nav-about"
                  onClick={() => setActiveTab('about')}
                  aria-label={`关于（v${currentVersion}）`}
                  title={hasAppUpdate ? '关于（有新版本可用）' : `关于（v${currentVersion}）`}
                  className="vk-pressable relative p-1.5 rounded-xl border"
                  style={{
                    background: activeTab === 'about' ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
                    borderColor: activeTab === 'about' ? 'var(--vk-accent)' : 'var(--vk-border)',
                    color: activeTab === 'about' ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                  }}
                >
                  <Info className="w-3.5 h-3.5" />
                  {hasAppUpdate && (
                    <span
                      className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full"
                      style={{ background: 'var(--vk-accent)' }}
                    />
                  )}
                </button>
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
                    data-tour={`nav-${item.id}`}
                    aria-current={active ? 'page' : undefined}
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

          <div className="hidden md:block space-y-2">
            <div
              className="flex items-center justify-between gap-1 p-1 rounded-xl border"
              style={{ background: 'var(--vk-surface-subtle)', borderColor: 'var(--vk-border)' }}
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

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                data-tour="nav-system"
                onClick={() => setActiveTab('system')}
                aria-label="设置"
                title="设置"
                aria-current={activeTab === 'system' ? 'page' : undefined}
                className="vk-pressable h-9 flex items-center justify-center rounded-xl border"
                style={{
                  background: activeTab === 'system' ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
                  borderColor: activeTab === 'system' ? 'var(--vk-accent)' : 'var(--vk-border)',
                  color: activeTab === 'system' ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                }}
              >
                <Settings className="w-4 h-4" />
              </button>

              <button
                type="button"
                data-tour="nav-about"
                onClick={() => setActiveTab('about')}
                aria-label={`关于与更新（v${currentVersion}）`}
                title={hasAppUpdate ? '关于（有新版本可用）' : `关于（v${currentVersion}）`}
                aria-current={activeTab === 'about' ? 'page' : undefined}
                className="vk-pressable relative h-9 flex items-center justify-center rounded-xl border"
                style={{
                  background: activeTab === 'about' ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
                  borderColor: activeTab === 'about' ? 'var(--vk-accent)' : 'var(--vk-border)',
                  color: activeTab === 'about' ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                }}
              >
                <Info className="w-4 h-4" />
                {hasAppUpdate && (
                  <span
                    className="absolute top-1.5 right-2.5 w-2 h-2 rounded-full"
                    style={{ background: 'var(--vk-accent)' }}
                  />
                )}
              </button>
            </div>
          </div>
        </aside>

        {/* 主工作区 */}
        <main className="flex-1 min-w-0 p-3 md:p-5 overflow-hidden relative flex flex-col">
          <UpdateBanner />
          {activeTab !== 'studio' && <NonStudioPipelineAlert />}
          <div className="flex-1 min-h-0">
            <ErrorBoundary resetKey={activeTab}>
              <Suspense
                fallback={
                  <div
                    className="h-full flex items-center justify-center text-xs"
                    style={{ color: 'var(--vk-text-tertiary)' }}
                  >
                    正在加载视图…
                  </div>
                }
              >
                {activeTab === 'studio' && <StudioView onOpenPip={handleOpenPipWindow} />}
                {activeTab === 'summary' && <SummaryView />}
                {activeTab === 'history' && <HistoryView />}
                {activeTab === 'templates' && <TemplatesHubView />}
                {activeTab === 'settings' && <SettingsView />}
                {activeTab === 'system' && (
                  <div className="h-full overflow-y-auto pr-1 pb-4">
                    <SystemSettingsPanel />
                  </div>
                )}
                {activeTab === 'about' && <AboutView />}
              </Suspense>
            </ErrorBoundary>
          </div>

          {/* Web 端录音时若未弹出系统 PiP 窗，自动显示页内可拖拽悬浮胶囊 */}
          {!isDesktop && showFloatingPill && recordingStatus !== 'idle' && !pipContainer && (
            <div className="fixed bottom-28 right-5 sm:right-8 z-50">
              <DraggablePillShell>
                <FloatingPill />
              </DraggablePillShell>
            </div>
          )}

          {/* 浏览器 Document Picture-in-Picture 真实 React 置顶窗 */}
          {pipContainer && createPortal(<FloatingPill isPipWindow defaultExpanded />, pipContainer)}

          {/* Windows 抓屏实时分析非阻断轻提示 */}
          <ScreenToastOverlay />
        </main>
      </div>
      <OnboardingTour />
      <AppleTooltipHost />
    </MotionConfig>
  );
}

function ScreenToastOverlay() {
  const screenToast = useRuntimeStore((s) => s.screenToast);
  if (!screenToast) return null;
  return (
    <div
      className="fixed bottom-6 right-6 z-50 pointer-events-none px-3.5 py-2 rounded-xl text-xs font-medium shadow-lg border vk-glass-popover"
      style={{ color: 'var(--vk-text-primary)', borderColor: 'var(--vk-indigo)' }}
    >
      {screenToast}
    </div>
  );
}

export default App;
