import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { logError, serializeErrorForLog } from '../services/logger';

interface ErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string | number;
  fallbackTitle?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || '页面渲染出现意外异常',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[VoiceKitchen ErrorBoundary]', error, info.componentStack);
    logError('ui', error?.message || 'React ErrorBoundary caught exception', {
      event: 'react.error_boundary',
      data: {
        fallbackTitle: this.props.fallbackTitle,
        error: serializeErrorForLog(error),
        componentStack: info.componentStack
          ? info.componentStack
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
              .slice(0, 10)
              .join(' | ')
          : undefined,
      },
    });
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '' });
    }
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="h-full w-full flex items-center justify-center p-6">
          <div
            className="vk-card max-w-md w-full p-6 text-center space-y-3"
            role="alert"
          >
            <div
              className="w-11 h-11 rounded-2xl mx-auto flex items-center justify-center"
              style={{ background: 'var(--vk-red-soft)', color: 'var(--vk-red)' }}
            >
              <AlertTriangle className="w-5 h-5" />
            </div>
            <h2 className="vk-section-title text-base">
              {this.props.fallbackTitle || '当前视图遇到渲染异常'}
            </h2>
            <p className="text-xs break-words" style={{ color: 'var(--vk-text-secondary)' }}>
              {this.state.errorMessage}
            </p>
            <div className="flex items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, errorMessage: '' })}
                className="vk-pressable inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold text-white"
                style={{ background: 'var(--vk-accent)' }}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                重试当前视图
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
