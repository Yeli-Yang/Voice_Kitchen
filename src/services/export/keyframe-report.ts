import type { RecordingSession, SessionKeyframe } from '../../types/domain';
import { formatTimestamp, sanitizeFilename } from '../../utils/time';
import type { PlatformBridge } from '../platform/platform-bridge';
import { renderSafeMarkdown } from '../security/sanitize';

const KEYFRAME_MARKER_RE = /\[\[KEYFRAME:#(\d+)\]\]/gi;

export function getKeyframeDisplayNumber(kf: SessionKeyframe, fallbackIdx: number): number {
  return typeof kf.index === 'number' && Number.isFinite(kf.index) && kf.index > 0
    ? kf.index
    : fallbackIdx + 1;
}

function findKeyframeByNumber(
  keyframes: SessionKeyframe[],
  num: number,
): { kf: SessionKeyframe; displayNum: number } | null {
  const exactIdx = keyframes.findIndex((k) => k.index === num);
  if (exactIdx !== -1) {
    return { kf: keyframes[exactIdx], displayNum: num };
  }
  const fallbackIdx = num - 1;
  const candidate = keyframes[fallbackIdx];
  // 仅当旧数据未携带稳定 index 时才按数组下标兜底，防止删帧后 [#1, #3] 将 #2 误映射到 #3
  if (candidate && candidate.index === undefined) {
    return { kf: candidate, displayNum: num };
  }
  return null;
}

export function formatKeyframesForSummaryPrompt(keyframes?: SessionKeyframe[]): string {
  if (!keyframes || keyframes.length === 0) return '';
  const lines = [
    '【已捕获关键屏幕画面（供图文报告佐证）】',
    '以下是会议/演示过程中捕获的关键帧截图及其即时视觉分析。请在最相关的排查步骤、问题现象或结论段落处，单独占一行插入对应占位符（例如 `[[KEYFRAME:#1]]`）以嵌入该截图；不要编造不存在的编号。',
  ];
  keyframes.forEach((kf, idx) => {
    const num = getKeyframeDisplayNumber(kf, idx);
    const ts = formatTimestamp(kf.timestamp);
    const analysisCompact = kf.aiAnalysis.replace(/\s+/g, ' ').trim();
    lines.push(
      `- 关键帧 #${num} [${ts}] ${kf.caption}${analysisCompact ? `：${analysisCompact}` : ''}`,
    );
  });
  return lines.join('\n');
}

/**
 * 若模型正文未显式引用全部关键帧，自动在文末追加「关键画面佐证」区块，保证每张关键帧都在最终报告中呈现。
 */
export function ensureKeyframesReferencedInMarkdown(
  markdown: string,
  keyframes?: SessionKeyframe[],
): string {
  if (!keyframes || keyframes.length === 0) return markdown;
  const referenced = new Set<number>();
  let m: RegExpExecArray | null;
  const re = new RegExp(KEYFRAME_MARKER_RE.source, 'gi');
  while ((m = re.exec(markdown)) !== null) {
    const num = Number.parseInt(m[1], 10);
    if (Number.isFinite(num)) referenced.add(num);
  }

  const missing: number[] = [];
  keyframes.forEach((kf, idx) => {
    const num = getKeyframeDisplayNumber(kf, idx);
    if (!referenced.has(num)) missing.push(num);
  });
  if (missing.length === 0) return markdown;

  const extraLines = ['', '## 关键画面佐证', ''];
  for (const num of missing) {
    extraLines.push(`[[KEYFRAME:#${num}]]`, '');
  }
  return `${markdown.trimEnd()}\n${extraLines.join('\n')}`.trim();
}

/**
 * 将 Markdown 中的 `[[KEYFRAME:#N]]` 占位符替换为内联图片与时间戳图注。
 */
export function resolveKeyframePlaceholdersInMarkdown(
  markdown: string,
  keyframes: SessionKeyframe[] | undefined,
  imageDataUrlById: Record<string, string>,
): string {
  if (!markdown || !keyframes || keyframes.length === 0) return markdown;
  return markdown.replace(KEYFRAME_MARKER_RE, (_full, rawNum: string) => {
    const num = Number.parseInt(rawNum, 10);
    if (!Number.isFinite(num)) return '';
    const found = findKeyframeByNumber(keyframes, num);
    if (!found) return '';
    const { kf, displayNum } = found;
    const src = imageDataUrlById[kf.id];
    const ts = formatTimestamp(kf.timestamp);
    const safeCaption = kf.caption.replace(/[[\]()]/g, ' ').trim() || `关键帧 #${displayNum}`;
    if (!src) {
      return `> 📌 **关键帧 #${displayNum}**（${ts}）· ${safeCaption}`;
    }
    return `\n\n![关键帧 #${displayNum} · ${ts} · ${safeCaption}](${src})\n*📌 关键帧 #${displayNum}（${ts}）· ${safeCaption}*\n\n`;
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildStandaloneSummaryHtml(
  session: RecordingSession,
  resolvedMarkdown: string,
): string {
  const safeBodyHtml = renderSafeMarkdown(resolvedMarkdown);
  const title = escapeHtml(session.title || 'Vision Kitchen 图文总结');
  const createdStr = escapeHtml(new Date(session.createdAt).toLocaleString());
  const durationStr = escapeHtml(formatTimestamp(session.durationMs));
  const kfCount = session.keyframes?.length ?? 0;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title} - Vision Kitchen 图文战报</title>
<style>
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable", "Microsoft YaHei UI", sans-serif;
    color: #1d1d1f;
    background: #f5f5f7;
    margin: 0;
    padding: 32px 16px;
    line-height: 1.72;
  }
  .card {
    max-width: 860px;
    margin: 0 auto;
    background: #ffffff;
    border-radius: 18px;
    padding: 32px 36px;
    box-shadow: 0 12px 32px rgba(0,0,0,0.06);
    border: 1px solid rgba(60,60,67,0.12);
  }
  .meta {
    font-size: 13px;
    color: #6e6e73;
    margin-bottom: 24px;
    padding-bottom: 16px;
    border-bottom: 1px solid rgba(60,60,67,0.12);
  }
  h1 { font-size: 24px; margin: 0 0 8px; letter-spacing: -0.02em; }
  h2 { font-size: 18px; color: #007aff; margin: 24px 0 10px; border-bottom: 1px solid #e5e5ea; padding-bottom: 4px; }
  h3 { font-size: 15px; margin: 18px 0 8px; }
  p { margin: 8px 0; }
  img {
    display: block;
    max-width: 100%;
    height: auto;
    border-radius: 12px;
    border: 1px solid rgba(60,60,67,0.16);
    margin: 14px 0 6px;
    box-shadow: 0 6px 20px rgba(0,0,0,0.08);
  }
  em { color: #515154; font-size: 12px; }
  pre, code {
    background: #f2f2f7;
    border-radius: 8px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  code { padding: 2px 6px; font-size: 0.88em; }
  pre { padding: 12px 14px; overflow-x: auto; }
  pre code { padding: 0; background: transparent; }
  blockquote {
    margin: 12px 0;
    padding: 8px 14px;
    border-left: 3px solid #007aff;
    background: #f5f5f7;
    border-radius: 0 8px 8px 0;
    color: #515154;
  }
  table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 14px; }
  th, td { border: 1px solid #d2d2d7; padding: 8px 10px; text-align: left; }
  th { background: #f5f5f7; }
</style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <div class="meta">生成时间：${createdStr} · 录音时长：${durationStr}${kfCount > 0 ? ` · 含 ${kfCount} 张关键帧截图` : ''} · 由 Vision Kitchen 生成</div>
    <article>${safeBodyHtml}</article>
  </div>
</body>
</html>`;
}

export async function loadKeyframeDataUrls(
  keyframes: SessionKeyframe[] | undefined,
  bridge: PlatformBridge,
): Promise<Record<string, string>> {
  if (!keyframes || keyframes.length === 0 || !bridge.readKeyframeBase64) return {};
  const entries = await Promise.all(
    keyframes.map(async (kf) => {
      try {
        const dataUrl = await bridge.readKeyframeBase64!(kf.imagePath);
        return [kf.id, dataUrl] as const;
      } catch {
        return [kf.id, ''] as const;
      }
    }),
  );
  const out: Record<string, string> = {};
  for (const [id, url] of entries) {
    if (url) out[id] = url;
  }
  return out;
}

export async function exportSessionSummaryHtml(
  session: RecordingSession,
  bridge: PlatformBridge,
): Promise<boolean> {
  if (!session.summaryMarkdown) return false;
  const dataUrls = await loadKeyframeDataUrls(session.keyframes, bridge);
  const withAllKeyframes = ensureKeyframesReferencedInMarkdown(
    session.summaryMarkdown,
    session.keyframes,
  );
  const resolvedMd = resolveKeyframePlaceholdersInMarkdown(
    withAllKeyframes,
    session.keyframes,
    dataUrls,
  );
  const html = buildStandaloneSummaryHtml(session, resolvedMd);
  return await bridge.exportTextFile(`${sanitizeFilename(session.title)}-图文战报.html`, html, [
    { name: 'HTML 图文报告', extensions: ['html'] },
  ]);
}
