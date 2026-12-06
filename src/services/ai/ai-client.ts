import { getAiProviderMeta, supportsNativeWebSearch } from '../../config/ai-providers';
import { getLanguageOption, getSourceLanguageLabel } from '../../config/languages';
import type {
  AiProviderConfig,
  AiProviderId,
  SourceLanguageCode,
  SummaryTemplate,
  SupportedLanguageCode,
  TranscriptSegment,
  WebSearchCitation,
  WebSearchSettings,
} from '../../types/domain';
import { uint8ArrayToBase64 } from '../audio/wav-encoder';
import { formatHttpProviderError } from '../../utils/http-error';
import { formatTimestamp } from '../../utils/time';
import type { PlatformBridge } from '../platform/platform-bridge';
import {
  appendCitationsSectionIfMissing,
  deduplicateCitations,
  executeExternalWebSearch,
  formatWebSearchContextBlock,
  isExternalSearchReady,
  testExternalSearchConnection,
} from './web-search';

export interface AiRunOptions {
  providerId: AiProviderId;
  config: AiProviderConfig;
  bridge: PlatformBridge;
}

export interface AiCompletionResult {
  text: string;
  citations: WebSearchCitation[];
  truncated?: boolean;
}

export interface AiWebSearchCompletionOptions {
  enableNativeWebSearch?: boolean;
}

function formatUpstreamError(providerName: string, status: number, bodyText: string): string {
  return formatHttpProviderError(providerName, status, bodyText);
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

function extractGeminiCitations(json: {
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

function extractClaudeTextAndCitations(json: {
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

function extractChatCitations(json: {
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
  const text = (msg?.content ?? '').trim();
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

function deriveOpenAiResponsesUrl(chatUrl: string): string {
  const clean = chatUrl.trim().replace(/\/+$/, '');
  if (/\/responses$/i.test(clean)) return clean;
  if (/\/chat\/completions$/i.test(clean)) {
    return clean.replace(/\/chat\/completions$/i, '/responses');
  }
  return /\/v\d+$/i.test(clean) ? `${clean}/responses` : `${clean}/v1/responses`;
}

export async function runAiTextCompletionRich(
  opts: AiRunOptions,
  systemPrompt: string,
  userPrompt: string,
  webOpts?: AiWebSearchCompletionOptions,
): Promise<AiCompletionResult> {
  const meta = getAiProviderMeta(opts.providerId);
  const format =
    opts.providerId === 'custom-openai' || opts.providerId === 'custom-claude'
      ? opts.config.customFormat
      : meta.format;

  if (format === 'mcp') {
    throw new Error('当前选择的是 Claude Code / MCP 联动模式，请在「Agent 联动」页中通过 MCP 会话触发总结。');
  }

  const enableNative = Boolean(webOpts?.enableNativeWebSearch);
  const model = opts.config.model.trim();
  if (!model) {
    throw new Error(
      `请先在「服务与配置 -> AI 大模型」中输入 ${meta.name} 的模型名称，或点击「拉取模型列表」从端点选择`,
    );
  }

  if (format === 'claude') {
    const url = opts.config.endpoint.trim() || meta.defaultEndpoint!;
    const body: Record<string, unknown> = {
      model,
      max_tokens: 8192,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    };
    if (enableNative && opts.providerId === 'claude') {
      body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }];
    }
    const resp = await opts.bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': opts.config.apiKey.trim(),
        'anthropic-version': '2023-06-01',
      },
      bodyText: JSON.stringify(body),
    });
    if (!resp.ok) {
      throw new Error(formatUpstreamError(meta.name, resp.status, resp.bodyText));
    }
    const json = JSON.parse(resp.bodyText) as Parameters<typeof extractClaudeTextAndCitations>[0];
    return extractClaudeTextAndCitations(json);
  }

  if (format === 'gemini') {
    const base = (opts.config.endpoint.trim() || meta.defaultEndpoint!).replace(/\/+$/, '');
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    };
    if (enableNative) {
      body.tools = [{ google_search: {} }];
    }
    const resp = await opts.bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': opts.config.apiKey.trim(),
      },
      bodyText: JSON.stringify(body),
    });
    if (!resp.ok) {
      throw new Error(formatUpstreamError('Gemini', resp.status, resp.bodyText));
    }
    const json = JSON.parse(resp.bodyText) as {
      candidates?: Array<{
        finishReason?: string;
        content?: { parts?: Array<{ text?: string }> };
        groundingMetadata?: {
          groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
        };
      }>;
    };
    const text = (json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '').trim();
    return {
      text,
      citations: extractGeminiCitations(json),
      truncated: json.candidates?.[0]?.finishReason === 'MAX_TOKENS',
    };
  }

  // OpenAI 原生联网使用 Responses API (/v1/responses + tools: [{ type: 'web_search' }])
  if (enableNative && opts.providerId === 'openai') {
    const url = deriveOpenAiResponsesUrl(opts.config.endpoint.trim() || meta.defaultEndpoint!);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.config.apiKey.trim()) {
      headers.Authorization = `Bearer ${opts.config.apiKey.trim()}`;
    }
    const resp = await opts.bridge.proxyHttp({
      url,
      method: 'POST',
      headers,
      bodyText: JSON.stringify({
        model,
        instructions: systemPrompt,
        input: userPrompt,
        tools: [{ type: 'web_search' }],
      }),
    });
    if (!resp.ok) {
      throw new Error(formatUpstreamError(meta.name, resp.status, resp.bodyText));
    }
    return parseOpenAiResponsesOutput(resp.bodyText);
  }

  // OpenAI Compatible (DeepSeek, Groq, xAI, Qwen-Omni, Mistral, Ollama, Custom OpenAI)
  const url = opts.config.endpoint.trim() || meta.defaultEndpoint!;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (opts.config.apiKey.trim()) {
    headers.Authorization = `Bearer ${opts.config.apiKey.trim()}`;
  }
  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.3,
  };

  if (enableNative) {
    if (opts.providerId === 'deepseek') {
      body.tools = [{ type: 'deepseek_web_search' }];
    } else if (opts.providerId === 'qwen-omni') {
      body.enable_search = true;
    } else if (opts.providerId === 'xai') {
      body.search_parameters = { mode: 'auto', return_citations: true };
    } else if (opts.providerId === 'groq' && /gpt-oss/i.test(model)) {
      body.tools = [{ type: 'browser_search' }];
    }
  }

  const resp = await opts.bridge.proxyHttp({
    url,
    method: 'POST',
    headers,
    bodyText: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(formatUpstreamError(meta.name, resp.status, resp.bodyText));
  }
  const json = JSON.parse(resp.bodyText) as Parameters<typeof extractChatCitations>[0];
  return extractChatCitations(json);
}

export async function runAiTextCompletion(
  opts: AiRunOptions,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  const res = await runAiTextCompletionRich(opts, systemPrompt, userPrompt);
  return res.text;
}

/**
 * 原生语音多模态直传：将 WAV 音频字节流直接发给支持音频多模态的 AI 模型（支持 Gemini / Qwen-Omni 原生联网）。
 */
export async function runAiAudioCompletionRich(
  opts: AiRunOptions,
  systemPrompt: string,
  userPrompt: string,
  wavBytes: Uint8Array,
  webOpts?: AiWebSearchCompletionOptions,
): Promise<AiCompletionResult> {
  const meta = getAiProviderMeta(opts.providerId);
  const format =
    opts.providerId === 'custom-openai' || opts.providerId === 'custom-claude'
      ? opts.config.customFormat
      : meta.format;
  if (format === 'claude' || format === 'mcp') {
    throw new Error(`${meta.name}（Claude Messages / MCP 格式）暂不支持直接接收音频多模态载荷，请取消勾选音频直传并先转写后总结。`);
  }
  const audioBase64 = uint8ArrayToBase64(wavBytes);
  const enableNative = Boolean(webOpts?.enableNativeWebSearch);

  if (format === 'gemini') {
    const base = (opts.config.endpoint.trim() || meta.defaultEndpoint!).replace(/\/+$/, '');
    const model = opts.config.model.trim();
    if (!model) {
      throw new Error(
        `请先在「服务与配置 -> AI 大模型」中输入 ${meta.name} 的模型名称，或点击「拉取模型列表」从端点选择`,
      );
    }
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'audio/wav', data: audioBase64 } },
            { text: userPrompt },
          ],
        },
      ],
    };
    if (enableNative) {
      body.tools = [{ google_search: {} }];
    }
    const resp = await opts.bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': opts.config.apiKey.trim(),
      },
      bodyText: JSON.stringify(body),
    });
    if (!resp.ok) {
      throw new Error(`Gemini 音频多模态请求失败 (${resp.status}): ${resp.bodyText.slice(0, 220)}`);
    }
    const json = JSON.parse(resp.bodyText) as {
      candidates?: Array<{
        finishReason?: string;
        content?: { parts?: Array<{ text?: string }> };
        groundingMetadata?: {
          groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
        };
      }>;
    };
    const text = (json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '').trim();
    return {
      text,
      citations: extractGeminiCitations(json),
      truncated: json.candidates?.[0]?.finishReason === 'MAX_TOKENS',
    };
  }

  // OpenAI / Qwen-Omni / Mistral Voxtral / Custom OpenAI 兼容 input_audio
  const url = opts.config.endpoint.trim() || meta.defaultEndpoint!;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.config.apiKey.trim()) {
    headers.Authorization = `Bearer ${opts.config.apiKey.trim()}`;
  }

  const isQwenOmni = opts.providerId === 'qwen-omni';
  const audioPart = isQwenOmni
    ? { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${audioBase64}`, format: 'wav' } }
    : { type: 'input_audio', input_audio: { data: audioBase64, format: 'wav' } };

  const openaiCompatModel = opts.config.model.trim();
  if (!openaiCompatModel) {
    throw new Error(
      `请先在「服务与配置 -> AI 大模型」中输入 ${meta.name} 的模型名称，或点击「拉取模型列表」从端点选择`,
    );
  }

  const body: Record<string, unknown> = {
    model: openaiCompatModel,
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [audioPart, { type: 'text', text: userPrompt }],
      },
    ],
  };

  if (opts.providerId === 'openai' || isQwenOmni) {
    body.modalities = ['text'];
  }
  if (isQwenOmni) {
    body.stream = true;
    if (enableNative) {
      body.enable_search = true;
    }
  }

  const resp = await opts.bridge.proxyHttp({
    url,
    method: 'POST',
    headers,
    bodyText: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`${meta.name} 音频多模态请求失败 (${resp.status}): ${resp.bodyText.slice(0, 220)}`);
  }
  return { text: parseSseChatContent(resp.bodyText), citations: [] };
}

export async function runAiAudioCompletion(
  opts: AiRunOptions,
  systemPrompt: string,
  userPrompt: string,
  wavBytes: Uint8Array,
): Promise<string> {
  const res = await runAiAudioCompletionRich(opts, systemPrompt, userPrompt, wavBytes);
  return res.text;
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

export async function translateTextWithAi(
  opts: AiRunOptions,
  text: string,
  sourceLang: SourceLanguageCode,
  targetLang: SupportedLanguageCode,
  recentContext?: Array<{ text: string; translation?: string }>,
): Promise<string> {
  const srcDesc =
    sourceLang === 'auto'
      ? '自动识别的源语言（可能包含中/英/意/日多语混说）'
      : getLanguageOption(sourceLang).name;
  const tgt = getLanguageOption(targetLang).name;
  const ctxLines =
    recentContext && recentContext.length > 0
      ? `最近上下文（仅作术语与指代参考，请勿重复输出上下文）：\n${recentContext
          .slice(-4)
          .map((c) => `- ${c.text}${c.translation ? ` => ${c.translation}` : ''}`)
          .join('\n')}\n\n`
      : '';
  return await runAiTextCompletion(
    opts,
    '你是实时同声传译译员。仅输出当前句自然流畅的目标语言译文，不要解释、不加引号、不重复上下文；若原文已完全属于目标语言，请原样返回。',
    `${ctxLines}请将以下${srcDesc}语音内容精准翻译成${tgt}：\n${text}`,
  );
}

export async function translateAudioDirectWithAi(
  opts: AiRunOptions,
  wav16kMono: Uint8Array,
  sourceLang: SourceLanguageCode,
  targetLang: SupportedLanguageCode,
): Promise<{ originalText: string; translation: string }> {
  const srcDesc =
    sourceLang === 'auto' ? '自动识别（可能是中/英/意/日或多语混说）' : getLanguageOption(sourceLang).name;
  const tgt = getLanguageOption(targetLang).name;
  const raw = await runAiAudioCompletion(
    opts,
    '你是实时语音多模态翻译引擎。听取音频后以 JSON 返回：{"original":"听写原文","translation":"目标语言译文"}。若原文已属于目标语言，translation 留空字符串。仅返回 JSON。',
    `音频源语言可能是${srcDesc}，请听写并翻译成${tgt}。`,
    wav16kMono,
  );
  try {
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(cleaned) as { original?: string; translation?: string };
    return {
      originalText: (parsed.original ?? '').trim(),
      translation: (parsed.translation ?? '').trim(),
    };
  } catch {
    return { originalText: '', translation: raw };
  }
}

const MAX_INLINE_AUDIO_BYTES = 18 * 1024 * 1024; // ~9.5 min 16kHz mono WAV，保留 base64 膨胀余量
const NATIVE_SEARCH_UNSUPPORTED_ERR_RE =
  /(deepseek_web_search|web_search|google_search|browser_search|search_parameters|enable_search|unknown tool|unsupported tool|tool.*not supported|not support.*tool|not support.*search)/i;
const WEB_SEARCH_SYSTEM_GROUNDING =
  '\n\n【联网核查要求】若开启了联网搜索，请利用网络资料核对并纠正语音识别中可能误听的专有名词、技术产品名、服务型号与报错代码；若提供文档依据或链接，请仅引用真实检索到的页面，不要编造 URL。';

function appendTruncationNoticeIfNeeded(markdown: string, truncated?: boolean): string {
  if (!truncated) return markdown;
  return `${markdown.trimEnd()}\n\n> ⚠️ **提示**：本次 AI 总结已触及模型单次输出长度上限，结尾可能被截断；建议更换输出上限更高的模型或精简模板。`;
}

export async function extractSearchQueriesFromText(
  opts: AiRunOptions,
  transcriptText: string,
): Promise<string[]> {
  const excerpt = transcriptText.trim().slice(0, 6000);
  if (!excerpt) return [];
  const raw = await runAiTextCompletion(
    opts,
    '你是技术信息检索助手。从语音记录中提取 1 到 3 个最值得联网核查的关键词短语（如易听错的技术产品名、API 路径、报错码或官方文档问题）。仅返回 JSON 字符串数组，例如 ["Azure Speech REST API","Tauri v2 capability"]。',
    excerpt,
  );
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .map((q) => String(q).trim())
        .filter(Boolean)
        .slice(0, 3);
    }
  } catch {
    // 回退按行拆解
  }
  return cleaned
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*\d.)\s]+/, '').replace(/^["']|["']$/g, '').trim())
    .filter(Boolean)
    .slice(0, 3);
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

export async function summarizeSessionWithAi(params: {
  opts: AiRunOptions;
  template: SummaryTemplate;
  sourceLang: SourceLanguageCode;
  targetLang: SupportedLanguageCode;
  segments: TranscriptSegment[];
  wavBytes?: Uint8Array;
  preferMultimodalAudio: boolean;
  webSearch?: {
    enabled: boolean;
    settings: WebSearchSettings;
    externalSearchReadyOverride?: boolean;
    externalSearchRunner?: (query: string) => Promise<WebSearchCitation[]>;
  };
}): Promise<{
  markdown: string;
  title?: string;
  mode: 'audio-multimodal' | 'transcript-text';
  webSearchUsed?: 'native' | 'external';
  citations?: WebSearchCitation[];
}> {
  const src = getSourceLanguageLabel(params.sourceLang);
  const tgt = getLanguageOption(params.targetLang).name;

  const transcriptText = params.segments
    .filter((s) => s.speakerId !== 'system')
    .map(
      (s) =>
        `[${formatTimestamp(s.startMs)}] ${s.speakerLabel}: ${s.text}${s.translation ? ` (译: ${s.translation})` : ''}`,
    )
    .join('\n');

  const canUseInlineAudio = Boolean(
    params.preferMultimodalAudio &&
      params.wavBytes &&
      params.wavBytes.byteLength > 44 &&
      params.wavBytes.byteLength <= MAX_INLINE_AUDIO_BYTES,
  );

  if (
    params.preferMultimodalAudio &&
    params.wavBytes &&
    params.wavBytes.byteLength > MAX_INLINE_AUDIO_BYTES &&
    !transcriptText.trim()
  ) {
    throw new Error(
      `当前录音 16kHz 音频体积约 ${(params.wavBytes.byteLength / (1024 * 1024)).toFixed(1)}MB（超过 18MB 内联多模态上限），请先在「录音室」或「历史记录」点击「重新转写」生成逐字稿后再总结。`,
    );
  }

  if (!canUseInlineAudio && !transcriptText.trim()) {
    throw new Error('没有可用的转写文本，且当前模型未启用原始音频多模态直传。');
  }

  const webSearchEnabled = Boolean(params.webSearch?.enabled);
  const webSettings = params.webSearch?.settings;

  const renderPrompt = (contentBody: string) => {
    const replaced = params.template.userPromptTemplate
      .replaceAll('{{sourceLanguage}}', src)
      .replaceAll('{{targetLanguage}}', tgt);
    if (replaced.includes('{{content}}')) {
      return replaced.replaceAll('{{content}}', contentBody);
    }
    // 兜底：若用户编辑模板时误删 {{content}}，自动把录音正文附于末尾，避免 AI 凭空编造总结
    return `${replaced.trimEnd()}\n\n---\n录音内容：\n${contentBody}`;
  };

  const runCore = async (options: {
    useAudio: boolean;
    enableNativeWebSearch: boolean;
    externalContextBlock?: string;
  }): Promise<{
    result: AiCompletionResult;
    title?: string;
    mode: 'audio-multimodal' | 'transcript-text';
  }> => {
    const titleInstruction = `\n\n【标题输出约定】请在回复的最第一行先单独输出一行 [[TITLE: 简短录音标题]]（使用${tgt}，中文建议 6~18 个字，英文等 3~8 个词，不要加引号、书名号、日期或句末标点），空一行后再严格按模板要求输出完整总结正文。`;
    const baseSysPrompt = webSearchEnabled
      ? `${params.template.systemPrompt}${WEB_SEARCH_SYSTEM_GROUNDING}`
      : params.template.systemPrompt;
    const sysPrompt = `${baseSysPrompt}${titleInstruction}`;

    const baseContent = options.useAudio
      ? transcriptText
        ? `（请结合原始双轨录音音频与以下辅助转写稿进行总结）\n${transcriptText}`
        : '（请直接根据随附原始录音音频生成完整总结，并尽可能区分说话人）'
      : transcriptText;

    const finalContent = options.externalContextBlock
      ? `${options.externalContextBlock}\n\n${baseContent}`
      : baseContent;

    const prompt = renderPrompt(finalContent);

    if (options.useAudio && params.wavBytes) {
      const res = await runAiAudioCompletionRich(
        params.opts,
        sysPrompt,
        prompt,
        params.wavBytes,
        { enableNativeWebSearch: options.enableNativeWebSearch },
      );
      const parsed = parseSummaryTitleTag(res.text);
      return {
        result: { ...res, text: parsed.body },
        title: parsed.title,
        mode: 'audio-multimodal',
      };
    }

    const res = await runAiTextCompletionRich(
      params.opts,
      sysPrompt,
      prompt,
      { enableNativeWebSearch: options.enableNativeWebSearch },
    );
    const parsed = parseSummaryTitleTag(res.text);
    return {
      result: { ...res, text: parsed.body },
      title: parsed.title,
      mode: 'transcript-text',
    };
  };

  if (!webSearchEnabled || !webSettings) {
    const { result, title, mode } = await runCore({
      useAudio: canUseInlineAudio,
      enableNativeWebSearch: false,
    });
    return {
      markdown: appendTruncationNoticeIfNeeded(result.text, result.truncated),
      title,
      mode,
    };
  }

  const externalReady =
    params.webSearch?.externalSearchReadyOverride ?? isExternalSearchReady(webSettings);
  const nativeCap = supportsNativeWebSearch(params.opts.providerId, params.opts.config.model);

  const runExternalPath = async (): Promise<{
    markdown: string;
    title?: string;
    mode: 'audio-multimodal' | 'transcript-text';
    webSearchUsed: 'external';
    citations: WebSearchCitation[];
  }> => {
    if (!externalReady) {
      throw new Error('未配置可用的外置搜索引擎，请在「服务与配置 -> 联网搜索」配置 Tavily / 博查 / Brave / SearXNG。');
    }

    let queries: string[] = [];
    if (transcriptText.trim()) {
      queries = await extractSearchQueriesFromText(params.opts, transcriptText);
    } else if (canUseInlineAudio && params.wavBytes) {
      const rawTopic = await runAiAudioCompletion(
        params.opts,
        '从录音中提取 1 到 3 个最核心的技术主题或专有名词检索词。仅返回 JSON 字符串数组。',
        '提取需要联网核查的关键词数组。',
        params.wavBytes,
      );
      const cleaned = rawTopic.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      try {
        const arr = JSON.parse(cleaned) as unknown;
        if (Array.isArray(arr)) {
          queries = arr.map((q) => String(q).trim()).filter(Boolean).slice(0, 3);
        }
      } catch {
        queries = cleaned ? [cleaned.slice(0, 80)] : [];
      }
    }

    let citations: WebSearchCitation[] = [];
    if (queries.length > 0) {
      const searchRunner =
        params.webSearch?.externalSearchRunner ??
        ((q: string) => executeExternalWebSearch(q, webSettings, params.opts.bridge));
      const batches = await Promise.all(
        queries.map((q) => searchRunner(q).catch(() => [])),
      );
      citations = deduplicateCitations(batches.flat(), Math.max(5, webSettings.maxResults * 2));
    }

    const contextBlock = formatWebSearchContextBlock(citations);
    const { result, title, mode } = await runCore({
      useAudio: canUseInlineAudio,
      enableNativeWebSearch: false,
      externalContextBlock: contextBlock,
    });
    const finalMd = appendTruncationNoticeIfNeeded(
      appendCitationsSectionIfMissing(result.text, citations),
      result.truncated,
    );
    return {
      markdown: finalMd,
      title,
      mode,
      webSearchUsed: 'external',
      citations,
    };
  };

  if (webSettings.mode === 'external-only') {
    return await runExternalPath();
  }

  // OpenAI 原生联网走 /v1/responses，不直接接受 chat input_audio；在 auto 模式下若外置可用优先外置，否则若有转写稿切文本走 Responses API
  const isOpenAiAudioConflict =
    params.opts.providerId === 'openai' && canUseInlineAudio;

  if (isOpenAiAudioConflict) {
    if (webSettings.mode === 'auto' && externalReady) {
      return await runExternalPath();
    }
    if (!transcriptText.trim()) {
      throw new Error(
        'OpenAI 原生联网仅支持 Responses 文本接口，当前录音尚无转写文本。请先转写，或开启外置搜索引擎（Tavily / 博查 / Brave / SearXNG）。',
      );
    }
  }

  const useNative =
    nativeCap.supported &&
    (webSettings.mode === 'native-only' || webSettings.mode === 'auto');

  if (!useNative) {
    if (webSettings.mode === 'native-only') {
      throw new Error(`${nativeCap.label}；请改为「智能双模式」或配置外置搜索引擎。`);
    }
    if (!externalReady) {
      throw new Error(
        `${nativeCap.label}，且当前尚未配置外置搜索引擎 API Key。请在「服务与配置 -> AI 大模型与翻译」配置 Tavily / 博查 / Brave / SearXNG，或切换支持原生联网的模型（如 Gemini / Claude / DeepSeek / 通义 / xAI / OpenAI）。`,
      );
    }
    return await runExternalPath();
  }

  try {
    const { result, title, mode } = await runCore({
      useAudio: canUseInlineAudio && !isOpenAiAudioConflict,
      enableNativeWebSearch: true,
    });
    const finalMd = appendTruncationNoticeIfNeeded(
      appendCitationsSectionIfMissing(result.text, result.citations),
      result.truncated,
    );
    return {
      markdown: finalMd,
      title,
      mode,
      webSearchUsed: 'native',
      citations: result.citations,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      webSettings.mode === 'auto' &&
      externalReady &&
      NATIVE_SEARCH_UNSUPPORTED_ERR_RE.test(msg)
    ) {
      return await runExternalPath();
    }
    throw err;
  }
}

/**
 * 根据「联网调度策略」自动测试当前大模型原生联网、外置搜索引擎或双通道连通性。
 */
export async function testWebSearchConnection(params: {
  webSearch: WebSearchSettings;
  aiProviderId: AiProviderId;
  aiConfig: AiProviderConfig;
  bridge: PlatformBridge;
}): Promise<{ ok: boolean; text: string }> {
  const { webSearch, aiProviderId, aiConfig, bridge } = params;
  const aiMeta = getAiProviderMeta(aiProviderId);
  const nativeCap = supportsNativeWebSearch(aiProviderId, aiConfig.model);
  const externalReady = isExternalSearchReady(webSearch);

  const testNative = async (): Promise<{ ok: boolean; text: string }> => {
    if (!nativeCap.supported) {
      return { ok: false, text: `大模型原生搜索：${nativeCap.label}` };
    }
    const model = aiConfig.model.trim();
    if (!model) {
      return {
        ok: false,
        text: `大模型原生搜索：请先在上方填写或拉取 ${aiMeta.name} 的模型名称`,
      };
    }
    if (aiMeta.requiresKey && !aiConfig.apiKey.trim()) {
      return { ok: false, text: `大模型原生搜索：请先填写 ${aiMeta.name} 的 API Key` };
    }
    try {
      const res = await runAiTextCompletionRich(
        { providerId: aiProviderId, config: aiConfig, bridge },
        '你是一个联网搜索连通性测试助手。必须触发实时网络检索来回答。',
        '请联网查询 Tauri 框架当前最新稳定主版本号，只用一句话简短回复。',
        { enableNativeWebSearch: true },
      );
      const citeCount = res.citations?.length ?? 0;
      const preview = res.text.replace(/\s+/g, ' ').slice(0, 60);
      return {
        ok: true,
        text: `大模型原生搜索（${aiMeta.name} / ${model}）通过${citeCount > 0 ? `（引用 ${citeCount} 条）` : ''}：${preview}`,
      };
    } catch (err) {
      return {
        ok: false,
        text: `大模型原生搜索失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  const testExternal = async (): Promise<{ ok: boolean; text: string }> => {
    try {
      const msg = await testExternalSearchConnection(webSearch, bridge);
      return { ok: true, text: `外置搜索（${msg}）` };
    } catch (err) {
      return {
        ok: false,
        text: `外置搜索失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  if (webSearch.mode === 'native-only') {
    return await testNative();
  }
  if (webSearch.mode === 'external-only') {
    return await testExternal();
  }

  // auto：若双方都就绪则同时测试两者，否则测试可用的那一条通道
  if (nativeCap.supported && externalReady) {
    const [nativeRes, externalRes] = await Promise.all([testNative(), testExternal()]);
    return {
      ok: nativeRes.ok && externalRes.ok,
      text: [
        `① ${nativeRes.ok ? '✓' : '✗'} ${nativeRes.text}`,
        `② ${externalRes.ok ? '✓' : '✗'} ${externalRes.text}`,
      ].join('\n'),
    };
  }
  if (nativeCap.supported) {
    const nativeRes = await testNative();
    return {
      ok: nativeRes.ok,
      text: `${nativeRes.text}\n（外置搜索未配置，已跳过降级通道测试）`,
    };
  }
  if (externalReady) {
    const externalRes = await testExternal();
    return {
      ok: externalRes.ok,
      text: `${externalRes.text}\n（当前 AI ${aiMeta.name} 无原生联网参数，已测试外置搜索通道）`,
    };
  }
  return {
    ok: false,
    text: `当前 AI (${aiMeta.name}) 不支持原生联网，且尚未配置外置搜索引擎。请填写外置搜索 Key/端点，或切换支持原生联网的大模型（如 Gemini / Claude / DeepSeek / 通义 / xAI / OpenAI）。`,
  };
}
