use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

static SHARED_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn get_shared_client() -> &'static reqwest::Client {
    SHARED_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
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
    let trimmed_url = request.url.trim();
    if !trimmed_url.starts_with("https://") && !trimmed_url.starts_with("http://") {
        return Err("仅支持 HTTP/HTTPS 协议请求".into());
    }

    let client = get_shared_client();
    let method = request
        .method
        .parse::<reqwest::Method>()
        .map_err(|e| format!("无效 HTTP 方法: {e}"))?;

    let mut builder = client.request(method, trimmed_url);
    for (k, v) in request.headers {
        builder = builder.header(&k, &v);
    }

    if let Some(mp) = request.multipart {
        let bytes = STANDARD
            .decode(mp.file_base64)
            .map_err(|e| format!("解码文件失败: {e}"))?;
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
        let bytes = STANDARD
            .decode(b64)
            .map_err(|e| format!("解码 body 失败: {e}"))?;
        builder = builder.body(bytes);
    } else if let Some(text) = request.body_text {
        builder = builder.body(text);
    }

    let resp = builder
        .send()
        .await
        .map_err(|e| format!("HTTP 请求发送失败: {e}"))?;
    let status = resp.status().as_u16();
    let ok = resp.status().is_success();
    let body_text = resp.text().await.unwrap_or_default();

    Ok(ProxyHttpResponse {
        ok,
        status,
        body_text,
    })
}
