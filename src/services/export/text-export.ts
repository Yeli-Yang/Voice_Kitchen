import { getLanguageOption, getSourceLanguageLabel } from '../../config/languages';
import type { RecordingSession } from '../../types/domain';
import { formatTimestamp, sanitizeFilename } from '../../utils/time';

export { formatTimestamp, sanitizeFilename };

/**
 * 导出 STT 文本为 Markdown (.md)
 */
export function buildMarkdownTranscript(session: RecordingSession): string {
  const srcLang = getSourceLanguageLabel(session.sourceLanguage);
  const tgtLang = getLanguageOption(session.targetLanguage).name;
  const created = new Date(session.createdAt).toLocaleString();

  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- **录制时间**：${created}`,
    `- **音频时长**：${formatTimestamp(session.durationMs)}`,
    `- **源语言 / 目标语言**：${srcLang} → ${tgtLang}`,
    `- **音轨**：${session.hasMicAudio ? '麦克风（我方）' : ''}${session.hasMicAudio && session.hasSystemAudio ? ' + ' : ''}${session.hasSystemAudio ? '系统音频（对方）' : ''}`,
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
