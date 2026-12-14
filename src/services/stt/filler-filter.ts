import { detectTextLanguage } from '../../config/languages';
import type { SourceLanguageCode, SupportedLanguageCode } from '../../types/domain';

export interface FillerFilterOptions {
  language?: SourceLanguageCode | SupportedLanguageCode | null;
  detectedLanguage?: SupportedLanguageCode | null;
}

const HAN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const KANA_RE = /[\u3040-\u30ff]/;
const LATIN_RE = /[A-Za-zÀ-ÿ]/;
const HAS_CONTENT_RE = /[\u3040-\u30ff\u4e00-\u9fff\u3400-\u4dbfA-Za-zÀ-ÿ0-9]/;

// 中文纯语气填充词：
// - 独立/标点界定填充词（支持连读与叠字，如「嗯」「嗯嗯」「额」「呃」「啊」「哦」「噢」「唔」「诶」「欸」「哎」「唉」「那个那个」）
// - 绝不误伤实词内部字符（如「金额」「额外」「额度」「阿姨」「好啊」「对啊」）
const ZH_DELIMITED_FILLER =
  '(?:[嗯呃额唔诶欸啊哦噢哎唉]{1,3}|那个(?:[\\s，,、…~～—-]*那个)+)';
const ZH_PUNCT_CLASS = '[\\s，,、。！？.!?；;：:…~～—-]';

const ZH_LEADING_DELIMITED_RE = new RegExp(
  `^(?:${ZH_PUNCT_CLASS}*${ZH_DELIMITED_FILLER}(?:${ZH_PUNCT_CLASS}+|$))+`,
  'u',
);
const ZH_LEADING_BARE_UNAMBIGUOUS_RE = /^(?:嗯+|呃+(?!逆))+(?=[\u4e00-\u9fff\u3400-\u4dbfA-Za-z0-9])/u;
const ZH_MID_DELIMITED_RE = new RegExp(
  `([，,、。！？.!?；;：:…—-]\\s*)${ZH_DELIMITED_FILLER}(?:\\s*[，,、；;：:…~～—-]+|(?=[。！？.!?]|$))`,
  'gu',
);
const ZH_TRAILING_DELIMITED_RE = new RegExp(
  `(?:[，,、；;：:…—-]\\s*)${ZH_DELIMITED_FILLER}${ZH_PUNCT_CLASS}*$`,
  'u',
);

// 日语口头填充词（フィラー）：
// - 「えーと」「えっと」「えーっと」「ええと」「あのー」「あのう」「あのお」「うーん」「うーんと」「そのー」「そのう」「えー」「あー」「まぁ」「まあ」
// - 裸「あの」「その」「まあ」仅在标点/停顿界定时过滤，保护「あの人」「その件」「まあまあ」等实词
const JA_STRONG_FILLER =
  '(?:えーっと|えーと|えっと|ええと|あのー+|あのう|あのお|うーんと|うーん|そのー+|そのう|えー+|あー+)';
const JA_SOFT_FILLER = '(?:あの|その|まあ|まぁ)';
const JA_DELIM = '[\\s、，,。！？.!?…・ー~～—-]';
const JA_PAUSE = '[\\s、，,。！？.!?…—-]';

const JA_LEADING_RE = new RegExp(
  `^(?:${JA_PAUSE}*(?:${JA_STRONG_FILLER}(?:${JA_PAUSE}+|$)|${JA_SOFT_FILLER}(?:${JA_PAUSE}+|$)))+`,
  'u',
);
const JA_LEADING_STRONG_BARE_RE = new RegExp(`^(?:${JA_STRONG_FILLER})+`, 'u');
const JA_MID_RE = new RegExp(
  `([、，,。！？.!?…]\\s*)(?:${JA_STRONG_FILLER}|${JA_SOFT_FILLER})(?:\\s*[、，,…]|(?=[。！？.!?]|$))`,
  'gu',
);
const JA_TRAILING_RE = new RegExp(
  `(?:[、，,…—-]\\s*)(?:${JA_STRONG_FILLER}|${JA_SOFT_FILLER})${JA_DELIM}*$`,
  'u',
);

// 意大利语纯口头填充词（按词边界匹配，避免误伤 bene / essere 等实词）
const IT_FILLER_CORE = '(?:ehm+|uhm+|mmh+|hmm+|um+|uh+|erm+|beh|mah|eh+)';
const IT_COMMA_WRAPPED_RE = new RegExp(`,\\s*\\b${IT_FILLER_CORE}\\b\\s*,\\s*`, 'gi');
const IT_STANDALONE_RE = new RegExp(
  `(^|[\\s([{"'“‘—-])\\b${IT_FILLER_CORE}\\b(?=$|[\\s,.;:!?…—\\])}"'”’])`,
  'gi',
);
const CLAUSE_OPENER_RE =
  /(?:^|[\s.!?…])(?:yes|no|yeah|well|ok|okay|sure|right|sì|si|certo|ciao|grazie|buongiorno)$/i;

function filterChineseFillers(input: string): string {
  let out = input;
  let prev = '';
  // 多轮收敛处理连续填充词（例如「嗯，额，那个，那个，好」）
  for (let i = 0; i < 4 && out !== prev; i++) {
    prev = out;
    out = out.replace(ZH_LEADING_DELIMITED_RE, '');
    out = out.replace(ZH_LEADING_BARE_UNAMBIGUOUS_RE, '');
    out = out.replace(ZH_MID_DELIMITED_RE, '$1');
    out = out.replace(ZH_TRAILING_DELIMITED_RE, '');
  }
  return out;
}

function filterJapaneseFillers(input: string): string {
  let out = input;
  let prev = '';
  for (let i = 0; i < 4 && out !== prev; i++) {
    prev = out;
    out = out.replace(JA_LEADING_RE, '');
    out = out.replace(JA_LEADING_STRONG_BARE_RE, '');
    out = out.replace(JA_MID_RE, '$1');
    out = out.replace(JA_TRAILING_RE, '');
  }
  return out;
}

function stripLatinFillerToken(
  input: string,
  tokenPattern: RegExp,
  commaWrappedPattern: RegExp,
  preserveAllCapsEr: boolean,
): string {
  let out = input;
  let prev = '';
  for (let i = 0; i < 4 && out !== prev; i++) {
    prev = out;
    out = out.replace(commaWrappedPattern, (match, offset: number, whole: string) => {
      if (preserveAllCapsEr && /\bER\b/.test(match)) return match;
      const before = whole.slice(0, offset).trimEnd();
      return CLAUSE_OPENER_RE.test(before) ? ', ' : ' ';
    });
    out = out.replace(tokenPattern, (match, prefix: string) => {
      const token = match.slice(prefix.length);
      if (preserveAllCapsEr && /^ER+$/.test(token)) return match;
      return prefix;
    });
  }
  return out;
}

function filterEnglishFillers(input: string): string {
  // JS RegExp 不支持内联 (?-i:...)，通过回调函数精准放行全大写 ER
  const commaRe = /,\s*\b(?:uh-?huh|mm-?hmm|uhm+|um+|uh+|erm+|er+|hmm+|hm+|mhm+|mm+|ah+)\b\s*,\s*/gi;
  const standaloneRe =
    /(^|[\s([{"'“‘—-])(?:uh-?huh|mm-?hmm|uhm+|um+|uh+|erm+|hmm+|hm+|mhm+|mm+|ah+|er+(?=[,.;:!?…—-]|\s|$))(?=$|[\s,.;:!?…—\])}"'”’])/gi;
  return stripLatinFillerToken(input, standaloneRe, commaRe, true);
}

function filterItalianFillers(input: string): string {
  return stripLatinFillerToken(input, IT_STANDALONE_RE, IT_COMMA_WRAPPED_RE, false);
}

function cleanupPunctuationAndSpacing(raw: string, originalStartedUpper: boolean): string {
  let out = raw.trim();
  if (!out) return '';

  // 清除句首残留的孤立标点与空白
  out = out.replace(/^[\s,，、;；:：.。…—~～-]+/u, '');
  // 合并因移除填充词产生的重复标点（例如「，，」「、，」「,,」）及句末标点前的残留顿挫符号（例如「，。」「,.」）
  out = out.replace(/([，,、])\s*[，,、]+/gu, '$1');
  out = out.replace(/[，,、；;：:]+\s*([。！？.!?])/gu, '$1');
  out = out.replace(/([。！？.!?])\s*[，,、]+/gu, '$1');
  // 去掉拉丁标点前的多余空格，并合并连续空白
  out = out.replace(/\s+([,.;:!?])/g, '$1');
  out = out.replace(/\s+([，。！？、；：])/gu, '$1');
  out = out.replace(/[ \t]{2,}/g, ' ').trim();

  // 句尾因删除填充词留下的孤立逗号/顿号清理（保留句号/问号/感叹号）
  out = out.replace(/[，,、；;：:\s]+$/u, '').trim();

  // 若清理后不再包含任何有效文字或数字，视为纯语气词切片直接丢弃
  if (!HAS_CONTENT_RE.test(out)) {
    return '';
  }

  // 若原句首为大写拉丁字母，移除句首填充词后自动恢复首字母大写（如 "Um, we..." -> "We..."）
  if (originalStartedUpper && /^[a-zàèéìòù]/.test(out)) {
    out = out[0].toUpperCase() + out.slice(1);
  }

  return out;
}

/**
 * 多语言 STT 语气词 / 填充词过滤器（支持中文、英语、日语、意大利语及中英混说）：
 * - 按语种与字符脚本自动匹配对应规则，不误伤实词；
 * - 整句仅为语气词时返回空字符串，供上游直接跳过入库与翻译。
 */
export function filterSttFillerWords(text: string, options?: FillerFilterOptions): string {
  const trimmed = text.trim();
  if (!trimmed) return '';

  const originalStartedUpper = /^[A-ZÀÈÉÌÒÙ]/.test(trimmed);
  const explicitLang =
    options?.detectedLanguage ??
    (options?.language && options.language !== 'auto' ? options.language : null);
  const resolvedLang = explicitLang ?? detectTextLanguage(trimmed);

  const hasHan = HAN_RE.test(trimmed);
  const hasKana = KANA_RE.test(trimmed);
  const hasLatin = LATIN_RE.test(trimmed);

  let out = trimmed;

  if (hasKana || resolvedLang === 'ja-JP') {
    out = filterJapaneseFillers(out);
  }
  if ((hasHan && !hasKana) || resolvedLang === 'zh-CN') {
    out = filterChineseFillers(out);
  }
  if (hasLatin) {
    if (resolvedLang === 'it-IT') {
      out = filterItalianFillers(out);
    } else {
      out = filterEnglishFillers(out);
    }
  }

  if (out === trimmed) {
    return trimmed;
  }

  return cleanupPunctuationAndSpacing(out, originalStartedUpper);
}
