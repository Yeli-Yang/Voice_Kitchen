import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 语音厨房合规本地 MCP Server
 * - 仅读写本机 VoiceKitchen 数据目录
 * - 严禁接触任何 OAuth Token 或执行任何 API 代理
 * - 兼容 Claude Code、Cursor、Windsurf、Codex CLI、Gemini CLI、Hermes、OpenClaw
 */
function resolveDataDir(): string {
  if (process.env.VOICE_KITCHEN_DATA_DIR) {
    return process.env.VOICE_KITCHEN_DATA_DIR;
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'VoiceKitchen');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'VoiceKitchen');
  }
  return join(homedir(), '.local', 'share', 'VoiceKitchen');
}

const DATA_DIR = resolveDataDir();
const SESSIONS_DIR = join(DATA_DIR, 'sessions');

function ensureDirs() {
  if (!existsSync(SESSIONS_DIR)) {
    mkdirSync(SESSIONS_DIR, { recursive: true });
  }
}

interface SessionJson {
  id: string;
  title: string;
  createdAt: number;
  durationMs: number;
  sourceLanguage: string;
  targetLanguage: string;
  segments: Array<{
    id: string;
    speakerId: string;
    speakerLabel: string;
    startMs: number;
    endMs: number;
    text: string;
    translation?: string;
  }>;
  summaryMarkdown?: string;
  summaryTemplateId?: string;
}

function readSession(sessionId: string): SessionJson | null {
  const file = join(SESSIONS_DIR, sessionId, 'session.json');
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as SessionJson;
}

const server = new McpServer({
  name: 'voice-kitchen-mcp',
  version: '1.0.0',
});

server.tool(
  'list_recordings',
  '列出语音厨房本地录制会话（含时长、语言与转写片段数）',
  { limit: z.number().int().min(1).max(100).optional() },
  async ({ limit = 20 }) => {
    ensureDirs();
    const dirs = readdirSync(SESSIONS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => readSession(d.name))
      .filter((s): s is SessionJson => s !== null)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            dirs.map((s) => ({
              id: s.id,
              title: s.title,
              createdAt: new Date(s.createdAt).toISOString(),
              durationMs: s.durationMs,
              sourceLanguage: s.sourceLanguage,
              targetLanguage: s.targetLanguage,
              segmentCount: s.segments?.length ?? 0,
              hasSummary: Boolean(s.summaryMarkdown),
            })),
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.tool(
  'get_transcript',
  '读取指定录音会话的带发言人与时间戳转写文本',
  { sessionId: z.string().min(1) },
  async ({ sessionId }) => {
    const session = readSession(sessionId);
    if (!session) {
      return { content: [{ type: 'text', text: `未找到会话: ${sessionId}` }], isError: true };
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              id: session.id,
              title: session.title,
              sourceLanguage: session.sourceLanguage,
              targetLanguage: session.targetLanguage,
              segments: session.segments,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.tool(
  'get_audio_path',
  '获取指定录音会话的无损 WAV 音频本地路径',
  { sessionId: z.string().min(1) },
  async ({ sessionId }) => {
    const wavPath = join(SESSIONS_DIR, sessionId, 'audio.wav');
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            sessionId,
            exists: existsSync(wavPath),
            wavPath,
          }),
        },
      ],
    };
  },
);

server.tool(
  'list_templates',
  '列出语音厨房内置及自定义的 AI 总结模板',
  {},
  async () => {
    const customFile = join(DATA_DIR, 'templates.json');
    const custom = existsSync(customFile) ? JSON.parse(readFileSync(customFile, 'utf8')) : [];
    const builtins = [
      { id: 'general-meeting', name: '通用会议纪要' },
      { id: 'action-items', name: '行动项与待办拆解' },
      { id: 'bilingual-study', name: '双语对照学习笔记' },
      { id: 'interview-review', name: '访谈 / 面试复盘' },
      { id: 'tech-decision', name: '技术评审与决策记录' },
    ];
    return {
      content: [{ type: 'text', text: JSON.stringify([...builtins, ...custom], null, 2) }],
    };
  },
);

server.tool(
  'save_summary',
  '将 Agent 生成的 Markdown 总结写回语音厨房指定录音会话（前端可直接查看和导出 PDF）',
  {
    sessionId: z.string().min(1),
    templateId: z.string().default('general-meeting'),
    summaryMarkdown: z.string().min(1),
  },
  async ({ sessionId, templateId, summaryMarkdown }) => {
    const sessionDir = join(SESSIONS_DIR, sessionId);
    const sessionFile = join(sessionDir, 'session.json');
    const session = readSession(sessionId);
    if (!session) {
      return { content: [{ type: 'text', text: `未找到会话: ${sessionId}` }], isError: true };
    }
    session.summaryMarkdown = summaryMarkdown;
    session.summaryTemplateId = templateId;
    writeFileSync(sessionFile, JSON.stringify(session, null, 2), 'utf8');
    writeFileSync(join(sessionDir, 'summary.md'), summaryMarkdown, 'utf8');
    return {
      content: [{ type: 'text', text: `已保存总结至会话 ${sessionId}` }],
    };
  },
);

server.tool(
  'get_pending_segments',
  '增量拉取指定会话中尚未翻译的最新 STT 片段，供准实时翻译联动使用',
  { sessionId: z.string().min(1) },
  async ({ sessionId }) => {
    const session = readSession(sessionId);
    if (!session) {
      return { content: [{ type: 'text', text: `未找到会话: ${sessionId}` }], isError: true };
    }
    const queueFile = join(SESSIONS_DIR, sessionId, 'live_queue.json');
    const translatedIds = new Set<string>();
    if (existsSync(queueFile)) {
      const existing = JSON.parse(readFileSync(queueFile, 'utf8')) as Array<{ segmentId: string }>;
      existing.forEach((item) => translatedIds.add(item.segmentId));
    }
    const pending = (session.segments || []).filter((s) => !s.translation && !translatedIds.has(s.id));
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              sessionId,
              targetLanguage: session.targetLanguage,
              pending,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.tool(
  'push_live_translations',
  '将 Agent 翻译好的片段写回语音厨房实时队列，悬浮窗与主界面会即时刷新译文',
  {
    sessionId: z.string().min(1),
    translations: z.array(
      z.object({
        segmentId: z.string().min(1),
        translation: z.string().min(1),
      }),
    ),
  },
  async ({ sessionId, translations }) => {
    const sessionDir = join(SESSIONS_DIR, sessionId);
    if (!existsSync(sessionDir)) {
      return { content: [{ type: 'text', text: `会话目录不存在: ${sessionId}` }], isError: true };
    }
    const queueFile = join(sessionDir, 'live_queue.json');
    const current: Array<{ segmentId: string; translation: string }> = existsSync(queueFile)
      ? JSON.parse(readFileSync(queueFile, 'utf8'))
      : [];
    const map = new Map(current.map((item) => [item.segmentId, item.translation]));
    for (const item of translations) {
      map.set(item.segmentId, item.translation);
    }
    const merged = Array.from(map.entries()).map(([segmentId, translation]) => ({
      segmentId,
      translation,
    }));
    writeFileSync(queueFile, JSON.stringify(merged, null, 2), 'utf8');
    return {
      content: [{ type: 'text', text: `已写回 ${translations.length} 条实时译文` }],
    };
  },
);

async function main() {
  ensureDirs();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('voice-kitchen-mcp fatal error:', err);
  process.exit(1);
});
