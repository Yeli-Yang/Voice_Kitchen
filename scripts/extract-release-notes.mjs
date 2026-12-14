import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ASSETS_FOOTER = `### 下载资产说明
- **Windows 安装包 (\`VoiceKitchen_*_x64-setup.exe\`)**：轻量主包，默认安装至 \`C:\\Program Files\\VoiceKitchen\`，开箱支持原生 WASAPI Loopback 双轨内录；离线转写可在应用内「服务配置 → 语音转文字 → 本地 Whisper」一键按需下载。
- **macOS 安装包 (\`VoiceKitchen_*.dmg\`)**：轻量主包，支持 macOS 14.2+（分别提供 Apple Silicon \`aarch64\` 与 Intel \`x86_64\` 原生安装包），内置原生 Core Audio Process Tap 双轨内录，无需安装第三方虚拟声卡。
- **离线 Whisper 引擎包 (\`voice-kitchen-whisper-*.zip\`)**：供桌面端按需一键下载安装的 \`whisper-cli\` / \`whisper-server\` 运行时组件（\`win-x64\` / \`macos-arm64\` / \`macos-x64\`）。
- **Web PWA 静态发布包 (\`voice-kitchen-web-*.zip\`)**：可部署至 Cloudflare Workers 或任意静态站点。
- **本地 MCP Server (\`voice-kitchen-mcp-*.zip\`)**：兼容官方 Claude Code、Cursor、Codex CLI、Gemini CLI、Hermes、OpenClaw（零 OAuth / 零反代）。
- **校验文件 (\`SHA256SUMS.txt\`)**：包含全部桌面安装包、Whisper 引擎包、Web 与 MCP 归档的 SHA-256 校验摘要。`;

function parseChangelogSections(raw) {
  const lines = raw.split(/\r?\n/);
  const sections = [];
  let currentTag = null;
  let currentTitle = null;
  let buffer = [];

  const flush = () => {
    if (!currentTag) return;
    sections.push({
      tag: currentTag,
      title: currentTitle,
      body: buffer.join('\n').trim(),
    });
  };

  for (const line of lines) {
    const match = line.match(/^##\s+(v\d+\.\d+\.\d+(?:-[^\s(]+)?)(?:\s*\([^)]*\))?\s*$/);
    if (match) {
      flush();
      currentTag = match[1];
      currentTitle = line.replace(/^##\s+/, '').trim();
      buffer = [];
    } else if (currentTag) {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

function buildFallbackGitNotes(tag) {
  try {
    const tagsRaw = execFileSync('git', ['tag', '--sort=-v:refname'], { encoding: 'utf8' });
    const allTags = tagsRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const idx = allTags.indexOf(tag);
    const range = idx >= 0 && idx + 1 < allTags.length ? `${allTags[idx + 1]}..${tag}` : tag;
    const commits = execFileSync(
      'git',
      ['log', range, '-n', '20', '--pretty=format:- %s (%h)'],
      { encoding: 'utf8' },
    ).trim();
    return commits ? `### 提交变更记录\n${commits}` : '';
  } catch {
    return '';
  }
}

const args = process.argv.slice(2);
const changelogPath = fileURLToPath(new URL('../CHANGELOG.md', import.meta.url));
const changelogRaw = readFileSync(changelogPath, 'utf8');
const sections = parseChangelogSections(changelogRaw);

if (args.includes('--list-tags')) {
  process.stdout.write(`${sections.map((s) => s.tag).join('\n')}\n`);
  process.exit(0);
}

const tag = args.find((a) => !a.startsWith('-'));
if (!tag) {
  console.error('Usage: node scripts/extract-release-notes.mjs <tag> [--with-assets] | --list-tags');
  process.exit(1);
}

const withAssets = args.includes('--with-assets');
const found = sections.find((s) => s.tag === tag);
const body = found?.body || buildFallbackGitNotes(tag) || `Voice Kitchen ${tag} 发布。`;

const parts = [`## Voice Kitchen ${found?.title ?? tag}`, '', body];
if (withAssets) {
  parts.push('', ASSETS_FOOTER);
}

process.stdout.write(`${parts.join('\n').trim()}\n`);
