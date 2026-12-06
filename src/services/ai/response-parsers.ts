import type { AiProviderId, WebSearchCitation } from '../../types/domain';
import { deduplicateCitations } from './web-search';

export interface AiCompletionResult {
  text: string;
  citations: WebSearchCitation[];
  truncated?: boolean;
}

export function parseOpenAiResponsesOutput(rawText: string): AiCompletionResult {
  const json = JSON.parse(rawText) as {
    status?: string;
    output_text?: string;
    output?: Array<{
      type?: string;
      content?: Array<{
        type?: string;
        text?: string;
        annotations?: Array<{
          type?: string;
          url?: string;
          title?: string;
        }>;
      }>;
    }>;
  };

  const parts: string[] = [];
  const citations: WebSearchCitation[] = [];

  if (Array.isArray(json.output)) {
    for (const item of json.output) {
      if (item.type !== 'message' || !Array.isArray(item.content)) continue;
      for (const c of item.content) {
        if (c.type === 'output_text' && typeof c.text === 'string') {
          parts.push(c.text);
          if (Array.isArray(c.annotations)) {
            for (const ann of c.annotations) {
              if (ann.type === 'url_citation' && ann.url) {
                citations.push({
                  title: ann.title || ann.url,
                  url: ann.url,
                });
              }
            }
          }
        }
      }
    }
  }

  const text = (parts.length > 0 ? parts.join('') : (json.output_text ?? '')).trim();
  return {
    text,
    citations: deduplicateCitations(citations),
    truncated: json.status === 'incomplete',
  };
}

export function extractGeminiCitations(json: {
  candidates?: Array<{
    groundingMetadata?: {
      groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
    };
  }>;
}): WebSearchCitation[] {
  const chunks = json.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const raw: WebSearchCitation[] = [];
  for (const ch of chunks) {
    if (ch.web?.uri) {
      raw.push({
        title: ch.web.title || ch.web.uri,
        url: ch.web.uri,
      });
    }
  }
  return deduplicateCitations(raw);
}

export function extractClaudeTextAndCitations(json: {
  stop_reason?: string;
  content?: Array<{
    type?: string;
    text?: string;
    citations?: Array<{ url?: string; title?: string; cited_text?: string }>;
    content?: Array<{ type?: string; url?: string; title?: string }>;
  }>;
}): AiCompletionResult {
  const textParts: string[] = [];
  const citations: WebSearchCitation[] = [];

  for (const block of json.content ?? []) {
    if (block.type === 'text') {
      if (block.text) textParts.push(block.text);
      if (Array.isArray(block.citations)) {
        for (const c of block.citations) {
          if (c.url) {
            citations.push({
              title: c.title || c.url,
              url: c.url,
              snippet: c.cited_text,
            });
          }
        }
      }
    } else if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const r of block.content) {
        if (r.url) {
          citations.push({ title: r.title || r.url, url: r.url });
        }
      }
    }
  }

  return {
    text: textParts.join('').trim(),
    citations: deduplicateCitations(citations),
    truncated: json.stop_reason === 'max_tokens' || json.stop_reason === 'pause_turn',
  };
}

/**
 * 兜底剥离部分推理模型（如本地 Ollama / 第三方中转）可能在正文中夹带的 <think>...</think> 思考段。
 */
export function stripThinkingTags(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim();
}

/**
 * 为服务端默认开启思考模式的模型显式关闭思考（翻译与总结不需要长链推理，关闭可显著提速并省 Token）：
 * - Gemini 2.5 Flash / Flash-Lite：thinkingBudget = 0（完全关闭）
 * - Gemini 2.5 Pro：最低仅允许 128（传 0 会 400），压到最低预算
 * - Gemini 2.0 及更早版本：不传 thinkingConfig（避免未知字段报错）
 */
export function buildGeminiGenerationConfig(model: string): Record<string, unknown> | undefined {
  const m = model.trim().toLowerCase();
  if (/gemini-2\.5-flash/.test(m)) {
    return { thinkingConfig: { thinkingBudget: 0 } };
  }
  if (/gemini-2\.5-pro/.test(m)) {
    return { thinkingConfig: { thinkingBudget: 128 } };
  }
  return undefined;
}

/**
 * 为 OpenAI 兼容协议中默认会思考的厂商/模型追加关闭思考参数（仅针对确定支持的组合，避免 400）。
 */
export function applyDisableThinkingToOpenAiBody(
  providerId: AiProviderId,
  model: string,
  body: Record<string, unknown>,
): void {
  const m = model.trim().toLowerCase();
  if (providerId === 'qwen-omni') {
    body.enable_thinking = false;
  } else if (providerId === 'ollama') {
    body.think = false;
  } else if (providerId === 'groq' && /qwen3/i.test(m)) {
    body.reasoning_effort = 'none';
  }
}

export function extractChatCitations(json: {
  citations?: string[];
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string;
      annotations?: Array<{
        type?: string;
        url_citation?: { url?: string; title?: string };
        url?: string;
        title?: string;
      }>;
    };
  }>;
}): AiCompletionResult {
  const firstChoice = json.choices?.[0];
  const msg = firstChoice?.message;
  const text = stripThinkingTags(msg?.content ?? '');
  const raw: WebSearchCitation[] = [];
  if (Array.isArray(json.citations)) {
    for (const url of json.citations) {
      if (typeof url === 'string' && url) {
        raw.push({ title: url, url });
      }
    }
  }
  if (Array.isArray(msg?.annotations)) {
    for (const ann of msg.annotations) {
      const uc = ann.url_citation;
      const url = uc?.url ?? ann.url;
      const title = uc?.title ?? ann.title;
      if (url) {
        raw.push({ title: title || url, url });
      }
    }
  }
  return {
    text,
    citations: deduplicateCitations(raw),
    truncated: firstChoice?.finish_reason === 'length',
  };
}

export function deriveOpenAiResponsesUrl(chatUrl: string): string {
  const clean = chatUrl.trim().replace(/\/+$/, '');
  if (/\/responses$/i.test(clean)) return clean;
  if (/\/chat\/completions$/i.test(clean)) {
    return clean.replace(/\/chat\/completions$/i, '/responses');
  }
  return /\/v\d+$/i.test(clean) ? `${clean}/responses` : `${clean}/v1/responses`;
}

/**
 * 解析标准 JSON 或 DashScope Qwen-Omni 等 SSE 流式 Chat Completions 响应。
 */
export function parseSseChatContent(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  if (trimmed.startsWith('data:') || trimmed.includes('\ndata:')) {
    let combined = '';
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean.startsWith('data:')) continue;
      const dataStr = clean.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const chunk = JSON.parse(dataStr) as {
          choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
        };
        combined +=
          chunk.choices?.[0]?.delta?.content ??
          chunk.choices?.[0]?.message?.content ??
          '';
      } catch {
        // 忽略非 JSON 心跳行
      }
    }
    return combined.trim();
  }

  const json = JSON.parse(trimmed) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return (json.choices?.[0]?.message?.content ?? '').trim();
}

export function parseSummaryTitleTag(rawText: string): { title?: string; body: string } {
  const match = rawText.match(
    /^\s*(?:[*_`]{1,3}\s*)?\[\[\s*TITLE\s*[:：]\s*([^\r\n\]]+?)\s*\]\](?:\s*[*_`]{1,3})?(?:\r?\n)+/i,
  );
  if (!match) {
    return { body: rawText };
  }
  const title = match[1].trim() || undefined;
  const body = rawText.slice(match[0].length).replace(/^(?:\r?\n)+/, '');
  return { title, body };
}
