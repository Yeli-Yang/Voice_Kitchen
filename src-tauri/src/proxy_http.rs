use crate::logger;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::OnceLock;
use std::time::Duration;

static SHARED_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
const MAX_REQUEST_BYTES: usize = 25 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 20 * 1024 * 1024;

fn get_shared_client() -> &'static reqwest::Client {
    SHARED_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(concat!("VisionKitchen/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(180))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn format_reqwest_error(err: &reqwest::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut current = std::error::Error::source(err);
    while let Some(src) = current {
        let s = src.to_string();
        if !parts.iter().any(|p| p == &s) {
            parts.push(s);
        }
        current = src.source();
    }
    parts.join(" -> ")
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    let bare = h.trim_start_matches('[').trim_end_matches(']');
    bare == "localhost" || bare == "127.0.0.1" || bare == "::1"
}

fn is_blocked_v4(v4: Ipv4Addr) -> bool {
    // 放行局域网私网（10/8、172.16/12、192.168/16）与 Tailscale/CGNAT（100.64/10），仅拦截云元数据链路本地与不可路由地址
    v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
}

pub(crate) fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_v4(mapped);
            }
            let seg0 = v6.segments()[0];
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            v6.is_unspecified() || v6.is_multicast() || is_link_local
        }
    }
}

fn is_blocked_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "host"
            | "cookie"
            | "connection"
            | "transfer-encoding"
            | "proxy-authorization"
            | "content-length"
            | "forwarded"
            | "x-forwarded-for"
            | "x-real-ip"
    )
}

fn is_blocked_metadata_or_link_local(bare: &str) -> bool {
    if bare.starts_with("169.254.")
        || bare.starts_with("fe80:")
        || bare.starts_with("::ffff:169.254.")
        || bare == "metadata.google.internal"
        || bare == "metadata"
    {
        return true;
    }
    if let Ok(ip) = bare.parse::<IpAddr>() {
        if !ip.is_loopback() && is_blocked_ip(ip) {
            return true;
        }
    }
    false
}

fn validate_upstream_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|e| format!("无效的目标 URL: {e}"))?;
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let bare = host.trim_start_matches('[').trim_end_matches(']');

    // 仅拦截云元数据与链路本地地址（含 IPv4-mapped IPv6 十六进制写法），放行局域网私网与自建内网服务
    if is_blocked_metadata_or_link_local(bare) {
        return Err("安全策略已拦截云元数据与链路本地地址请求".into());
    }

    match url.scheme() {
        "https" | "http" => Ok(url),
        _ => Err("仅支持 HTTP/HTTPS 协议请求".into()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultipartPayload {
    pub field_name: String,
    pub filename: String,
    pub mime_type: String,
    pub file_base64: String,
    pub extra_fields: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyHttpRequest {
    pub url: String,
    pub method: String,
    pub headers: HashMap<String, String>,
    pub body_base64: Option<String>,
    pub body_text: Option<String>,
    pub multipart: Option<MultipartPayload>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyHttpResponse {
    pub ok: bool,
    pub status: u16,
    pub body_text: String,
}

#[tauri::command]
pub async fn proxy_http_request(request: ProxyHttpRequest) -> Result<ProxyHttpResponse, String> {
    let started = std::time::Instant::now();
    let safe_url = logger::sanitize_url_for_log(&request.url);
    let method_label = request.method.clone();
    let parsed_url = match validate_upstream_url(&request.url) {
        Ok(u) => u,
        Err(e) => {
            logger::warn(
                "proxy_http",
                "http.blocked",
                "Blocked or invalid upstream URL",
                Some(serde_json::json!({ "method": method_label, "url": safe_url, "error": e })),
            );
            return Err(e);
        }
    };
    let host = parsed_url.host_str().unwrap_or_default().to_ascii_lowercase();
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if !is_loopback_host(&host) {
        let port = parsed_url.port_or_known_default().unwrap_or(443);
        let addrs = tokio::net::lookup_host((bare, port))
            .await
            .map_err(|e| {
                let msg = format!("无法解析目标域名 {bare}: {e}");
                logger::warn(
                    "proxy_http",
                    "http.dns_failed",
                    "DNS lookup failed",
                    Some(serde_json::json!({ "host": bare, "port": port, "error": e.to_string() })),
                );
                msg
            })?;
        for addr in addrs {
            if is_blocked_ip(addr.ip()) {
                logger::warn(
                    "proxy_http",
                    "http.ip_blocked",
                    "Blocked resolved link-local or metadata IP",
                    Some(serde_json::json!({ "host": bare, "ip": addr.ip().to_string() })),
                );
                return Err("安全策略已拦截云元数据或链路本地地址请求".into());
            }
        }
    }

    let client = get_shared_client();
    let method = request
        .method
        .parse::<reqwest::Method>()
        .map_err(|e| format!("无效 HTTP 方法: {e}"))?;

    let mut builder = client.request(method, parsed_url);
    for (k, v) in request.headers {
        if !is_blocked_header(&k) {
            builder = builder.header(&k, &v);
        }
    }

    let max_b64_len = MAX_REQUEST_BYTES / 3 * 4 + 16;
    if let Some(mp) = request.multipart {
        if mp.file_base64.len() > max_b64_len {
            return Err("代理请求文件体积超过 25MB 安全上限".into());
        }
        let bytes = STANDARD
            .decode(mp.file_base64)
            .map_err(|e| format!("解码文件失败: {e}"))?;
        if bytes.len() > MAX_REQUEST_BYTES {
            return Err("代理请求文件体积超过 25MB 安全上限".into());
        }
        let part = Part::bytes(bytes)
            .file_name(mp.filename)
            .mime_str(&mp.mime_type)
            .map_err(|e| format!("MIME 类型无效: {e}"))?;
        let mut form = Form::new().part(mp.field_name, part);
        for (k, v) in mp.extra_fields {
            form = form.text(k, v);
        }
        builder = builder.multipart(form);
    } else if let Some(b64) = request.body_base64 {
        if b64.len() > max_b64_len {
            return Err("代理请求体超过 25MB 安全上限".into());
        }
        let bytes = STANDARD
            .decode(b64)
            .map_err(|e| format!("解码 body 失败: {e}"))?;
        if bytes.len() > MAX_REQUEST_BYTES {
            return Err("代理请求体超过 25MB 安全上限".into());
        }
        builder = builder.body(bytes);
    } else if let Some(text) = request.body_text {
        if text.len() > MAX_REQUEST_BYTES {
            return Err("代理请求体超过 25MB 安全上限".into());
        }
        builder = builder.body(text);
    }

    let mut resp = builder.send().await.map_err(|e| {
        let detail = format_reqwest_error(&e);
        let msg = format!("HTTP 请求发送失败: {detail}");
        logger::warn(
            "proxy_http",
            "http.send_failed",
            "Upstream HTTP request failed",
            Some(serde_json::json!({
                "method": method_label,
                "url": safe_url,
                "durationMs": started.elapsed().as_millis() as u64,
                "error": detail
            })),
        );
        msg
    })?;
    let status = resp.status().as_u16();
    let ok = resp.status().is_success();
    if let Some(len) = resp.content_length() {
        if len > MAX_RESPONSE_BYTES as u64 {
            return Err("上游响应体积超过 20MB 安全上限，已中止读取".into());
        }
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取 HTTP 响应体失败: {e}"))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err("上游响应体积超过 20MB 安全上限，已中止读取".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let body_text = String::from_utf8_lossy(&bytes).into_owned();
    if status >= 400 {
        let preview: String = body_text.chars().take(240).collect();
        logger::warn(
            "proxy_http",
            "http.non_2xx",
            "Upstream HTTP returned error status",
            Some(serde_json::json!({
                "method": method_label,
                "url": safe_url,
                "status": status,
                "durationMs": started.elapsed().as_millis() as u64,
                "bodyPreview": preview
            })),
        );
    }

    Ok(ProxyHttpResponse {
        ok,
        status,
        body_text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_cloud_metadata_and_allows_lan_http() {
        assert!(validate_upstream_url("https://[::ffff:a9fe:a9fe]/latest/meta-data").is_err());
        assert!(validate_upstream_url("https://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_upstream_url("http://metadata.google.internal/computeMetadata").is_err());
        assert!(validate_upstream_url("http://192.168.1.50:8000/v1/audio/transcriptions").is_ok());
        assert!(validate_upstream_url("http://10.0.0.12:8888/search").is_ok());
        assert!(validate_upstream_url("http://127.0.0.1:8888/search").is_ok());
        assert!(validate_upstream_url("https://api.openai.com/v1/models").is_ok());
        assert!(!is_blocked_ip("10.0.0.1".parse().unwrap()));
        assert!(!is_blocked_ip("100.64.0.5".parse().unwrap()));
        assert!(!is_blocked_ip("192.168.1.1".parse().unwrap()));
        assert!(!is_blocked_ip("fc00::1".parse().unwrap()));
        assert!(!is_blocked_ip("::ffff:10.0.0.1".parse().unwrap()));
        assert!(!is_blocked_ip("8.8.8.8".parse().unwrap()));
        assert!(is_blocked_ip("169.254.169.254".parse().unwrap()));
    }
}
