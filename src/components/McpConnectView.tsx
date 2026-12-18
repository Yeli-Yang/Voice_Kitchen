import { useEffect, useState } from 'react';
import { ShieldCheck, Copy, Check, Terminal, Workflow } from 'lucide-react';
import { getPlatformBridge } from '../services/platform';

const COMPATIBLE_AGENTS = [
  'Claude Code (官方 CLI)',
  'Cursor',
  'Windsurf',
  'OpenAI Codex CLI',
  'Gemini CLI',
  'Hermes Agent',
  'OpenClaw',
];

export function McpConnectView() {
  const bridge = getPlatformBridge();
  const [dataDir, setDataDir] = useState('');
  const [mcpEntry, setMcpEntry] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    void bridge
      .getMcpInstallPaths()
      .then((paths) => {
        setDataDir(paths.dataDir);
        setMcpEntry(paths.defaultMcpEntry);
      })
      .catch(() => {});
  }, [bridge]);

  const defaultMcpPath =
    mcpEntry ||
    (bridge.platformName === 'windows'
      ? '%LOCALAPPDATA%\\VisionKitchen\\mcp\\mcp-server\\dist\\index.js'
      : '~/Library/Application Support/VisionKitchen/mcp/mcp-server/dist/index.js');
  const claudeCliCmd = `claude mcp add voice-kitchen -- node "${defaultMcpPath}"`;
  const mcpJsonSnippet = JSON.stringify(
    {
      mcpServers: {
        'voice-kitchen': {
          command: 'node',
          args: [defaultMcpPath],
          env: {
            VOICE_KITCHEN_DATA_DIR:
              dataDir || (bridge.platformName === 'windows' ? 'C:\\Users\\<User>\\AppData\\Roaming\\VisionKitchen' : '/path/to/VisionKitchen'),
          },
        },
      },
    },
    null,
    2,
  );

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // ignore clipboard permission denial
    }
  };

  return (
    <div className="space-y-4 h-full overflow-y-auto pr-1">
      {/* 合规声明卡片 */}
      <div
        className="vk-card p-5 border-l-4"
        style={{ borderLeftColor: 'var(--vk-green)' }}
      >
        <div className="flex items-start gap-3">
          <div
            className="p-2.5 rounded-2xl shrink-0"
            style={{ background: 'var(--vk-green-soft)', color: 'var(--vk-green)' }}
          >
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <h2 className="vk-section-title text-base">本地 MCP 联动（零 OAuth · 零反代）</h2>
            <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--vk-text-secondary)' }}>
              Vision Kitchen 绝不读取消费级订阅 OAuth Token，也不代理任何订阅接口。所有联动均遵循开放的
              <strong> MCP </strong>协议，由您在 Claude Code 或其他支持 MCP 的 Agent 中主动调用，安全读写本地录音与转写结果。
            </p>
            <div className="flex flex-wrap gap-1.5 mt-3">
              {COMPATIBLE_AGENTS.map((agent) => (
                <span
                  key={agent}
                  className="px-2.5 py-1 rounded-full text-[11px] font-medium"
                  style={{ background: 'var(--vk-surface-subtle)' }}
                >
                  {agent}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* 接入步骤 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="vk-card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Terminal className="w-4 h-4" style={{ color: 'var(--vk-accent)' }} />
              <h3 className="vk-section-title text-sm">1. 一键接入官方 Claude Code</h3>
            </div>
            <button
              type="button"
              onClick={() => void handleCopy('cli', claudeCliCmd)}
              className="vk-pressable px-2.5 py-1 rounded-lg text-xs font-medium border inline-flex items-center gap-1"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              {copiedKey === 'cli' ? (
                <Check className="w-3.5 h-3.5" style={{ color: 'var(--vk-green)' }} />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copiedKey === 'cli' ? '已复制' : '复制命令'}
            </button>
          </div>
          <pre
            className="p-3 rounded-xl text-xs overflow-x-auto font-mono"
            style={{ background: 'var(--vk-surface-subtle)' }}
          >
            {claudeCliCmd}
          </pre>
          <p className="text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
            共享本地数据目录：<code>{dataDir || '自动定位系统应用数据目录'}</code>。
            请确保已解压 Release 的 <code>voice-kitchen-mcp-*.zip</code> 或在仓库执行 <code>npm --prefix mcp-server ci &amp;&amp; npm run mcp:build</code> 生成 <code>mcp-server/dist/index.js</code>。
          </p>
        </div>

        <div className="vk-card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Workflow className="w-4 h-4" style={{ color: 'var(--vk-indigo)' }} />
              <h3 className="vk-section-title text-sm">2. 通用 .mcp.json（跨 Agent 通用）</h3>
            </div>
            <button
              type="button"
              onClick={() => void handleCopy('json', mcpJsonSnippet)}
              className="vk-pressable px-2.5 py-1 rounded-lg text-xs font-medium border inline-flex items-center gap-1"
              style={{ borderColor: 'var(--vk-border)' }}
            >
              {copiedKey === 'json' ? (
                <Check className="w-3.5 h-3.5" style={{ color: 'var(--vk-green)' }} />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copiedKey === 'json' ? '已复制' : '复制 JSON'}
            </button>
          </div>
          <pre
            className="p-3 rounded-xl text-xs overflow-x-auto font-mono"
            style={{ background: 'var(--vk-surface-subtle)' }}
          >
            {mcpJsonSnippet}
          </pre>
        </div>
      </div>

      {/* 暴露的 8 项能力与一键全流程技能说明 */}
      <div className="vk-card p-4 space-y-2.5">
        <h3 className="vk-section-title text-sm">一键全流程协同（推荐）与本地 MCP 工具</h3>
        <div
          className="p-3 rounded-xl border text-xs space-y-1"
          style={{ borderColor: 'var(--vk-accent)', background: 'var(--vk-accent-soft)' }}
        >
          <div className="font-semibold" style={{ color: 'var(--vk-accent)' }}>
            推荐一键启动 · <code>/voice-kitchen</code>（翻译 + 联网核查 + 录后自动总结）
          </div>
          <p style={{ color: 'var(--vk-text-secondary)' }}>
            无需分别启动两个 Skill：录音中通过 <code>wait_for_pending_segments</code> 实时监听并推回译文（350ms 刷新悬浮窗）；录音结束后自动结合 Agent 联网核查术语，生成结构化总结并通过 <code>save_summary</code> 写回导出 PDF。
          </p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
          <div className="p-3 rounded-xl" style={{ background: 'var(--vk-surface-subtle)' }}>
            <div className="font-semibold mb-1">单独录后总结 · <code>/voice-summary</code></div>
            <p style={{ color: 'var(--vk-text-secondary)' }}>
              通过 <code>list_recordings</code>、<code>get_transcript</code>、<code>list_templates</code>、<code>save_summary</code> 读取转写与模板并写回总结。
            </p>
          </div>
          <div className="p-3 rounded-xl" style={{ background: 'var(--vk-surface-subtle)' }}>
            <div className="font-semibold mb-1">单独实时翻译 · <code>/voice-live-translate</code></div>
            <p style={{ color: 'var(--vk-text-secondary)' }}>
              仅需实时翻译时可单独调用；若希望在应用内自动直译，也可在「服务配置 → 大模型」中配置直连 API 或本地 Ollama。
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
