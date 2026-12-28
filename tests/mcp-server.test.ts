import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const MCP_ENTRY = resolve(process.cwd(), 'mcp-server/dist/index.js');

async function runMcpCalls(
  dataDir: string,
  calls: Array<{ name: string; arguments: Record<string, unknown> }>,
): Promise<Array<Record<string, unknown>>> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn(process.execPath, [MCP_ENTRY], {
      env: { ...process.env, VOICE_KITCHEN_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: Array<Record<string, unknown>> = [];
    let buf = '';
    let stderr = '';
    let nextCallIdx = 0;

    const sendNextCall = () => {
      const c = calls[nextCallIdx];
      if (!c) return;
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2 + nextCallIdx,
          method: 'tools/call',
          params: { name: c.name, arguments: c.arguments },
        }) + '\n',
      );
    };

    const timer = setTimeout(() => {
      proc.kill();
      rejectPromise(new Error(`MCP timeout. stderr=${stderr}`));
    }, 8000);

    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    proc.stdout.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as { id?: number; result?: Record<string, unknown> };
          if (msg.id === 1 && msg.result) {
            proc.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
            );
            sendNextCall();
          } else if (typeof msg.id === 'number' && msg.id >= 2 && msg.result) {
            responses.push(msg.result);
            nextCallIdx += 1;
            if (nextCallIdx >= calls.length) {
              clearTimeout(timer);
              proc.kill();
              resolvePromise(responses);
            } else {
              sendNextCall();
            }
          }
        } catch {
          // ignore partial chunks
        }
      }
    });

    proc.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'vitest', version: '1.0' },
        },
      }) + '\n',
    );
  });
}

function parseToolText(result: Record<string, unknown>): unknown {
  const content = result.content as Array<{ text?: string }> | undefined;
  return JSON.parse(content?.[0]?.text ?? '{}');
}

describe('MCP Server Single-Writer & Stitched Segment Re-Translation', () => {
  it('writes summary.json without mutating session.json, and re-queues stitched segments', async () => {
    if (!existsSync(MCP_ENTRY)) {
      throw new Error(`Missing built MCP entry: ${MCP_ENTRY} (run npm run mcp:build first)`);
    }

    const tempRoot = mkdtempSync(join(tmpdir(), 'vk-mcp-test-'));
    try {
      const sessionId = 'rec-mcp-test-001';
      const sessionDir = join(tempRoot, 'sessions', sessionId);
      mkdirSync(sessionDir, { recursive: true });

      const initialSession = {
        id: sessionId,
        title: 'MCP 联动测试',
        createdAt: Date.now(),
        durationMs: 12000,
        sourceLanguage: 'en-US',
        targetLanguage: 'zh-CN',
        segments: [
          {
            id: 'seg-1',
            speakerId: 'me',
            speakerLabel: '我方',
            startMs: 0,
            endMs: 2000,
            text: 'Hello everyone',
            translation: '大家好',
          },
          {
            id: 'seg-2',
            speakerId: 'remote',
            speakerLabel: '对方',
            startMs: 2500,
            endMs: 5000,
            text: 'Let us review',
            language: 'en-US',
          },
          {
            id: 'seg-3',
            speakerId: 'me',
            speakerLabel: '我方',
            startMs: 5200,
            endMs: 7000,
            text: '好的，我们现在开始吧',
            language: 'zh-CN',
          },
        ],
      };
      const sessionFile = join(sessionDir, 'session.json');
      const originalRaw = JSON.stringify(initialSession, null, 2);
      writeFileSync(sessionFile, originalRaw, 'utf8');

      // 1. Push initial translation for seg-2 + save_summary
      const [pending1, , , list1] = await runMcpCalls(tempRoot, [
        { name: 'get_pending_segments', arguments: { sessionId } },
        {
          name: 'push_live_translations',
          arguments: {
            sessionId,
            translations: [{ segmentId: 'seg-2', translation: '我们来回顾一下' }],
          },
        },
        {
          name: 'save_summary',
          arguments: {
            sessionId,
            templateId: 'general-meeting',
            summaryMarkdown: '# 测试纪要\n\n核心结论。',
            targetLanguage: 'zh-CN',
          },
        },
        { name: 'list_recordings', arguments: { limit: 5 } },
      ]);

      const pending1Data = parseToolText(pending1) as {
        recentContext: Array<{ text: string; translation: string }>;
        pending: Array<{ id: string }>;
      };
      expect(pending1Data.recentContext.length).toBe(1);
      expect(pending1Data.recentContext[0]?.translation).toBe('大家好');
      expect(pending1Data.pending.map((p) => p.id)).toEqual(['seg-2']);

      // Single-writer check: session.json MUST NOT have been mutated by save_summary
      expect(readFileSync(sessionFile, 'utf8')).toBe(originalRaw);
      const summaryJson = JSON.parse(readFileSync(join(sessionDir, 'summary.json'), 'utf8')) as {
        summaryMarkdown: string;
        summaryTemplateId: string;
        summaryTargetLanguage: string;
      };
      expect(summaryJson.summaryMarkdown).toContain('测试纪要');
      expect(summaryJson.summaryTargetLanguage).toBe('zh-CN');

      const list1Data = parseToolText(list1) as Array<{
        id: string;
        hasSummary: boolean;
        pendingSegmentCount: number;
        isRecentlyActive: boolean;
      }>;
      expect(list1Data[0]?.id).toBe(sessionId);
      expect(list1Data[0]?.hasSummary).toBe(true);
      expect(list1Data[0]?.pendingSegmentCount).toBe(0);
      expect(list1Data[0]?.isRecentlyActive).toBe(true);

      // 2. Simulate Desktop stitching more words onto seg-2 (same id, updated text, cleared translation)
      initialSession.segments[1].text = 'Let us review the Q4 roadmap together';
      writeFileSync(sessionFile, JSON.stringify(initialSession, null, 2), 'utf8');

      const [pending2] = await runMcpCalls(tempRoot, [
        { name: 'get_pending_segments', arguments: { sessionId } },
      ]);
      const pending2Data = parseToolText(pending2) as {
        pending: Array<{ id: string; text: string }>;
      };
      // Must re-queue seg-2 because sourceText changed!
      expect(pending2Data.pending.map((p) => p.id)).toEqual(['seg-2']);
      expect(pending2Data.pending[0]?.text).toBe('Let us review the Q4 roadmap together');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('tracks active_recording.json across long silence, skips system segments, and includes ELI5 in template fallback', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'vk-mcp-heartbeat-'));
    try {
      const sessionId = 'rec-mcp-hb-001';
      const sessionDir = join(tempRoot, 'sessions', sessionId);
      mkdirSync(sessionDir, { recursive: true });
      const sessionFile = join(sessionDir, 'session.json');
      writeFileSync(
        sessionFile,
        JSON.stringify(
          {
            id: sessionId,
            title: '长静音心跳测试',
            createdAt: Date.now() - 60_000,
            durationMs: 0,
            sourceLanguage: 'en-US',
            targetLanguage: 'zh-CN',
            segments: [
              {
                id: 'seg-sys',
                speakerId: 'system',
                speakerLabel: '系统提示',
                startMs: 0,
                endMs: 1000,
                text: '[此段语音被跳过]',
              },
              {
                id: 'seg-real',
                speakerId: 'remote',
                speakerLabel: '对方',
                startMs: 1000,
                endMs: 3000,
                text: 'Please review the design.',
                language: 'en-US',
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );
      // Backdate session.json mtime by 45 seconds (simulating >15s silence)
      const oldTime = new Date(Date.now() - 45_000);
      utimesSync(sessionFile, oldTime, oldTime);

      const markerPath = join(tempRoot, 'active_recording.json');
      writeFileSync(
        markerPath,
        JSON.stringify({ sessionId, pid: process.pid, startedAt: Date.now() - 45_000 }),
        'utf8',
      );

      const [pendingActive, templatesRes] = await runMcpCalls(tempRoot, [
        { name: 'get_pending_segments', arguments: { sessionId } },
        { name: 'list_templates', arguments: {} },
      ]);
      const activeData = parseToolText(pendingActive) as {
        recordingActive: boolean;
        pending: Array<{ id: string }>;
      };
      expect(activeData.recordingActive).toBe(true);
      expect(activeData.pending.map((p) => p.id)).toEqual(['seg-real']);

      const templatesData = parseToolText(templatesRes) as Array<{ id: string }>;
      expect(templatesData.some((t) => t.id === 'eli5-simple')).toBe(true);
      expect(templatesData.some((t) => t.id === 'unresolved-investigate-prompt')).toBe(true);

      // Removing active_recording.json immediately ends active status
      unlinkSync(markerPath);
      const [pendingStopped] = await runMcpCalls(tempRoot, [
        { name: 'get_pending_segments', arguments: { sessionId } },
      ]);
      const stoppedData = parseToolText(pendingStopped) as { recordingActive: boolean };
      expect(stoppedData.recordingActive).toBe(false);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15_000);
});
