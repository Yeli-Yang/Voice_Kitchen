import createDOMPurify from 'dompurify';
import { marked } from 'marked';

type PurifyLike = {
  sanitize: (dirty: string, cfg?: Record<string, unknown>) => string;
  addHook?: (hookName: string, cb: (node: Element) => void) => void;
};

let cachedPurifier: PurifyLike | null = null;
let hooksRegistered = false;

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,[a-z0-9+/=\s]+$/i;
const ALLOWED_SAFE_URI_RE =
  /^(?:https?:|mailto:|#|data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,)/i;

function getPurifier(): PurifyLike | null {
  if (cachedPurifier) return cachedPurifier;
  const raw = createDOMPurify as unknown as PurifyLike & ((win: Window) => PurifyLike);
  if (typeof raw?.sanitize === 'function') {
    cachedPurifier = raw;
  } else if (typeof raw === 'function' && typeof window !== 'undefined') {
    const instance = raw(window);
    if (typeof instance?.sanitize === 'function') {
      cachedPurifier = instance;
    }
  }
  if (cachedPurifier && !hooksRegistered && typeof cachedPurifier.addHook === 'function') {
    hooksRegistered = true;
    cachedPurifier.addHook('afterSanitizeAttributes', (node) => {
      if (node.tagName === 'IMG') {
        const src = (node.getAttribute('src') || '').trim();
        if (!SAFE_DATA_IMAGE_RE.test(src)) {
          node.removeAttribute('src');
          node.setAttribute('alt', '[已拦截外部图片以防数据外泄]');
        }
      } else if (node.tagName === 'A') {
        const href = (node.getAttribute('href') || '').trim();
        if (/^(?:https?:\/\/|mailto:|#)/i.test(href)) {
          node.setAttribute('href', href);
          node.setAttribute('target', '_blank');
          node.setAttribute('rel', 'noopener noreferrer');
        } else {
          node.removeAttribute('href');
        }
      }
    });
  }
  return cachedPurifier;
}

function escapeHtmlFallback(html: string): string {
  return html
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 将 Markdown 渲染为严格净化后的安全 HTML，防止 XSS 与桌面端潜在危险标签注入。
 */
export function renderSafeMarkdown(markdown: string): string {
  const rawHtml = marked.parse(markdown || '', { async: false }) as string;
  const purifier = getPurifier();
  if (!purifier) {
    return escapeHtmlFallback(rawHtml);
  }
  return purifier.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    ALLOWED_URI_REGEXP: ALLOWED_SAFE_URI_RE,
    FORBID_TAGS: [
      'script',
      'style',
      'iframe',
      'object',
      'embed',
      'form',
      'input',
      'button',
      'textarea',
      'select',
      'meta',
      'link',
      'base',
      'video',
      'audio',
      'source',
      'track',
      'svg',
      'math',
    ],
    FORBID_ATTR: [
      'style',
      'srcset',
      'action',
      'xlink:href',
      'onerror',
      'onload',
      'onclick',
      'onmouseover',
      'onfocus',
      'onblur',
      'formaction',
      'srcdoc',
    ],
  });
}

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{3,64}$/;

/**
 * 校验 sessionId 格式，阻断路径穿越与非法文件名字符。
 */
export function isValidSessionId(sessionId: string): boolean {
  return typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId);
}
