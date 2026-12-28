import { useState } from 'react';
import { motion } from 'motion/react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Sparkles,
  X,
  AlertCircle,
} from 'lucide-react';
import type { ScreenAssistantState } from '../store/runtime-store';
import { formatTimestamp } from '../utils/time';
import { APPLE_SPRING_CRISP } from './SpringPrimitives';

interface ScreenAssistantCardProps {
  state: ScreenAssistantState;
  compact?: boolean;
  onCaptureAgain?: () => void;
  onToggleCollapse: () => void;
  onDismiss: () => void;
}

/**
 * 跨平台（Windows / macOS / Web）实时会议视觉助手悬浮卡片：
 * - 带有加载呼吸动效与流式打字机呈现；
 * - 支持一键复制分析结论、再次抓屏、收起/展开或关闭，不干扰后台录音与转写。
 */
export function ScreenAssistantCard({
  state,
  compact = false,
  onCaptureAgain,
  onToggleCollapse,
  onDismiss,
}: ScreenAssistantCardProps) {
  const [copied, setCopied] = useState(false);

  if (!state.visible) return null;

  const isBusy = state.status === 'capturing' || state.status === 'analyzing';

  const handleCopy = async () => {
    const content = state.analysisText.trim();
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard permission denial
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 6 }}
      transition={APPLE_SPRING_CRISP}
      data-no-drag="true"
      className={`rounded-2xl border overflow-hidden ${compact ? 'mt-2' : 'shadow-sm'}`}
      style={{
        borderColor:
          state.status === 'error'
            ? 'var(--vk-red)'
            : isBusy
              ? 'var(--vk-indigo)'
              : 'var(--vk-border)',
        background: compact ? 'var(--vk-surface-solid)' : 'var(--vk-bg-elevated)',
      }}
    >
      {/* 卡片头部（点击标题区也可快捷展开/收起） */}
      <div
        onClick={onToggleCollapse}
        className="px-3 py-2 flex items-center justify-between gap-2 border-b cursor-pointer select-none"
        style={{
          borderColor: state.collapsed ? 'transparent' : 'var(--vk-border)',
          background:
            state.status === 'error'
              ? 'var(--vk-red-soft)'
              : isBusy
                ? 'var(--vk-indigo-soft)'
                : 'var(--vk-surface-subtle)',
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {isBusy ? (
            <Loader2
              className="w-3.5 h-3.5 animate-spin shrink-0"
              style={{ color: 'var(--vk-indigo)' }}
            />
          ) : state.status === 'error' ? (
            <AlertCircle
              className="w-3.5 h-3.5 shrink-0"
              style={{ color: 'var(--vk-red)' }}
            />
          ) : (
            <Sparkles
              className="w-3.5 h-3.5 shrink-0"
              style={{ color: 'var(--vk-indigo)' }}
            />
          )}
          <span
            className="text-xs font-semibold truncate"
            style={{
              color:
                state.status === 'error' ? 'var(--vk-red)' : 'var(--vk-text-primary)',
            }}
          >
            {state.keyframeIndex > 0 ? `关键帧 #${state.keyframeIndex}` : '实时视觉助手'}
            {state.caption && state.caption !== `关键帧 #${state.keyframeIndex}`
              ? ` · ${state.caption}`
              : ''}
          </span>
          {state.timestampMs > 0 && (
            <span
              className="font-mono text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
              style={{
                background: 'var(--vk-surface-solid)',
                color: 'var(--vk-text-tertiary)',
              }}
            >
              {formatTimestamp(state.timestampMs)}
            </span>
          )}
        </div>

        <div
          className="flex items-center gap-1 shrink-0"
          onClick={(e) => e.stopPropagation()}
        >
          {state.analysisText && (
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="vk-pressable p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
              title="复制分析结论"
              aria-label="复制分析结论"
            >
              {copied ? (
                <Check className="w-3.5 h-3.5" style={{ color: 'var(--vk-green)' }} />
              ) : (
                <Copy className="w-3.5 h-3.5" style={{ color: 'var(--vk-text-secondary)' }} />
              )}
            </button>
          )}
          {onCaptureAgain && !isBusy && (
            <button
              type="button"
              onClick={onCaptureAgain}
              className="vk-pressable p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
              title="再次抓屏分析"
              aria-label="再次抓屏分析"
            >
              <Camera className="w-3.5 h-3.5" style={{ color: 'var(--vk-accent)' }} />
            </button>
          )}
          <button
            type="button"
            onClick={onToggleCollapse}
            className="vk-pressable p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
            title={state.collapsed ? '展开分析卡片' : '收起分析卡片'}
            aria-label={state.collapsed ? '展开分析卡片' : '收起分析卡片'}
          >
            {state.collapsed ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronUp className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className="vk-pressable p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
            title="关闭分析卡片"
            aria-label="关闭分析卡片"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 卡片正文 */}
      {!state.collapsed && (
        <div className={`p-3 space-y-2.5 ${compact ? 'max-h-[168px]' : 'max-h-[240px]'} overflow-y-auto`}>
          {state.status === 'error' ? (
            <div className="text-xs leading-relaxed" style={{ color: 'var(--vk-red)' }}>
              {state.error || '抓屏分析失败，请检查视觉 Model 配置后重试'}
            </div>
          ) : (
            <>
              <div className="flex items-start gap-2.5">
                {state.imagePreviewUrl && (
                  <img
                    src={state.imagePreviewUrl}
                    alt={state.caption || '屏幕关键帧'}
                    className="w-24 h-16 object-cover rounded-lg border shrink-0"
                    style={{ borderColor: 'var(--vk-border)' }}
                  />
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  {state.status === 'capturing' && (
                    <div
                      className="text-xs animate-pulse"
                      style={{ color: 'var(--vk-indigo)' }}
                    >
                      正在静默捕获当前屏幕…
                    </div>
                  )}
                  {state.status === 'analyzing' && !state.analysisText && (
                    <div
                      className="text-xs animate-pulse"
                      style={{ color: 'var(--vk-indigo)' }}
                    >
                      {state.transcriptSnippet
                        ? '正在结合近 30 秒语音与画面解读内容…'
                        : '正在解读当前画面核心内容…'}
                    </div>
                  )}
                  {state.analysisText && (
                    <div
                      className="text-xs leading-relaxed whitespace-pre-wrap break-words"
                      style={{ color: 'var(--vk-text-primary)' }}
                    >
                      {state.analysisText}
                      {state.status === 'analyzing' && (
                        <span
                          className="inline-block w-1.5 h-3.5 ml-0.5 align-middle animate-pulse rounded-sm"
                          style={{ background: 'var(--vk-indigo)' }}
                        />
                      )}
                    </div>
                  )}
                </div>
              </div>
              {state.transcriptSnippet && (
                <div
                  className="text-[10px] px-2 py-1 rounded-lg truncate"
                  style={{
                    background: 'var(--vk-surface-subtle)',
                    color: 'var(--vk-text-tertiary)',
                  }}
                  title={state.transcriptSnippet}
                >
                  已结合近 30 秒语音上下文（悬停预览）
                </div>
              )}
            </>
          )}
        </div>
      )}
    </motion.div>
  );
}
