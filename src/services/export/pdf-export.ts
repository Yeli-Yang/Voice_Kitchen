import type { RecordingSession } from '../../types/domain';
import type { PlatformBridge } from '../platform/platform-bridge';
import { renderSafeMarkdown } from '../security/sanitize';
import { formatTimestamp } from '../../utils/time';
import {
  ensureKeyframesReferencedInMarkdown,
  loadKeyframeDataUrls,
  resolveKeyframePlaceholdersInMarkdown,
} from './keyframe-report';

/**
 * 构建支持完整中文/英文/意大利语排版与 Apple 字体美学的打印 HTML 并触发矢量 PDF 导出。
 */
function formatSummaryModeLabel(mode?: RecordingSession['summaryMode']): string {
  if (mode === 'audio-multimodal') return '音频直传';
  if (mode === 'mcp-agent') return 'Agent 联动';
  return '转写稿总结';
}

export function buildSummaryPrintableHtml(
  session: RecordingSession,
  resolvedMarkdownOverride?: string,
): string {
  const markdown =
    resolvedMarkdownOverride !== undefined
      ? resolvedMarkdownOverride
      : session.summaryMarkdown || '_暂无总结内容_';
  const renderedHtml = renderSafeMarkdown(markdown);
  const created = new Date(session.createdAt).toLocaleString();
  const modeLabel = formatSummaryModeLabel(session.summaryMode);

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
  <title>${escapeHtml(session.title)} - Voice Kitchen AI 总结报告</title>
  <style>
    @page { size: A4; margin: 18mm 16mm; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei UI", "Segoe UI", sans-serif;
      color: #1d1d1f;
      line-height: 1.65;
      margin: 0;
      padding: 24px 32px;
      background: #ffffff;
    }
    .header {
      border-bottom: 1px solid #e5e5ea;
      padding-bottom: 14px;
      margin-bottom: 22px;
    }
    h1 {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin: 0 0 6px;
    }
    .meta {
      font-size: 12px;
      color: #6e6e73;
    }
    h2 { font-size: 16px; color: #007aff; margin: 20px 0 8px; }
    h3 { font-size: 14px; color: #1d1d1f; margin: 14px 0 6px; }
    ul, ol { padding-left: 20px; }
    li { margin: 4px 0; }
    blockquote {
      border-left: 3px solid #007aff;
      padding-left: 12px;
      color: #515154;
      margin: 12px 0;
    }
    code {
      background: #f2f2f7;
      padding: 2px 6px;
      border-radius: 5px;
      font-size: 0.9em;
    }
    img {
      max-width: 100%;
      height: auto;
      border-radius: 8px;
      margin: 10px 0;
      display: block;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .footer {
      margin-top: 32px;
      padding-top: 10px;
      border-top: 1px solid #e5e5ea;
      font-size: 11px;
      color: #86868b;
      display: flex;
      justify-content: space-between;
    }
  </style>
</head>
<body>
  <div class="header">
    <h1>${escapeHtml(session.title)}</h1>
    <div class="meta">录制时间：${escapeHtml(created)} · 时长：${formatTimestamp(session.durationMs)} · 方式：${escapeHtml(modeLabel)}</div>
  </div>
  <main>${renderedHtml}</main>
  <div class="footer">
    <span>由 Voice Kitchen 生成</span>
    <span>本地优先 · 隐私可控</span>
  </div>
</body>
</html>`;
}

function waitForDocumentImages(doc: Document, timeoutMs = 3000): Promise<void> {
  const imgs = Array.from(doc.images ?? []);
  const pending = imgs.filter((img) => !img.complete);
  if (pending.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    let remaining = pending.length;
    const onDone = () => {
      remaining -= 1;
      if (remaining <= 0) finish();
    };
    for (const img of pending) {
      img.addEventListener('load', onDone, { once: true });
      img.addEventListener('error', onDone, { once: true });
    }
  });
}

const PDF_IFRAME_FALLBACK_CLEANUP_MS = 5 * 60_000;
let activePrintCleanup: (() => void) | null = null;

export async function exportSummaryToPdf(
  session: RecordingSession,
  bridge?: PlatformBridge,
): Promise<void> {
  let resolvedMarkdown: string | undefined;
  if (session.summaryMarkdown && session.keyframes?.length && bridge) {
    const dataUrls = await loadKeyframeDataUrls(session.keyframes, bridge);
    const withAllKeyframes = ensureKeyframesReferencedInMarkdown(
      session.summaryMarkdown,
      session.keyframes,
    );
    resolvedMarkdown = resolveKeyframePlaceholdersInMarkdown(
      withAllKeyframes,
      session.keyframes,
      dataUrls,
    );
  }

  // 清理上一次导出可能残留的隐藏打印 iframe
  activePrintCleanup?.();

  const html = buildSummaryPrintableHtml(session, resolvedMarkdown);
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow?.document;
  if (!doc) {
    document.body.removeChild(iframe);
    return;
  }
  doc.open();
  doc.write(html);
  doc.close();

  let cleaned = false;
  let printTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (printTimer) {
      clearTimeout(printTimer);
      printTimer = null;
    }
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (activePrintCleanup === cleanup) {
      activePrintCleanup = null;
    }
    if (iframe.parentNode) {
      iframe.parentNode.removeChild(iframe);
    }
  };
  activePrintCleanup = cleanup;
  iframe.contentWindow?.addEventListener('afterprint', cleanup, { once: true });

  await waitForDocumentImages(doc);
  printTimer = setTimeout(() => {
    printTimer = null;
    if (cleaned) return;
    iframe.contentWindow?.focus();
    iframe.contentWindow?.print();
    fallbackTimer = setTimeout(cleanup, PDF_IFRAME_FALLBACK_CLEANUP_MS);
  }, 250);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
