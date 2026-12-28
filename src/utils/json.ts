/**
 * 安全解析服务商 HTTP 响应 JSON，避免网关/WAF/代理返回 200 HTML 页面时抛出难懂的 SyntaxError。
 */
export function safeParseJson<T = unknown>(providerName: string, bodyText: string): T {
  const trimmed = (bodyText ?? '').trim();
  if (!trimmed) {
    throw new Error(`${providerName} 返回了空响应，无法解析为 JSON`);
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 120);
    const isHtml = /^<!doctype\s+html|^<html\b|^<head\b|^<body\b/i.test(trimmed);
    const reason = isHtml
      ? '返回了 HTML 页面（可能是代理/网关拦截或 Endpoint 配置有误）'
      : '返回了非 JSON 内容';
    throw new Error(`${providerName} ${reason}，响应摘要：${snippet}`);
  }
}
