#!/usr/bin/env node
/**
 * [可选离线预置脚本] v1.4.0 起桌面安装包已默认采用轻量化主包 + 应用内按需下载（不强依赖内嵌模型）。
 * 若需在本地开发环境预置轻量量化 whisper.cpp 模型 (ggml-base-q5_1.bin ~57MB)，
 * 本脚本使用 .part 临时文件下载并强制核验 SHA-256 后原子重命名落盘，杜绝断网截断残留。
 */
import { createHash } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = resolve(import.meta.dirname, '..');
const MODEL_DIR = join(ROOT, 'src-tauri', 'resources', 'models');
const BIN_DIR = join(ROOT, 'src-tauri', 'resources', 'binaries');
const MODEL_FILE = join(MODEL_DIR, 'ggml-base-q5_1.bin');
const MODEL_PART = `${MODEL_FILE}.part`;
const MODEL_SHA256 = '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898';
const MODEL_URL =
  'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin';

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function downloadAndVerifyAtomic(url, partPath, destPath, expectedSha) {
  console.log(`Downloading ${url} -> ${partPath}`);
  try {
    const resp = await fetch(url, { redirect: 'follow' });
    if (!resp.ok || !resp.body) {
      throw new Error(`HTTP ${resp.status} downloading ${url}`);
    }
    const expectedLen = Number(resp.headers.get('content-length') || '0');
    await pipeline(Readable.fromWeb(resp.body), createWriteStream(partPath));

    const actualLen = statSync(partPath).size;
    if (expectedLen > 0 && actualLen !== expectedLen) {
      throw new Error(`Incomplete download: expected ${expectedLen} bytes, got ${actualLen}`);
    }
    const actualSha = sha256File(partPath);
    if (actualSha !== expectedSha) {
      throw new Error(`Model SHA256 mismatch! Expected ${expectedSha}, got ${actualSha}`);
    }
    renameSync(partPath, destPath);
  } catch (err) {
    if (existsSync(partPath)) {
      try {
        unlinkSync(partPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

async function main() {
  mkdirSync(MODEL_DIR, { recursive: true });
  mkdirSync(BIN_DIR, { recursive: true });

  let needDownload = true;
  if (existsSync(MODEL_FILE)) {
    const existingSha = sha256File(MODEL_FILE);
    if (existingSha === MODEL_SHA256) {
      console.log(`Model already exists and SHA256 verified: ${MODEL_FILE}`);
      needDownload = false;
    } else {
      console.warn(`Existing model failed SHA256 (${existingSha}); removing and re-downloading...`);
      unlinkSync(MODEL_FILE);
    }
  }

  if (needDownload) {
    await downloadAndVerifyAtomic(MODEL_URL, MODEL_PART, MODEL_FILE, MODEL_SHA256);
  }

  const actualSha = sha256File(MODEL_FILE);
  if (actualSha !== MODEL_SHA256) {
    throw new Error(`Model SHA256 mismatch! Expected ${MODEL_SHA256}, got ${actualSha}`);
  }
  console.log(`Model SHA256 verified: ${actualSha}`);

  const sizeMb = statSync(MODEL_FILE).size / (1024 * 1024);
  console.log(`Model size: ${sizeMb.toFixed(2)} MB`);
  if (sizeMb > 120) {
    throw new Error(`Model exceeded budget (${sizeMb.toFixed(2)} MB > 120 MB)`);
  }

  const cliName = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  const cliPath = join(BIN_DIR, cliName);
  if (!existsSync(cliPath)) {
    console.warn(
      `[Hint] ${cliName} not found at ${cliPath}. Place prebuilt whisper-cli into src-tauri/resources/binaries/ or use in-app one-click Whisper download.`,
    );
  } else {
    const binMb = statSync(cliPath).size / (1024 * 1024);
    const totalMb = sizeMb + binMb;
    console.log(`whisper-cli found (${binMb.toFixed(2)} MB). Total whisper assets: ${totalMb.toFixed(2)} MB.`);
    if (totalMb > 160) {
      throw new Error(`Combined Whisper assets exceeded budget (${totalMb.toFixed(2)} MB > 160 MB)`);
    }
  }
  console.log('Whisper asset check passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
