import { Document, HeadingLevel, Packer, Paragraph, TextRun } from 'docx';
import { getLanguageOption } from '../../config/languages';
import type { RecordingSession } from '../../types/domain';

export function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  return cleaned || 'voice-kitchen-export';
}

export function formatTimestamp(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * 导出 STT 文本为 Markdown (.md)
 */
export function buildMarkdownTranscript(session: RecordingSession): string {
  const srcLang = getLanguageOption(session.sourceLanguage).name;
  const tgtLang = getLanguageOption(session.targetLanguage).name;
  const created = new Date(session.createdAt).toLocaleString();

  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- **录制时间**：${created}`,
    `- **音频时长**：${formatTimestamp(session.durationMs)}`,
    `- **源语言 / 目标语言**：${srcLang} → ${tgtLang}`,
    `- **音轨**：${session.hasMicAudio ? '麦克风(我方)' : ''}${session.hasMicAudio && session.hasSystemAudio ? ' + ' : ''}${session.hasSystemAudio ? '系统内录(对方)' : ''}`,
    '',
    '---',
    '',
    '## 转写记录',
    '',
  ];

  const exportSegments = session.segments.filter((seg) => seg.speakerId !== 'system');
  const skippedSystemCount = session.segments.length - exportSegments.length;

  if (exportSegments.length === 0) {
    lines.push('_（本次录音未产生 STT 转写文本）_');
  } else {
    for (const seg of exportSegments) {
      lines.push(`### [${formatTimestamp(seg.startMs)}] ${seg.speakerLabel}`);
      lines.push(seg.text);
      if (seg.translation) {
        lines.push(`> **译文**：${seg.translation}`);
      }
      lines.push('');
    }
  }
  if (skippedSystemCount > 0) {
    lines.push(
      `> _注：实时转写队列繁忙时曾跳过 ${skippedSystemCount} 段音频（已在导出前自动过滤占位提示，可通过「重新转写」补全）。_`,
    );
  }

  return lines.join('\n');
}

/**
 * 导出 STT 文本为标准 Word (.docx) 文档字节流
 */
export async function buildDocxTranscript(session: RecordingSession): Promise<Uint8Array> {
  const srcLang = getLanguageOption(session.sourceLanguage).name;
  const tgtLang = getLanguageOption(session.targetLanguage).name;
  const created = new Date(session.createdAt).toLocaleString();

  const children: Paragraph[] = [
    new Paragraph({
      text: session.title,
      heading: HeadingLevel.HEADING_1,
      spacing: { after: 160 },
    }),
    new Paragraph({
      children: [
        new TextRun({ text: `录制时间：${created}    `, color: '666666', size: 20 }),
        new TextRun({ text: `时长：${formatTimestamp(session.durationMs)}    `, color: '666666', size: 20 }),
        new TextRun({ text: `语言：${srcLang} → ${tgtLang}`, color: '666666', size: 20 }),
      ],
      spacing: { after: 280 },
    }),
    new Paragraph({
      text: '转写逐字稿',
      heading: HeadingLevel.HEADING_2,
      spacing: { after: 160 },
    }),
  ];

  const exportSegments = session.segments.filter((seg) => seg.speakerId !== 'system');
  if (exportSegments.length === 0) {
    children.push(new Paragraph({ text: '（本次录音未包含转写文本）' }));
  } else {
    for (const seg of exportSegments) {
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: `[${formatTimestamp(seg.startMs)}] ${seg.speakerLabel}`,
              bold: true,
              color: seg.speakerRole === 'me' ? '007AFF' : '5856D6',
              size: 22,
            }),
          ],
          spacing: { before: 160, after: 60 },
        }),
      );
      children.push(
        new Paragraph({
          children: [new TextRun({ text: seg.text, size: 22 })],
          spacing: { after: seg.translation ? 60 : 120 },
        }),
      );
      if (seg.translation) {
        children.push(
          new Paragraph({
            children: [
              new TextRun({ text: '译文：', bold: true, color: '555555', size: 20 }),
              new TextRun({ text: seg.translation, color: '444444', italics: true, size: 20 }),
            ],
            spacing: { after: 140 },
          }),
        );
      }
    }
  }

  const doc = new Document({
    sections: [{ children }],
  });
  const buf = await Packer.toArrayBuffer(doc);
  return new Uint8Array(buf);
}
