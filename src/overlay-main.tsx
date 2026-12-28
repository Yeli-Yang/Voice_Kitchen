import { Component, StrictMode, useEffect, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import './styles/apple-tokens.css';
import { FloatingPill } from './components/FloatingPill';
import { AppleTooltipHost } from './components/AppleTooltipHost';
import { installGlobalErrorLogging, logError, serializeErrorForLog } from './services/logger';
import { getPlatformBridge } from './services/platform';

installGlobalErrorLogging('overlay');

interface OverlayErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

class OverlayErrorBoundary extends Component<{ children: ReactNode }, OverlayErrorBoundaryState> {
  state: OverlayErrorBoundaryState = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): OverlayErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || '悬浮窗渲染异常',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[VoiceKitchen OverlayErrorBoundary]', error, info.componentStack);
    logError('overlay', error?.message || 'Overlay ErrorBoundary caught exception', {
      event: 'overlay.error_boundary',
      data: {
        error: serializeErrorForLog(error),
        componentStack: info.componentStack
          ? info.componentStack
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
              .slice(0, 8)
              .join(' | ')
          : undefined,
      },
    });
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  private handleHide = (): void => {
    void getPlatformBridge().setOverlayVisible(false, false);
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div
          className="h-full w-full flex items-center justify-center p-1.5"
          role="alert"
          aria-live="assertive"
        >
          <div className="vk-overlay-surface w-full rounded-2xl px-3 py-2 flex items-center justify-between gap-2 text-xs">
            <span
              className="font-semibold truncate"
              style={{ color: 'var(--vk-red)' }}
              title={this.state.errorMessage}
            >
              悬浮窗异常
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={this.handleRetry}
                className="vk-pressable px-2.5 py-1 rounded-lg text-[11px] font-semibold text-white"
                style={{ background: 'var(--vk-accent)' }}
              >
                重试
              </button>
              <button
                type="button"
                onClick={this.handleHide}
                className="vk-pressable vk-btn-secondary px-2.5 py-1 rounded-lg text-[11px] font-medium"
                style={{ background: 'var(--vk-surface-solid)' }}
              >
                隐藏
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function resolvePersistedTheme(): 'light' | 'dark' {
  try {
    const raw = window.localStorage.getItem('voice-kitchen-storage-v1');
    if (raw) {
      const parsed = JSON.parse(raw) as { state?: { settings?: { theme?: string } } };
      const pref = parsed?.state?.settings?.theme;
      if (pref === 'light' || pref === 'dark') {
        return pref;
      }
    }
  } catch {
    // ignore storage parse failure
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function OverlayRoot() {
  useEffect(() => {
    const applyTheme = () => {
      document.documentElement.setAttribute('data-theme', resolvePersistedTheme());
    };
    applyTheme();
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', applyTheme);
    window.addEventListener('storage', applyTheme);
    return () => {
      mq.removeEventListener('change', applyTheme);
      window.removeEventListener('storage', applyTheme);
    };
  }, []);

  return (
    <div className="h-full w-full">
      <FloatingPill isStandaloneWindow />
      <AppleTooltipHost />
    </div>
  );
}

createRoot(document.getElementById('overlay-root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <OverlayErrorBoundary>
        <OverlayRoot />
      </OverlayErrorBoundary>
    </MotionConfig>
  </StrictMode>,
);
