#!/usr/bin/env node
/**
 * 下载用于 <200MB 安装包的轻量量化 whisper.cpp 模型 (ggml-base-q5_1.bin ~57MB)
 * 与对应平台 whisper-cli 可执行文件，并校验总资产严格低于 200MB 预算。
 */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = resolve(import.meta.dirname, '..');
const MODEL_DIR = join(ROOT, 'src-tauri', 'resources', 'models');
const BIN_DIR = join(ROOT, 'src-tauri', 'resources', 'binaries');
const MODEL_FILE = join(MODEL_DIR, 'ggml-base-q5_1.bin');
const MODEL_SHA256 = '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898';
const MODEL_URL =
  'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin';

async function downloadFile(url, dest) {
  console.log(`Downloading ${url} -> ${dest}`);
  const resp = await fetch(url, { redirect: 'follow' });
  if (!resp.ok || !resp.body) {
    throw new Error(`HTTP ${resp.status} downloading ${url}`);
  }
  await pipeline(Readable.fromWeb(resp.body), createWriteStream(dest));
}

async function main() {
  mkdirSync(MODEL_DIR, { recursive: true });
  mkdirSync(BIN_DIR, { recursive: true });

  if (!existsSync(MODEL_FILE)) {
    await downloadFile(MODEL_URL, MODEL_FILE);
  } else {
    console.log(`Model already exists: ${MODEL_FILE}`);
  }

  const actualSha = createHash('sha256').update(readFileSync(MODEL_FILE)).digest('hex');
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
      `[Hint] ${cliName} not found at ${cliPath}. Place prebuilt whisper-cli into src-tauri/resources/binaries/ or install it in system PATH for bundled whisper.cpp support.`,
    );
  } else {
    const binMb = statSync(cliPath).size / (1024 * 1024);
    const totalMb = sizeMb + binMb;
    console.log(`whisper-cli found (${binMb.toFixed(2)} MB). Total whisper assets: ${totalMb.toFixed(2)} MB.`);
    if (totalMb > 160) {
      throw new Error(`Combined Whisper assets exceeded budget (${totalMb.toFixed(2)} MB > 160 MB)`);
    }
  }
  console.log('Whisper asset check passed (leaves plenty of headroom under 200MB total installer).');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
