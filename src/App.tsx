import { useEffect, useRef } from 'react';
import { MotionConfig } from 'motion/react';
import {
  Mic,
  Sparkles,
  History,
  Settings,
  Cable,
  AudioWaveform,
} from 'lucide-react';
import { isTauriEnvironment } from './services/platform/platform-bridge';
import {
  pauseRecordingSession,
  resumeRecordingSession,
  startRecordingSession,
  stopRecordingSession,
} from './services/recording-controller';
import { useAppStore, type ActiveNavTab } from './store/app-store';
import { DraggablePillShell } from './components/SpringPrimitives';
import { FloatingPill } from './components/FloatingPill';
import { StudioView } from './components/StudioView';
import { SummaryView } from './components/SummaryView';
import { HistoryView } from './components/HistoryView';
import { SettingsView } from './components/SettingsView';
import { McpConnectView } from './components/McpConnectView';

const NAV_ITEMS: Array<{ id: ActiveNavTab; label: string; icon: typeof Mic }> = [
  { id: 'studio', label: '录音室', icon: Mic },
  { id: 'summary', label: '总结工坊', icon: Sparkles },
  { id: 'history', label: '历史记录', icon: History },
  { id: 'settings', label: '服务与配置', icon: Settings },
  { id: 'mcp', label: 'Agent 联动', icon: Cable },
];

export function App() {
  const {
    activeTab,
    setActiveTab,
    settings,
    recordingStatus,
    recordingDurationMs,
    micLevel,
    sysLevel,
    sessions,
    activeSessionId,
  } = useAppStore();
  const isDesktop = isTauriEnvironment();
  const lastSyncRef = useRef(0);

  // 同步浅色/深色主题
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      if (settings.theme === 'system') {
        const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        root.setAttribute('data-theme', dark ? 'dark' : 'light');
      } else {
        root.setAttribute('data-theme', settings.theme);
      }
    };
    apply();
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [settings.theme]);

  // 监听桌面全局快捷键 / 托盘菜单 / 独立悬浮窗操作
  useEffect(() => {
    if (!isDesktop) return;
    let unlistenShortcut: (() => void) | undefined;
    let unlistenOverlay: (() => void) | undefined;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      unlistenShortcut = await listen('vk-toggle-recording-shortcut', () => {
        const status = useAppStore.getState().recordingStatus;
        if (status === 'idle') {
          void startRecordingSession();
        } else {
          void stopRecordingSession();
        }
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
    };
  }, [isDesktop]);

  // 向独立悬浮窗推送实时状态（电平节流 ~150ms）
  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const recentSegments = activeSession?.segments.slice(-5) ?? [];
  const lastSegKey = recentSegments.map((s) => `${s.id}:${s.translation ?? ''}`).join('|');

  useEffect(() => {
    if (!isDesktop) return;
    const now = Date.now();
    if (now - lastSyncRef.current < 150 && recordingStatus === 'recording') return;
    lastSyncRef.current = now;

    void import('@tauri-apps/api/event').then(({ emit }) =>
      emit('vk-overlay-state', {
        recordingStatus,
        recordingDurationMs,
        micLevel,
        sysLevel,
        liveSttEnabled: settings.liveSttEnabled,
        liveTranslateEnabled: settings.liveTranslateEnabled,
        recentSegments,
      }),
    );
  }, [
    isDesktop,
    recordingStatus,
    recordingDurationMs,
    micLevel,
    sysLevel,
    settings.liveSttEnabled,
    settings.liveTranslateEnabled,
    lastSegKey,
  ]);

  return (
    <MotionConfig reducedMotion="user">
      <div className="h-screen w-screen flex overflow-hidden" style={{ background: 'var(--vk-bg)' }}>
        {/* 左侧 Apple 半透明毛玻璃导航栏 */}
        <aside className="vk-sidebar-material w-56 shrink-0 flex flex-col justify-between p-4">
          <div className="space-y-6">
            <div className="flex items-center gap-2.5 px-2 pt-1">
              <div
                className="w-9 h-9 rounded-2xl flex items-center justify-center text-white shadow-sm"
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

            <nav className="space-y-1" aria-label="主导航">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveTab(item.id)}
                    className="vk-pressable w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-sm font-medium text-left"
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

          <div
            className="p-3 rounded-2xl text-[11px] leading-relaxed border"
            style={{
              background: 'var(--vk-surface-subtle)',
              borderColor: 'var(--vk-border)',
              color: 'var(--vk-text-secondary)',
            }}
          >
            录音、STT、AI 三子系统彼此独立解耦，按需配置即可立即可用。
          </div>
        </aside>

        {/* 主工作区 */}
        <main className="flex-1 min-w-0 p-5 overflow-hidden relative">
          {activeTab === 'studio' && <StudioView />}
          {activeTab === 'summary' && <SummaryView />}
          {activeTab === 'history' && <HistoryView />}
          {activeTab === 'settings' && <SettingsView />}
          {activeTab === 'mcp' && <McpConnectView />}

          {/* Web 端录音时自动显示可 1:1 物理拖拽的流体悬浮胶囊 */}
          {!isDesktop && settings.showFloatingPill && recordingStatus !== 'idle' && (
            <div className="fixed bottom-24 right-8 z-50">
              <DraggablePillShell>
                <FloatingPill />
              </DraggablePillShell>
            </div>
          )}
        </main>
      </div>
    </MotionConfig>
  );
}

export default App;
