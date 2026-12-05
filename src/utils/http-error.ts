/**
 * 统一格式化 AI 与 STT 上游服务商的 HTTP 错误响应，避免重复编写 401/403/429 分支。
 */
export function formatHttpProviderError(
  providerName: string,
  status: number,
  bodyText: string,
): string {
  const snippet = bodyText.slice(0, 220);
  if (status === 401 || status === 403) {
    return `${providerName} 鉴权失败 (${status})：API Key 无效、已过期或权限不足。${snippet}`;
  }
  if (status === 429) {
    return `${providerName} 请求受限 (${status})：已触发速率限制或额度耗尽，请稍后重试。${snippet}`;
  }
  return `${providerName} 请求失败 (${status}): ${snippet}`;
}

/**
 * 复用端点末尾路径替换规则，从推理/转写端点安全推导出同源的 `/models` 列表地址。
 */
export function deriveTailReplacedUrl(
  rawUrl: string,
  fromPattern: RegExp,
  targetSuffix: string,
  fallbackSuffix: string,
): string {
  const clean = rawUrl.trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (fromPattern.test(clean)) {
    return clean.replace(fromPattern, targetSuffix);
  }
  if (/\/v\d+(beta\d*)?$/i.test(clean)) {
    return `${clean}${fallbackSuffix}`;
  }
  return `${clean}/v1${fallbackSuffix}`;
}
