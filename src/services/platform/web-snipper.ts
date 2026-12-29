import { useRuntimeStore } from '../../store/runtime-store';

const MAX_LONG_EDGE_PX = 1280;
const MAX_JPEG_BYTES = 300 * 1024;

export interface EncodedWebKeyframe {
  base64DataUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface WebSnipNormRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function estimateDataUrlByteSize(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

/**
 * 将源画布按归一化矩形裁剪、缩放至长边 <= 1280px，并在 JPEG 质量阶梯内压至 <= 300KB。
 */
export function cropAndEncodeCanvasWithinBudget(
  sourceCanvas: HTMLCanvasElement,
  rect: WebSnipNormRect,
  maxLongEdge = MAX_LONG_EDGE_PX,
  maxBytes = MAX_JPEG_BYTES,
): EncodedWebKeyframe {
  const srcW = Math.max(1, sourceCanvas.width);
  const srcH = Math.max(1, sourceCanvas.height);

  const sx = Math.min(srcW - 1, Math.max(0, Math.round(rect.x * srcW)));
  const sy = Math.min(srcH - 1, Math.max(0, Math.round(rect.y * srcH)));
  const sw = Math.min(srcW - sx, Math.max(16, Math.round(rect.width * srcW)));
  const sh = Math.min(srcH - sy, Math.max(16, Math.round(rect.height * srcH)));

  let dstW = sw;
  let dstH = sh;
  const longest = Math.max(sw, sh);
  if (longest > maxLongEdge) {
    const scale = maxLongEdge / longest;
    dstW = Math.max(1, Math.round(sw * scale));
    dstH = Math.max(1, Math.round(sh * scale));
  }

  const outCanvas = document.createElement('canvas');
  outCanvas.width = dstW;
  outCanvas.height = dstH;
  const ctx = outCanvas.getContext('2d');
  if (!ctx) {
    throw new Error('浏览器 Canvas 2D 上下文不可用，无法编码截图');
  }
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, dstW, dstH);
  ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, dstW, dstH);

  let chosenUrl = '';
  let chosenBytes = 0;
  for (const quality of [0.82, 0.72, 0.62, 0.52, 0.42]) {
    const url = outCanvas.toDataURL('image/jpeg', quality);
    const bytes = estimateDataUrlByteSize(url);
    chosenUrl = url;
    chosenBytes = bytes;
    if (bytes <= maxBytes || quality === 0.42) {
      break;
    }
  }

  return {
    base64DataUrl: chosenUrl,
    width: dstW,
    height: dstH,
    sizeBytes: chosenBytes,
  };
}

async function captureFrameFromDisplayMedia(): Promise<HTMLCanvasElement | null> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
    return null;
  }

  let stream: MediaStream;
  try {
    const preferred = {
      video: { displaySurface: 'monitor' },
      audio: false,
      preferCurrentTab: false,
    } as DisplayMediaStreamOptions & Record<string, unknown>;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia(preferred);
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'TypeError' || name === 'OverconstrainedError') {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      } else {
        throw err;
      }
    }
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'AbortError' || name === 'NotAllowedError') {
      // 用户主动取消共享弹窗，静默退出
      return null;
    }
    throw err;
  }

  try {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('等待屏幕画面帧超时，请重试'));
        }
      }, 4000);
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      video.onloadeddata = done;
      video.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('读取共享屏幕视频帧失败'));
      };
      void video.play().catch(() => {
        // 某些浏览器在 loadedmetadata 后直接可绘制
        if (video.readyState >= 2) done();
      });
    });

    // 等待一帧渲染确保非黑帧
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });

    const w = Math.max(1, video.videoWidth || 1280);
    const h = Math.max(1, video.videoHeight || 720);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('浏览器 Canvas 2D 上下文不可用');
    }
    ctx.drawImage(video, 0, 0, w, h);
    video.srcObject = null;
    return canvas;
  } finally {
    // 立即停止一次性视频轨，隐藏浏览器顶部「正在共享屏幕」横幅且绝不影响正在运行的音频轨道
    stream.getTracks().forEach((t) => t.stop());
  }
}

async function pickImageFileToCanvas(): Promise<HTMLCanvasElement | null> {
  if (typeof document === 'undefined') return null;

  const file = await new Promise<File | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp,image/*';
    input.style.display = 'none';
    let settled = false;
    const finish = (picked: File | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('focus', onFocusBack, true);
      input.remove();
      resolve(picked);
    };
    const onFocusBack = () => {
      setTimeout(() => {
        if (!settled) finish(input.files?.[0] ?? null);
      }, 350);
    };
    input.onchange = () => finish(input.files?.[0] ?? null);
    input.oncancel = () => finish(null);
    document.body.appendChild(input);
    window.addEventListener('focus', onFocusBack, true);
    input.click();
  });

  if (!file) return null;

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法解析所选图片文件'));
      el.src = objectUrl;
    });
    const w = Math.max(1, img.naturalWidth || img.width);
    const h = Math.max(1, img.naturalHeight || img.height);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器 Canvas 2D 上下文不可用');
    ctx.drawImage(img, 0, 0, w, h);
    return canvas;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Web / 移动端通用交互式抓屏与裁剪：
 * - 桌面浏览器优先调用 getDisplayMedia 捕获单帧并立刻释放视频轨；
 * - 移动端浏览器（无 getDisplayMedia）自动回落为系统图片/截图选择器；
 * - 捕获后呼出页内全屏 WebSnipperModal 供拖拽裁剪或一键截取整张画面。
 */
export async function runWebInteractiveSnip(): Promise<EncodedWebKeyframe | null> {
  const hasDisplayMedia =
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function';

  useRuntimeStore.getState().setWebSnipCapturing(true);
  try {
    // 等待两帧渲染，确保页内悬浮窗在浏览器截屏或选择画面前先彻底隐藏
    if (typeof requestAnimationFrame === 'function') {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    }

    const sourceCanvas = hasDisplayMedia
      ? await captureFrameFromDisplayMedia()
      : await pickImageFileToCanvas();

    if (!sourceCanvas) {
      return null;
    }

    const previewDataUrl = sourceCanvas.toDataURL('image/jpeg', 0.85);
    // 若用户从浏览器 Document PiP 置顶窗触发抓屏，尝试把承载裁剪弹层的主标签页拉回前台
    if (typeof window !== 'undefined' && typeof window.focus === 'function') {
      try {
        window.focus();
      } catch {
        // 浏览器策略拦截时静默忽略
      }
    }
    const pickedRect = await new Promise<WebSnipNormRect | null>((resolve) => {
      const prev = useRuntimeStore.getState().webSnipRequest;
      if (prev) {
        prev.resolve(null);
      }
      useRuntimeStore.getState().setWebSnipRequest({
        screenshotDataUrl: previewDataUrl,
        width: sourceCanvas.width,
        height: sourceCanvas.height,
        resolve: (rect) => {
          useRuntimeStore.getState().setWebSnipRequest(null);
          resolve(rect);
        },
      });
    });

    if (!pickedRect) {
      return null;
    }

    return cropAndEncodeCanvasWithinBudget(sourceCanvas, pickedRect);
  } finally {
    useRuntimeStore.getState().setWebSnipCapturing(false);
  }
}
