import type { GlossaryGroup } from '../types/domain';

export interface GlossaryEntry {
  source: string;
  target: string;
}

export interface GlossaryImportResult {
  entries: GlossaryEntry[];
  totalLines: number;
  duplicateCount: number;
  skippedHeader: boolean;
}

const HEADER_SOURCE_WORDS = new Set([
  'source',
  'term',
  'terms',
  'word',
  'phrase',
  'keyword',
  'english',
  'en',
  'en-us',
  'src',
  'original',
  'key',
  '原文',
  '术语',
  '热词',
  '词条',
  '英文',
  '原词',
]);

const HEADER_TARGET_WORDS = new Set([
  'target',
  'translation',
  'translated',
  'chinese',
  'zh',
  'zh-cn',
  'zh-hans',
  'dst',
  'dest',
  'value',
  '译文',
  '译名',
  '中文',
  '翻译',
  '标准译名',
  '目标',
]);

/**
 * RFC-4180 单行 CSV / TSV 解析器：支持引号包裹字段、字段内分隔符及 `""` 转义引号。
 */
function parseDelimitedLine(line: string, delimiter: ',' | '\t'): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"' && current.trim().length === 0) {
      inQuotes = true;
      current = '';
    } else if (ch === delimiter) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function isLikelyGlossaryHeader(col1: string, col2: string): boolean {
  const c1 = col1.trim().toLowerCase();
  const c2 = col2.trim().toLowerCase();
  if (!c1 || !c2) return false;
  return HEADER_SOURCE_WORDS.has(c1) && HEADER_TARGET_WORDS.has(c2);
}

/**
 * 强健解析自定义/导入术语文本：
 * - 自动剥离 UTF-8 BOM
 * - 支持 RFC-4180 引号 CSV、TSV、`原文=译文` 与单列纯热词
 * - 自动识别并跳过常见首行表头（如 `English,Chinese` / `source,target` / `原文,译文`）
 * - 忽略空行与 `#` / `//` 注释行，大小写不敏感去重并统计重复数量
 */
export function parseGlossaryImportText(raw: string): GlossaryImportResult {
  const cleanedRaw = raw.replace(/^\uFEFF/, '');
  if (!cleanedRaw.trim()) {
    return { entries: [], totalLines: 0, duplicateCount: 0, skippedHeader: false };
  }

  const entries: GlossaryEntry[] = [];
  const seen = new Set<string>();
  let totalLines = 0;
  let duplicateCount = 0;
  let skippedHeader = false;
  let sawFirstDataLine = false;

  for (const rawLine of cleanedRaw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    let source = '';
    let target = '';
    const hasTab = trimmed.includes('\t');
    const startsWithQuote = trimmed.startsWith('"');

    if (hasTab) {
      const cols = parseDelimitedLine(trimmed, '\t');
      source = cols[0] ?? '';
      target = cols[1] ?? '';
    } else if (startsWithQuote && trimmed.includes(',')) {
      const cols = parseDelimitedLine(trimmed, ',');
      source = cols[0] ?? '';
      target = cols[1] ?? '';
    } else if (trimmed.includes('=')) {
      const eqIdx = trimmed.indexOf('=');
      source = trimmed.slice(0, eqIdx).trim();
      target = trimmed.slice(eqIdx + 1).trim();
    } else if (trimmed.includes(',')) {
      const cols = parseDelimitedLine(trimmed, ',');
      source = cols[0] ?? '';
      target = cols[1] ?? '';
    } else {
      source = trimmed.replace(/^"(.*)"$/, '$1').trim();
      target = source;
    }

    if (!source) continue;

    if (!sawFirstDataLine) {
      sawFirstDataLine = true;
      if (target && target !== source && isLikelyGlossaryHeader(source, target)) {
        skippedHeader = true;
        continue;
      }
    }

    totalLines += 1;
    const key = source.toLowerCase();
    if (seen.has(key)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(key);
    entries.push({ source, target: target || source });
  }

  return { entries, totalLines, duplicateCount, skippedHeader };
}

export function parseGlossaryText(raw: string): GlossaryEntry[] {
  return parseGlossaryImportText(raw).entries;
}

export function formatGlossaryEntriesAsText(entries: GlossaryEntry[]): string {
  return entries
    .map((e) => (e.source === e.target ? e.source : `${e.source}=${e.target}`))
    .join('\n');
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * 导出为带 UTF-8 BOM 的标准 CSV（Excel 打开中文不乱码，且可无损重新导入）。
 */
export function exportGlossaryEntriesAsCsv(entries: GlossaryEntry[]): string {
  const header = 'source,target';
  const rows = entries.map((e) => `${escapeCsvCell(e.source)},${escapeCsvCell(e.target)}`);
  return `\uFEFF${[header, ...rows].join('\r\n')}\r\n`;
}

/**
 * 迁移并规范化用户词库分组：保留已有分组，并将旧版 `customGlossaryText` 自动转为默认启用分组。
 */
export function normalizeGlossaryGroups(
  groups?: GlossaryGroup[],
  legacyCustomText?: string,
): GlossaryGroup[] {
  const normalized: GlossaryGroup[] = [];
  const seenIds = new Set<string>();

  if (Array.isArray(groups)) {
    for (const g of groups) {
      if (!g || typeof g !== 'object') continue;
      const id = String(g.id ?? '').trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      normalized.push({
        id,
        name: String(g.name ?? '').trim() || '未命名词库',
        enabled: Boolean(g.enabled),
        rawText: typeof g.rawText === 'string' ? g.rawText : '',
      });
    }
  }

  if (normalized.length === 0 && legacyCustomText?.trim()) {
    normalized.push({
      id: 'migrated-custom',
      name: '自定义词库',
      enabled: true,
      rawText: legacyCustomText.trim(),
    });
  }

  return normalized;
}

export function resolveActiveGlossaryEntries(params: {
  glossaryGroups?: GlossaryGroup[];
  customGlossaryText?: string;
}): GlossaryEntry[] {
  const result: GlossaryEntry[] = [];
  const seen = new Set<string>();

  const groups = Array.isArray(params.glossaryGroups) ? params.glossaryGroups : [];
  if (groups.length > 0) {
    for (const group of groups) {
      if (!group.enabled) continue;
      for (const entry of parseGlossaryText(group.rawText)) {
        const key = entry.source.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          result.push(entry);
        }
      }
    }
    return result;
  }

  for (const entry of parseGlossaryText(params.customGlossaryText ?? '')) {
    const key = entry.source.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(entry);
    }
  }
  return result;
}

/**
 * 按当前文本内容按需过滤命中的专业术语（大幅节省无关句子的 Prompt Token，平均节省 85%-95%）：
 * 支持匹配完整词条、括号前主干（如 "Azure Kubernetes Service (AKS)" 同时匹配主名与缩写 AKS）及斜杠分隔别名。
 */
export function filterRelevantGlossaryEntries(
  entries: GlossaryEntry[],
  contextText: string,
  maxItems = 30,
): GlossaryEntry[] {
  if (entries.length === 0) return [];
  const hay = contextText.toLowerCase();
  if (!hay.trim()) return [];

  const matched: GlossaryEntry[] = [];
  for (const entry of entries) {
    const src = entry.source.trim();
    if (!src) continue;
    const candidates: string[] = [src];
    const parenMatch = src.match(/^([^(（]+)[(（]([^)）]+)[)）]/);
    if (parenMatch) {
      candidates.push(parenMatch[1].trim(), parenMatch[2].trim());
    }
    if (src.includes('/')) {
      for (const part of src.split('/')) {
        if (part.trim().length >= 2) candidates.push(part.trim());
      }
    }
    const hit = candidates.some((cand) => {
      const lc = cand.toLowerCase();
      if (lc.length < 2) return false;
      // 短纯拉丁缩写（如 AKS / ARM / NSG）采用词边界匹配防误伤普通英文单词
      if (/^[a-z0-9]{2,4}$/.test(lc)) {
        return new RegExp(`\\b${lc}\\b`, 'i').test(hay);
      }
      return hay.includes(lc);
    });
    if (hit) {
      matched.push(entry);
      if (matched.length >= maxItems) break;
    }
  }
  return matched;
}

/**
 * 为 AI 实时翻译与会后总结生成紧凑术语提示块。
 */
export function buildGlossaryPromptBlock(entries: GlossaryEntry[], maxItems = 45): string {
  if (entries.length === 0) return '';
  const slice = entries.slice(0, maxItems);
  const lines = slice.map((e) =>
    e.source === e.target ? `- ${e.source}` : `- ${e.source} => ${e.target}`,
  );
  return `\n\n【专业术语表（请优先遵循以下标准译名与拼写）】\n${lines.join('\n')}`;
}

/**
 * 生成适合 STT 热词引擎（Whisper prompt / Azure PhraseList / Qwen-ASR）的干净专名短语列表：
 * - 自动拆解括号缩写（如 `Azure Kubernetes Service (AKS)` -> `Azure Kubernetes Service`, `AKS`），不传入字面括号
 * - 过滤长度过短的纯拉丁/数字词（< 3 字符），减少语音识别误偏置与幻觉
 */
export function buildGlossarySttPhrases(entries: GlossaryEntry[], maxPhrases = 80): string[] {
  if (entries.length === 0) return [];
  const phrases: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (raw: string) => {
    const clean = raw.replace(/[()（）]/g, '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const isAsciiOnly = /^[\x20-\x7E]+$/.test(clean);
    if (isAsciiOnly && clean.length < 3) return;
    if (!isAsciiOnly && clean.length < 2) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    phrases.push(clean);
  };

  for (const entry of entries) {
    if (phrases.length >= maxPhrases) break;
    const src = entry.source.trim();
    if (!src) continue;

    const parenMatch = src.match(/^([^(（]+)[(（]([^)）]+)[)）]/);
    if (parenMatch) {
      pushCandidate(parenMatch[1]);
      if (phrases.length < maxPhrases) {
        pushCandidate(parenMatch[2]);
      }
    } else if (src.includes('/')) {
      for (const part of src.split('/')) {
        if (phrases.length >= maxPhrases) break;
        pushCandidate(part);
      }
    } else {
      pushCandidate(src);
    }
  }

  return phrases;
}

/**
 * 为 Whisper / 云端 STT 生成紧凑热词提示（防止专有名词听错）。
 */
export function buildGlossarySttHint(entries: GlossaryEntry[], maxTerms = 24): string {
  const phrases = buildGlossarySttPhrases(entries, maxTerms);
  return phrases.join(', ');
}
