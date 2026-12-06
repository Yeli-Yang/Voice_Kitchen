import { useAppStore } from '../../store/app-store';
import type { RecordingSession } from '../../types/domain';
import { sanitizeFilename } from '../../utils/time';
import { getPlatformBridge } from '../platform';
import type { PlatformBridge } from '../platform/platform-bridge';
import { exportSummaryToPdf } from './pdf-export';
import { buildDocxTranscript, buildMarkdownTranscript } from './text-export';

export async function exportSessionWavFile(
  session: RecordingSession,
  bridge: PlatformBridge = getPlatformBridge(),
): Promise<boolean> {
  return await bridge.exportSessionWav(
    session.id,
    `${sanitizeFilename(session.title)}.wav`,
    session.wavPath,
  );
}

export async function exportSessionMarkdownFile(
  session: RecordingSession,
  bridge: PlatformBridge = getPlatformBridge(),
): Promise<boolean> {
  const md = buildMarkdownTranscript(session);
  return await bridge.exportTextFile(`${sanitizeFilename(session.title)}.md`, md, [
    { name: 'Markdown 文档', extensions: ['md'] },
  ]);
}

export async function exportSessionDocxFile(
  session: RecordingSession,
  bridge: PlatformBridge = getPlatformBridge(),
): Promise<boolean> {
  const bytes = await buildDocxTranscript(session);
  return await bridge.exportBinaryFile(`${sanitizeFilename(session.title)}.docx`, bytes, [
    { name: 'Word 文档', extensions: ['docx'] },
  ]);
}

export function exportSessionSummaryPdf(session: RecordingSession): void {
  exportSummaryToPdf(session);
}

/**
 * 将当前 Store 中最新版本的指定会话元数据持久化到底层存储（桌面磁盘 / 浏览器 IndexedDB）。
 */
export async function persistSessionById(
  sessionId: string,
  bridge: PlatformBridge = getPlatformBridge(),
): Promise<void> {
  const latest = useAppStore.getState().sessions.find((s) => s.id === sessionId);
  if (!latest) return;
  await bridge.saveSessionData(sessionId, JSON.stringify(latest, null, 2));
}
