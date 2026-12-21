/**
 * 统一计算 Vision Kitchen 悬浮窗高度（逻辑像素，上限与 Rust 侧 640px clamp 对齐），
 * 避免展开字幕区与视觉分析卡片同时出现时被硬编码高度裁切，并保持字幕展开态独立可控。
 */
export const OVERLAY_COMPACT_BASE_HEIGHT = 96;
export const OVERLAY_EXPANDED_BASE_HEIGHT = 360;
export const OVERLAY_ASSISTANT_COLLAPSED_DELTA = 58;
export const OVERLAY_ASSISTANT_EXPANDED_DELTA = 260;
export const OVERLAY_MAX_HEIGHT = 640;

export function computeVisionOverlayHeight(
  expanded: boolean,
  assistantVisible: boolean,
  assistantCollapsed: boolean,
): number {
  const base = expanded ? OVERLAY_EXPANDED_BASE_HEIGHT : OVERLAY_COMPACT_BASE_HEIGHT;
  if (!assistantVisible) return base;
  const delta = assistantCollapsed
    ? OVERLAY_ASSISTANT_COLLAPSED_DELTA
    : OVERLAY_ASSISTANT_EXPANDED_DELTA;
  return Math.min(OVERLAY_MAX_HEIGHT, base + delta);
}
