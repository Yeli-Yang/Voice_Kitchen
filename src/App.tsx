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
  AudioWaveform,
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
import { INITIAL_SCREEN_ASSISTANT_STATE, useRuntimeStore } from './store/runtime-store';
import { DraggablePillShell } from './components/SpringPrimitives';
import { FloatingPill } from './components/FloatingPill';
import { ErrorBoundary } from './components/ErrorBoundary';
import { OnboardingTour } from './components/OnboardingTour';
import { AppleTooltipHost } from './components/AppleTooltipHost';
import { StudioView } from './components/StudioView';
import { UpdateBanner } from './components/UpdateBanner';
import { WebSnipperModal } from './components/WebSnipperModal';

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

const NAV_ITEMS: Array<{ id: ActiveNavTab; label: string; shortLabel: string; icon: typeof Mic }> = [
  { id: 'studio', label: '录音', shortLabel: '录音', icon: Mic },
  { id: 'summary', label: 'AI总结', shortLabel: '总结', icon: Sparkles },
  { id: 'history', label: '历史记录', shortLabel: '历史', icon: History },
  { id: 'templates', label: '模板与词库', shortLabel: '模板', icon: LayoutTemplate },
  { id: 'settings', label: '服务配置', shortLabel: '配置', icon: SlidersHorizontal },
];

function resolveThemeName(settingTheme: 'system' | 'light' | 'dark'): 'light' | 'dark' {
  if (settingTheme === 'light' || settingTheme === 'dark') return settingTheme;
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

/**
 * 无重渲染同步器：
 * - 高频电平通过轻量事件 `vk-overlay-levels` 推送，由悬浮窗 WaveformVisualizer 内部 ref 直收，零 React 重渲染；
 * - 低频业务状态仅在状态/字幕/整秒时钟/主题实质变化时才通过 `vk-overlay-state` 推送。
 */
function DesktopOverlaySync() {
  useEffect(() => {
    let lastLevelAt = 0;
    let levelTimer: ReturnType<typeof setTimeout> | null = null;
    let lastMic = -1;
    let lastSys = -1;

    let lastStateAt = 0;
    let stateTimer: ReturnType<typeof setTimeout> | null = null;
    let lastStateSig = '';

    let emitFnPromise: Promise<(event: string, payload?: unknown) => Promise<void>> | null = null;
    const getEmit = () => {
      if (!emitFnPromise) {
        emitFnPromise = import('@tauri-apps/api/event').then((m) => m.emit);
      }
      return emitFnPromise;
    };

    const emitLevelsNow = (force = false) => {
      const rt = useRuntimeStore.getState();
      if (!force && rt.micLevel === lastMic && rt.sysLevel === lastSys) return;
      lastMic = rt.micLevel;
      lastSys = rt.sysLevel;
      lastLevelAt = Date.now();
      void getEmit().then((emit) =>
        emit('vk-overlay-levels', {
          micLevel: rt.micLevel,
          sysLevel: rt.sysLevel,
        }),
      );
    };

    const emitStateNow = (force = false) => {
      const rt = useRuntimeStore.getState();
      const app = useAppStore.getState();
      const activeSession =
        app.sessions.find((s) => s.id === app.activeSessionId) ?? app.sessions[0];
      const sessionId = activeSession?.id ?? '';
      const rawRecent = activeSession?.segments.slice(-25) ?? [];
      const streamingMap = rt.streamingTranslations;
      const recentSegments = rawRecent.map((seg) => {
        const draft = streamingMap[`${sessionId}:${seg.id}`];
        return draft && !seg.translation ? { ...seg, translation: draft } : seg;
      });
      const interimSegments = Object.values(rt.interimSegments).filter(Boolean);
      const quantizedDurationMs = Math.floor(rt.recordingDurationMs / 1000) * 1000;
      const theme = resolveThemeName(app.settings.theme);
      const scopedSessionId =
        rt.recordingStatus !== 'idle' && rt.recordingSessionId
          ? rt.recordingSessionId
          : sessionId;
      const effectiveScreenAssistant =
        rt.screenAssistant.visible &&
        (!rt.screenAssistant.sessionId ||
          !scopedSessionId ||
          rt.screenAssistant.sessionId === scopedSessionId)
          ? rt.screenAssistant
          : INITIAL_SCREEN_ASSISTANT_STATE;

      const sig = [
        rt.recordingStatus,
        quantizedDurationMs,
        app.settings.liveSttEnabled ? 1 : 0,
        app.settings.liveTranslateEnabled ? 1 : 0,
        rt.pipelineError ?? '',
        rt.retranscribingSessionId ?? '',
        rt.importingAudio ? 1 : 0,
        theme,
        rt.screenToast ?? '',
        effectiveScreenAssistant.visible ? 1 : 0,
        effectiveScreenAssistant.collapsed ? 1 : 0,
        effectiveScreenAssistant.status,
        effectiveScreenAssistant.sessionId ?? '',
        effectiveScreenAssistant.keyframeId ?? '',
        effectiveScreenAssistant.imagePreviewUrl ?? '',
        effectiveScreenAssistant.caption,
        effectiveScreenAssistant.analysisText,
        effectiveScreenAssistant.error ?? '',
        recentSegments.map((s) => `${s.id}:${s.text}:${s.translation ?? ''}`).join('|'),
        interimSegments
          .map((i) => `${i?.channel}:${i?.text}:${i?.translation ?? ''}`)
          .join('|'),
      ].join('\u0001');

      if (!force && sig === lastStateSig) return;
      lastStateSig = sig;
      lastStateAt = Date.now();

      void getEmit().then((emit) =>
        emit('vk-overlay-state', {
          recordingStatus: rt.recordingStatus,
          recordingDurationMs: quantizedDurationMs,
          micLevel: rt.micLevel,
          sysLevel: rt.sysLevel,
          liveSttEnabled: app.settings.liveSttEnabled,
          liveTranslateEnabled: app.settings.liveTranslateEnabled,
          recentSegments,
          interimSegments,
          pipelineError: rt.pipelineError,
          retranscribingSessionId: rt.retranscribingSessionId,
          importingAudio: rt.importingAudio,
          screenAssistant: effectiveScreenAssistant,
          screenToast: rt.screenToast,
          theme,
        }),
      );
    };

    const scheduleLevels = () => {
      const rt = useRuntimeStore.getState();
      if (rt.micLevel === lastMic && rt.sysLevel === lastSys) return;
      const elapsed = Date.now() - lastLevelAt;
      if (elapsed >= 50 || rt.recordingStatus !== 'recording') {
        if (levelTimer) {
          clearTimeout(levelTimer);
          levelTimer = null;
        }
        emitLevelsNow();
      } else if (!levelTimer) {
        levelTimer = setTimeout(() => {
          levelTimer = null;
          emitLevelsNow();
        }, 50 - elapsed);
      }
    };

    const scheduleState = () => {
      const rt = useRuntimeStore.getState();
      const elapsed = Date.now() - lastStateAt;
      if (elapsed >= 120 || rt.recordingStatus !== 'recording') {
        if (stateTimer) {
          clearTimeout(stateTimer);
          stateTimer = null;
        }
        emitStateNow();
      } else if (!stateTimer) {
        stateTimer = setTimeout(() => {
          stateTimer = null;
          emitStateNow();
        }, 120 - elapsed);
      }
    };

    let unlistenReady: (() => void) | undefined;
    let cancelled = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const fn = await listen('vk-overlay-ready', () => {
        emitStateNow(true);
        emitLevelsNow(true);
      });
      if (cancelled) {
        fn();
      } else {
        unlistenReady = fn;
      }
    });

    emitStateNow(true);
    emitLevelsNow(true);
    const unsubRuntime = useRuntimeStore.subscribe((state, prev) => {
      if (state.micLevel !== prev.micLevel || state.sysLevel !== prev.sysLevel) {
        scheduleLevels();
      }
      if (
        state.recordingStatus !== prev.recordingStatus ||
        state.recordingSessionId !== prev.recordingSessionId ||
        Math.floor(state.recordingDurationMs / 1000) !==
          Math.floor(prev.recordingDurationMs / 1000) ||
        state.interimSegments !== prev.interimSegments ||
        state.streamingTranslations !== prev.streamingTranslations ||
        state.pipelineError !== prev.pipelineError ||
        state.retranscribingSessionId !== prev.retranscribingSessionId ||
        state.importingAudio !== prev.importingAudio ||
        state.screenAssistant !== prev.screenAssistant ||
        state.screenToast !== prev.screenToast
      ) {
        scheduleState();
      }
    });
    const unsubApp = useAppStore.subscribe(scheduleState);

    return () => {
      cancelled = true;
      unlistenReady?.();
      unsubRuntime();
      unsubApp();
      if (levelTimer) clearTimeout(levelTimer);
      if (stateTimer) clearTimeout(stateTimer);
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
  const webSnipActive = useRuntimeStore((s) => s.webSnipCapturing || Boolean(s.webSnipRequest));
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
                await bridge.saveSessionData(item.sessionId, JSON.stringify(updated));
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
      useRuntimeStore.getState().setWebPipActive(true);

      pipWin.addEventListener('pagehide', () => {
        pipWinRef.current = null;
        setPipContainer(null);
        useRuntimeStore.getState().setWebPipActive(false);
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
    if (bridge.updateCaptureShortcut && captureShortcut !== undefined) {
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

  // Web 端快捷键支持 Ctrl/Cmd + Shift + R 开始/停止录音、Alt + A 一键抓屏分析
  useEffect(() => {
    if (isDesktop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'r') {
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
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyA') {
        e.preventDefault();
        void triggerScreenCaptureAnalysis();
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
          case 'set-expanded':
            useRuntimeStore.getState().setOverlayExpanded(true);
            break;
          case 'set-collapsed':
            useRuntimeStore.getState().setOverlayExpanded(false);
            break;
          case 'hide-overlay': {
            const rt = useRuntimeStore.getState();
            rt.setOverlayExpanded(false);
            if (rt.recordingStatus === 'idle') {
              rt.dismissScreenAssistant();
              rt.setScreenToast(null);
            }
            void getPlatformBridge().setOverlayVisible(false, false).catch(() => {});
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
        {/* 移动端精简顶栏（单行高度，释放主画布纵向空间） */}
        <header className="md:hidden vk-topbar-mobile w-full shrink-0 px-3 pb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div
              className="w-7 h-7 rounded-xl flex items-center justify-center text-white shadow-sm shrink-0"
              style={{ background: 'linear-gradient(135deg, var(--vk-accent), var(--vk-indigo))' }}
            >
              <AudioWaveform className="w-4 h-4" />
            </div>
            <div className="flex items-baseline gap-1.5 min-w-0">
              <h1 className="vk-display-title text-[15px] truncate">Voice Kitchen</h1>
              <span
                className="text-[10px] font-medium px-1.5 py-0.5 rounded-md shrink-0"
                style={{ background: 'var(--vk-surface-subtle)', color: 'var(--vk-text-tertiary)' }}
              >
                {isDesktop ? '桌面端' : 'Web'}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                const next =
                  theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
                updateSettings({ theme: next });
              }}
              aria-label="切换外观主题"
              title={`当前主题：${theme === 'system' ? '自动' : theme === 'light' ? '浅色' : '深色'}（点击切换）`}
              className="vk-pressable w-8 h-8 flex items-center justify-center rounded-xl border"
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
              aria-current={activeTab === 'system' ? 'page' : undefined}
              className="vk-pressable w-8 h-8 flex items-center justify-center rounded-xl border"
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
              aria-current={activeTab === 'about' ? 'page' : undefined}
              className="vk-pressable relative w-8 h-8 flex items-center justify-center rounded-xl border"
              style={{
                background: activeTab === 'about' ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
                borderColor: activeTab === 'about' ? 'var(--vk-accent)' : 'var(--vk-border)',
                color: activeTab === 'about' ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
              }}
            >
              <Info className="w-3.5 h-3.5" />
              {hasAppUpdate && (
                <span
                  className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full"
                  style={{ background: 'var(--vk-accent)' }}
                />
              )}
            </button>
          </div>
        </header>

        {/* 平板与桌面端左侧导航栏 */}
        <aside className="hidden md:flex vk-sidebar-material md:w-48 lg:w-56 shrink-0 flex-col justify-between md:p-3 lg:p-4">
          <div className="space-y-5 lg:space-y-6">
            <div className="flex items-center gap-2.5 px-2 pt-1">
              <div
                className="w-9 h-9 rounded-2xl flex items-center justify-center text-white shadow-sm shrink-0"
                style={{ background: 'linear-gradient(135deg, var(--vk-accent), var(--vk-indigo))' }}
              >
                <AudioWaveform className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h1 className="vk-display-title text-base truncate">Voice Kitchen</h1>
                <div className="vk-caption" style={{ color: 'var(--vk-text-tertiary)' }}>
                  {isDesktop ? '桌面端' : 'Web 版'}
                </div>
              </div>
            </div>

            <nav className="flex flex-col gap-1" aria-label="主导航">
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
                    className="vk-pressable w-full flex items-center gap-2 px-3 py-2.5 rounded-xl text-sm font-medium text-left"
                    style={{
                      background: active ? 'var(--vk-accent-soft)' : 'transparent',
                      color: active ? 'var(--vk-accent)' : 'var(--vk-text-primary)',
                    }}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="space-y-2">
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
        <main className="flex-1 min-w-0 min-h-0 p-2.5 sm:p-3.5 lg:p-5 overflow-hidden relative flex flex-col">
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

          {/* Web 端录音时若未弹出系统 PiP 窗，自动显示页内可拖拽悬浮胶囊（抓屏/框选期间自动隐藏防遮挡） */}
          {!isDesktop && showFloatingPill && recordingStatus !== 'idle' && !pipContainer && !webSnipActive && (
            <div className="fixed bottom-36 md:bottom-28 right-3 sm:right-6 z-50">
              <DraggablePillShell>
                <FloatingPill />
              </DraggablePillShell>
            </div>
          )}

          {/* 浏览器 Document Picture-in-Picture 真实 React 置顶窗 */}
          {pipContainer && createPortal(<FloatingPill isPipWindow defaultExpanded />, pipContainer)}
        </main>

        {/* 移动端原生 iOS 风格底部半透明 Tab Bar（5 宫格免横向滚动，拇指直达） */}
        <nav
          className="md:hidden vk-bottom-tabbar w-full shrink-0 px-1.5 pt-1.5 grid grid-cols-5 gap-1"
          aria-label="主导航"
        >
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
                className="vk-pressable flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl text-[10px] font-medium"
                style={{
                  background: active ? 'var(--vk-accent-soft)' : 'transparent',
                  color: active ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
                }}
              >
                <Icon className="w-[18px] h-[18px] shrink-0" />
                <span className="leading-none truncate max-w-full">{item.shortLabel}</span>
              </button>
            );
          })}
        </nav>
      </div>
      {!isDesktop && <WebSnipperModal />}
      <OnboardingTour />
      <AppleTooltipHost />
    </MotionConfig>
  );
}

export default App;
