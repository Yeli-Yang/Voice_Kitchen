use crate::logger;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

static SHARED_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
const MAX_REQUEST_BYTES: usize = 25 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 20 * 1024 * 1024;
const MIN_REQUEST_TIMEOUT_MS: u64 = 1_000;
const MAX_REQUEST_TIMEOUT_MS: u64 = 180_000;

fn resolve_request_timeout(timeout_ms: Option<u64>) -> Option<Duration> {
    timeout_ms.map(|ms| Duration::from_millis(ms.clamp(MIN_REQUEST_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS)))
}

/// 建链期单次 DNS 校验解析器：消除 lookup_host 与 reqwest 二次解析之间的 DNS Rebinding TOCTOU 窗口。
struct SafeDnsResolver;

impl Resolve for SafeDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| {
                    logger::warn(
                        "proxy_http",
                        "http.dns_failed",
                        "DNS lookup failed",
                        Some(serde_json::json!({ "host": host, "error": e.to_string() })),
                    );
                    Box::new(e) as Box<dyn std::error::Error + Send + Sync>
                })?
                .collect();

            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    format!("无法解析目标域名 {host}"),
                )) as Box<dyn std::error::Error + Send + Sync>);
            }

            for addr in &addrs {
                if is_blocked_ip(addr.ip()) {
                    logger::warn(
                        "proxy_http",
                        "http.ip_blocked",
                        "Blocked resolved link-local or cloud metadata IP",
                        Some(serde_json::json!({ "host": host, "ip": addr.ip().to_string() })),
                    );
                    return Err(Box::new(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "安全策略已拦截云元数据或链路本地地址请求",
                    )) as Box<dyn std::error::Error + Send + Sync>);
                }
            }

            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

fn get_shared_client() -> &'static reqwest::Client {
    SHARED_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(concat!("VoiceKitchen/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(SafeDnsResolver))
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

fn is_blocked_v4(v4: Ipv4Addr) -> bool {
    // 放行局域网私网（10/8、172.16/12、192.168/16）与 Tailscale/CGNAT（100.64/10），
    // 严格拦截云元数据端点（AWS/GCP/Azure 169.254.0.0/16、阿里云 100.100.100.200、Azure WireServer 168.63.129.16）及不可路由地址
    v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4 == Ipv4Addr::new(100, 100, 100, 200)
        || v4 == Ipv4Addr::new(168, 63, 129, 16)
}

fn extract_nat64_embedded_v4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    let segs = v6.segments();
    // Well-Known NAT64 prefix 64:ff9b::/96 (RFC 6052) 或 Local-Use NAT64 64:ff9b:1::/48 (RFC 8215)
    let is_wk_nat64 = segs[0] == 0x0064
        && segs[1] == 0xff9b
        && segs[2] == 0
        && segs[3] == 0
        && segs[4] == 0
        && segs[5] == 0;
    let is_local_nat64 = segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001;
    if is_wk_nat64 || is_local_nat64 {
        return Some(Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        ));
    }
    None
}

pub(crate) fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_v4(mapped);
            }
            if !v6.is_unspecified() && !v6.is_loopback() {
                if let Some(compat) = v6.to_ipv4() {
                    if is_blocked_v4(compat) {
                        return true;
                    }
                }
            }
            if let Some(nat64_v4) = extract_nat64_embedded_v4(v6) {
                if is_blocked_v4(nat64_v4) {
                    return true;
                }
            }
            // AWS IMDSv2 IPv6 metadata endpoint: fd00:ec2::254
            if v6 == Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254) {
                return true;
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
        || bare == "100.100.100.200"
        || bare == "168.63.129.16"
        || bare == "fd00:ec2::254"
        || bare == "metadata.google.internal"
        || bare == "metadata.goog"
        || bare == "metadata"
        || bare == "instance-data"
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
    pub timeout_ms: Option<u64>,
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
    let client = get_shared_client();
    let method = request
        .method
        .parse::<reqwest::Method>()
        .map_err(|e| format!("无效 HTTP 方法: {e}"))?;

    let request_timeout = resolve_request_timeout(request.timeout_ms);
    let mut builder = client.request(method, parsed_url);
    if let Some(timeout) = request_timeout {
        builder = builder.timeout(timeout);
    }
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
                "timeoutMs": request_timeout.map(|d| d.as_millis() as u64),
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
        // Alibaba Cloud metadata, Azure WireServer, AWS IMDSv2 IPv6, NAT64 embedded metadata
        assert!(is_blocked_ip("100.100.100.200".parse().unwrap()));
        assert!(is_blocked_ip("168.63.129.16".parse().unwrap()));
        assert!(is_blocked_ip("fd00:ec2::254".parse().unwrap()));
        assert!(is_blocked_ip("64:ff9b::169.254.169.254".parse().unwrap()));
        assert!(is_blocked_ip("64:ff9b::100.100.100.200".parse().unwrap()));
        assert!(is_blocked_ip("64:ff9b::168.63.129.16".parse().unwrap()));
        assert!(is_blocked_ip("::ffff:100.100.100.200".parse().unwrap()));
        assert!(!is_blocked_ip("64:ff9b::8.8.8.8".parse().unwrap()));
        assert!(validate_upstream_url("http://100.100.100.200/latest/meta-data").is_err());
        assert!(validate_upstream_url("http://168.63.129.16/machine").is_err());
        assert!(validate_upstream_url("http://[fd00:ec2::254]/latest/api/token").is_err());
        assert!(validate_upstream_url("http://[64:ff9b::a9fe:a9fe]/latest/meta-data").is_err());
    }

    #[test]
    fn clamps_optional_request_timeout() {
        assert_eq!(resolve_request_timeout(None), None);
        assert_eq!(resolve_request_timeout(Some(0)), Some(Duration::from_millis(1_000)));
        assert_eq!(resolve_request_timeout(Some(500)), Some(Duration::from_millis(1_000)));
        assert_eq!(resolve_request_timeout(Some(15_000)), Some(Duration::from_millis(15_000)));
        assert_eq!(resolve_request_timeout(Some(999_999)), Some(Duration::from_millis(180_000)));
    }
}
