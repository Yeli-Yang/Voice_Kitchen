use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_LOG_FILE_BYTES: u64 = 10 * 1024 * 1024; // 10 MB per active file
const MAX_ARCHIVE_FILES: usize = 30;
const MAX_ARCHIVE_AGE_SECS: u64 = 14 * 24 * 60 * 60; // 14 days
const MAX_STRING_LEN: usize = 4000;

static LOGGER_STATE: OnceLock<Mutex<LoggerInner>> = OnceLock::new();
static ROTATE_SEQ: AtomicU64 = AtomicU64::new(1);

struct LoggerInner {
    dir: PathBuf,
    run_id: String,
    version: String,
    used_fallback_dir: bool,
    log_file: Option<File>,
    log_bytes: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendLogEntry {
    pub ts: Option<String>,
    pub level: String,
    pub module: String,
    pub event: Option<String>,
    pub msg: String,
    pub session_id: Option<String>,
    pub data: Option<Value>,
}

/// Howard Hinnant's civil-from-days algorithm: zero-dependency UTC date/time conversion.
fn unix_ms_to_utc_parts(unix_ms: u128) -> (i64, u32, u32, u32, u32, u32, u32) {
    let total_secs = (unix_ms / 1000) as i64;
    let millis = (unix_ms % 1000) as u32;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400) as u32;
    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;
    let sec = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d, hour, min, sec, millis)
}

fn now_unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis()
}

fn format_iso_utc(unix_ms: u128) -> String {
    let (y, m, d, h, min, s, ms) = unix_ms_to_utc_parts(unix_ms);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}.{ms:03}Z")
}

fn format_archive_stamp(unix_ms: u128) -> String {
    let (y, m, d, h, min, s, _) = unix_ms_to_utc_parts(unix_ms);
    format!("{y:04}-{m:02}-{d:02}_{h:02}-{min:02}-{s:02}")
}

fn normalize_level(raw: &str) -> &'static str {
    match raw.trim().to_ascii_uppercase().as_str() {
        "DEBUG" | "TRACE" => "DEBUG",
        "WARN" | "WARNING" => "WARN",
        "ERROR" | "FATAL" => "ERROR",
        _ => "INFO",
    }
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("apikey")
        || lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("appkey")
        || lower.contains("app_key")
        || lower.contains("app-key")
        || lower.contains("accesskey")
        || lower.contains("access_key")
        || lower.contains("access-key")
        || lower.contains("private_key")
        || lower.contains("private-key")
        || lower.contains("privatekey")
        || lower.contains("apisecret")
        || lower.contains("api_secret")
        || lower.contains("api-secret")
        || lower.contains("secret")
        || lower.contains("token")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("authorization")
        || lower.contains("cookie")
        || lower.contains("credential")
        || lower.contains("subscription-key")
        || lower.contains("subscription_key")
        || lower == "sig"
        || lower == "signature"
        || lower.ends_with("_sig")
        || lower.ends_with("-sig")
}

fn redact_prefix_token(input: &str, prefix: &str, min_tail: usize) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let pbytes = prefix.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(pbytes) {
            let start = i + pbytes.len();
            let mut end = start;
            while end < bytes.len() {
                let c = bytes[end] as char;
                if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                    end += 1;
                } else {
                    break;
                }
            }
            if end - start >= min_tail {
                out.push_str(prefix);
                out.push_str("[REDACTED]");
                i = end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_bearer_tokens(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let lower = input.to_ascii_lowercase();
    let lbytes = lower.as_bytes();
    let mut i = 0;
    while i < input.len() {
        if lbytes[i..].starts_with(b"bearer ") {
            let prefix_end = i + 7;
            let mut end = prefix_end;
            while end < input.len() {
                let b = input.as_bytes()[end];
                if b.is_ascii_whitespace() || matches!(b, b'"' | b'\'' | b',' | b'}' | b')') {
                    break;
                }
                end += 1;
            }
            if end > prefix_end + 4 {
                out.push_str(&input[i..prefix_end]);
                out.push_str("[REDACTED]");
                i = end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_query_secrets(input: &str) -> String {
    const KEYS: &[&str] = &[
        "api_key=",
        "apikey=",
        "appkey=",
        "app_key=",
        "accesskey=",
        "access_key=",
        "subscription-key=",
        "subscription_key=",
        "key=",
        "token=",
        "access_token=",
        "secret=",
        "password=",
        "auth=",
        "authorization=",
        "signature=",
        "sig=",
    ];
    let mut out = String::with_capacity(input.len());
    let lower = input.to_ascii_lowercase();
    let lbytes = lower.as_bytes();
    let mut i = 0;
    while i < input.len() {
        let at_param_boundary =
            i == 0 || matches!(input.as_bytes()[i - 1], b'?' | b'&' | b';' | b' ');
        let mut matched_key: Option<usize> = None;
        if at_param_boundary {
            for k in KEYS {
                if lbytes[i..].starts_with(k.as_bytes()) {
                    matched_key = Some(k.len());
                    break;
                }
            }
        }
        if let Some(klen) = matched_key {
            let val_start = i + klen;
            let mut val_end = val_start;
            while val_end < input.len() {
                let b = input.as_bytes()[val_end];
                if matches!(b, b'&' | b' ' | b'"' | b'\'' | b'\r' | b'\n' | b')' | b'}') {
                    break;
                }
                val_end += 1;
            }
            out.push_str(&input[i..val_start]);
            if val_end > val_start {
                out.push_str("[REDACTED]");
            }
            i = val_end;
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn redact_str(raw: &str) -> String {
    // 防止极端超大日志造成 O(N) 正则/扫描开销：先按 64KB 软上限截断，再完整脱敏，最后按 4000 字节输出截断。
    // 严格遵守“先脱敏再截断”，杜绝跨 4000 字节边界的 Key 因尾部被截短而绕过 min_tail 泄露前缀。
    const MAX_SCAN_BYTES: usize = 64 * 1024;
    let scan_slice = if raw.len() > MAX_SCAN_BYTES {
        let mut cut = MAX_SCAN_BYTES;
        while cut > 0 && !raw.is_char_boundary(cut) {
            cut -= 1;
        }
        &raw[..cut]
    } else {
        raw
    };

    let mut s = redact_bearer_tokens(scan_slice);
    s = redact_prefix_token(&s, "sk-", 12);
    s = redact_prefix_token(&s, "sk_", 10);
    s = redact_prefix_token(&s, "AIza", 12);
    s = redact_prefix_token(&s, "ghp_", 12);
    s = redact_prefix_token(&s, "github_pat_", 12);
    s = redact_prefix_token(&s, "xoxb-", 10);
    s = redact_prefix_token(&s, "gsk_", 10);
    s = redact_prefix_token(&s, "xai-", 10);
    s = redact_prefix_token(&s, "tvly-", 10);
    s = redact_prefix_token(&s, "xi_", 10);
    s = redact_query_secrets(&s);

    if s.len() > MAX_STRING_LEN {
        let mut cut = MAX_STRING_LEN;
        while cut > 0 && !s.is_char_boundary(cut) {
            cut -= 1;
        }
        let omitted = raw.len().saturating_sub(cut);
        format!("{}...(truncated {} bytes)", &s[..cut], omitted)
    } else if raw.len() > MAX_SCAN_BYTES {
        format!("{}...(truncated {} bytes)", s, raw.len() - scan_slice.len())
    } else {
        s
    }
}

pub fn redact_value(val: &Value) -> Value {
    match val {
        Value::String(s) => Value::String(redact_str(s)),
        Value::Array(arr) => Value::Array(arr.iter().map(redact_value).collect()),
        Value::Object(map) => {
            let mut clean = Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_key(k) {
                    clean.insert(k.clone(), Value::String("[REDACTED]".to_string()));
                } else {
                    clean.insert(k.clone(), redact_value(v));
                }
            }
            Value::Object(clean)
        }
        _ => val.clone(),
    }
}

/// 将 URL 脱敏为仅保留 scheme://host[:port]/path（丢弃 query 里的潜在敏感参数）
pub fn sanitize_url_for_log(raw: &str) -> String {
    match reqwest::Url::parse(raw.trim()) {
        Ok(u) => {
            let host = u.host_str().unwrap_or("unknown");
            match u.port() {
                Some(p) => format!("{}://{host}:{p}{}", u.scheme(), u.path()),
                None => format!("{}://{host}{}", u.scheme(), u.path()),
            }
        }
        Err(_) => redact_str(raw),
    }
}

/// logfmt 值编码：单行无换行；包含空格、引号、`=` 或为空时自动加双引号并转义。
fn encode_logfmt_str(raw: &str, force_quote: bool) -> String {
    let single_line = raw.replace(['\r', '\n', '\t'], " ");
    let needs_quote = force_quote
        || single_line.is_empty()
        || single_line
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '"' | '=' | '\\'));
    if !needs_quote {
        return single_line;
    }
    let mut out = String::with_capacity(single_line.len() + 2);
    out.push('"');
    for ch in single_line.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn sanitize_logfmt_key(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// 将任意 JSON Value 递归拍平为 logfmt `key=value` 对（嵌套对象使用 `parent.child=val`）。
fn flatten_logfmt_fields(prefix: &str, val: &Value, out: &mut Vec<String>, depth: usize) {
    if depth > 4 {
        if !prefix.is_empty() {
            out.push(format!(
                "{prefix}={}",
                encode_logfmt_str(&val.to_string(), true)
            ));
        }
        return;
    }

    match val {
        Value::Null => {}
        Value::Bool(b) => {
            if !prefix.is_empty() {
                out.push(format!("{prefix}={b}"));
            }
        }
        Value::Number(n) => {
            if !prefix.is_empty() {
                out.push(format!("{prefix}={n}"));
            }
        }
        Value::String(s) => {
            if !prefix.is_empty() {
                out.push(format!("{prefix}={}", encode_logfmt_str(s, false)));
            }
        }
        Value::Array(arr) => {
            if prefix.is_empty() {
                return;
            }
            let all_primitives = arr
                .iter()
                .all(|item| matches!(item, Value::String(_) | Value::Number(_) | Value::Bool(_)));
            if all_primitives {
                let joined: Vec<String> = arr
                    .iter()
                    .map(|item| match item {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    })
                    .collect();
                out.push(format!(
                    "{prefix}={}",
                    encode_logfmt_str(&joined.join(","), false)
                ));
            } else {
                out.push(format!(
                    "{prefix}={}",
                    encode_logfmt_str(&Value::Array(arr.clone()).to_string(), true)
                ));
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                let clean_k = sanitize_logfmt_key(k);
                if clean_k.is_empty() {
                    continue;
                }
                let next_key = if prefix.is_empty() {
                    clean_k
                } else {
                    format!("{prefix}.{clean_k}")
                };
                flatten_logfmt_fields(&next_key, v, out, depth + 1);
            }
        }
    }
}

fn is_dir_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".vk_write_probe.{}", std::process::id()));
    let ok = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&probe)
        .and_then(|mut f| f.write_all(b"ok"))
        .is_ok();
    let _ = fs::remove_file(&probe);
    ok
}

fn resolve_log_dir() -> (PathBuf, bool) {
    if let Ok(custom) = std::env::var("VOICE_KITCHEN_LOG_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if is_dir_writable(&p) {
                return (p, false);
            }
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let install_logs = exe_dir.join("logs");
            if is_dir_writable(&install_logs) {
                return (install_logs, false);
            }
        }
    }

    let fallback = crate::storage::data_root_dir().join("logs");
    let _ = fs::create_dir_all(&fallback);
    (fallback, true)
}

fn archive_existing_latest(dir: &Path) {
    let latest_log = dir.join("latest.log");
    let log_non_empty = fs::metadata(&latest_log).map(|m| m.len() > 0).unwrap_or(false);
    if !log_non_empty {
        return;
    }

    let archive_dir = dir.join("archive");
    if fs::create_dir_all(&archive_dir).is_err() {
        return;
    }

    let ref_time = fs::metadata(&latest_log)
        .and_then(|m| m.modified())
        .unwrap_or_else(|_| SystemTime::now());
    let ref_ms = ref_time
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis();
    let stamp = format_archive_stamp(ref_ms);
    let seq = ROTATE_SEQ.fetch_add(1, Ordering::Relaxed);

    let mut target = archive_dir.join(format!("{stamp}.log"));
    if target.exists() {
        target = archive_dir.join(format!("{stamp}_{seq}.log"));
    }
    let _ = fs::rename(&latest_log, target);
}

fn prune_archive(dir: &Path) {
    let archive_dir = dir.join("archive");
    let Ok(read_dir) = fs::read_dir(&archive_dir) else {
        return;
    };
    let now = SystemTime::now();
    let mut files: Vec<(PathBuf, SystemTime)> = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(UNIX_EPOCH);
        if let Ok(age) = now.duration_since(modified) {
            if age.as_secs() > MAX_ARCHIVE_AGE_SECS {
                let _ = fs::remove_file(&path);
                continue;
            }
        }
        files.push((path, modified));
    }

    if files.len() > MAX_ARCHIVE_FILES {
        files.sort_by_key(|(_, m)| *m);
        let remove_count = files.len() - MAX_ARCHIVE_FILES;
        for (path, _) in files.into_iter().take(remove_count) {
            let _ = fs::remove_file(path);
        }
    }
}

impl LoggerInner {
    fn new(dir: PathBuf, version: &str, used_fallback_dir: bool) -> Self {
        let _ = fs::create_dir_all(&dir);
        let now_ms = now_unix_ms();
        let run_id = format!("{}-p{}", format_archive_stamp(now_ms), std::process::id());
        archive_existing_latest(&dir);
        prune_archive(&dir);

        let mut inner = Self {
            dir,
            run_id,
            version: version.to_string(),
            used_fallback_dir,
            log_file: None,
            log_bytes: 0,
        };
        inner.open_active_file();
        inner
    }

    fn open_active_file(&mut self) {
        let log_path = self.dir.join("latest.log");
        let mut log_file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&log_path)
            .ok();

        let header = format!(
            "# Voice Kitchen Log (structured logfmt) | version={} | run={} | os={}/{} | dir={}\n\
             # Columns: <ISO8601_UTC> <LEVEL> <source/module> [event=...] [session=...] msg=\"...\" [key=value ...]\n\
             # Privacy: API keys, tokens, secrets & sensitive URL queries are auto-redacted to [REDACTED].\n",
            self.version,
            self.run_id,
            std::env::consts::OS,
            std::env::consts::ARCH,
            self.dir.display()
        );
        let mut log_bytes = 0u64;
        if let Some(ref mut f) = log_file {
            if f.write_all(header.as_bytes()).is_ok() {
                log_bytes = header.len() as u64;
                let _ = f.flush();
            }
        }

        self.log_file = log_file;
        self.log_bytes = log_bytes;
    }

    fn rotate_if_needed(&mut self) {
        if self.log_bytes < MAX_LOG_FILE_BYTES {
            return;
        }
        self.log_file = None;
        archive_existing_latest(&self.dir);
        prune_archive(&self.dir);
        self.open_active_file();
    }

    #[allow(clippy::too_many_arguments)]
    fn write_record(
        &mut self,
        ts_override: Option<&str>,
        level: &str,
        source: &str,
        module: &str,
        event: &str,
        msg: &str,
        session_id: Option<&str>,
        data: Option<Value>,
    ) {
        self.rotate_if_needed();

        let now_ms = now_unix_ms();
        let iso_ts = ts_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format_iso_utc(now_ms));

        let clean_level = normalize_level(level);
        let clean_module = module.trim();
        let clean_module = if clean_module.is_empty() {
            "app"
        } else {
            clean_module
        };
        let scope = format!("{source}/{clean_module}");

        let mut fields: Vec<String> = Vec::new();
        let clean_event = event.trim();
        if !clean_event.is_empty() {
            fields.push(format!("event={}", encode_logfmt_str(clean_event, false)));
        }
        if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
            fields.push(format!("session={}", encode_logfmt_str(sid, false)));
        }
        let clean_msg = redact_str(msg);
        fields.push(format!("msg={}", encode_logfmt_str(&clean_msg, true)));

        if let Some(val) = data {
            let clean_data = redact_value(&val);
            match clean_data {
                Value::Object(_) => flatten_logfmt_fields("", &clean_data, &mut fields, 0),
                Value::Null => {}
                other => flatten_logfmt_fields("data", &other, &mut fields, 0),
            }
        }

        let line = format!("{iso_ts} {clean_level:<5} {scope:<18} {}\n", fields.join(" "));
        if let Some(ref mut f) = self.log_file {
            if f.write_all(line.as_bytes()).is_ok() {
                self.log_bytes += line.len() as u64;
                let _ = f.flush();
            }
        }
    }
}

pub fn init(version: &str) {
    let state = LOGGER_STATE.get_or_init(|| {
        let (dir, used_fallback) = resolve_log_dir();
        Mutex::new(LoggerInner::new(dir, version, used_fallback))
    });

    if let Ok(mut guard) = state.lock() {
        let dir_str = guard.dir.to_string_lossy().to_string();
        let fallback = guard.used_fallback_dir;
        guard.write_record(
            None,
            "INFO",
            "rust",
            "app",
            "app.start",
            "Voice Kitchen started",
            None,
            Some(json!({
                "version": version,
                "pid": std::process::id(),
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "logDir": dir_str,
                "fallbackLogDir": fallback
            })),
        );
    }

    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic_info| {
        let location = panic_info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".to_string());
        let payload = if let Some(s) = panic_info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = panic_info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "non-string panic payload".to_string()
        };
        // 使用 try_lock 防止在持有 LOGGER_STATE 期间 panic 触发重入死锁
        if let Some(state) = LOGGER_STATE.get() {
            if let Ok(mut guard) = state.try_lock() {
                guard.write_record(
                    None,
                    "ERROR",
                    "rust",
                    "panic",
                    "rust.panic",
                    "Unhandled Rust panic",
                    None,
                    Some(json!({
                        "location": location,
                        "payload": payload
                    })),
                );
            }
        }
        prev_hook(panic_info);
    }));
}

fn log_rust(level: &str, module: &str, event: &str, msg: &str, data: Option<Value>) {
    let Some(state) = LOGGER_STATE.get() else {
        return;
    };
    if let Ok(mut guard) = state.lock() {
        guard.write_record(None, level, "rust", module, event, msg, None, data);
    }
}

pub fn debug(module: &str, event: &str, msg: &str, data: Option<Value>) {
    log_rust("DEBUG", module, event, msg, data);
}

pub fn info(module: &str, event: &str, msg: &str, data: Option<Value>) {
    log_rust("INFO", module, event, msg, data);
}

pub fn warn(module: &str, event: &str, msg: &str, data: Option<Value>) {
    log_rust("WARN", module, event, msg, data);
}

pub fn error(module: &str, event: &str, msg: &str, data: Option<Value>) {
    log_rust("ERROR", module, event, msg, data);
}

pub fn close_file_handle() {
    if let Some(state) = LOGGER_STATE.get() {
        if let Ok(mut guard) = state.lock() {
            guard.log_file = None;
        }
    }
}

pub fn log_dir_string() -> String {
    if let Some(state) = LOGGER_STATE.get() {
        if let Ok(guard) = state.lock() {
            return guard.dir.to_string_lossy().to_string();
        }
    }
    let (dir, _) = resolve_log_dir();
    dir.to_string_lossy().to_string()
}

#[tauri::command]
pub async fn write_log_entries(entries: Vec<FrontendLogEntry>) {
    if entries.is_empty() {
        return;
    }
    let _ = tokio::task::spawn_blocking(move || {
        let Some(state) = LOGGER_STATE.get() else {
            return;
        };
        if let Ok(mut guard) = state.lock() {
            for entry in entries.into_iter().take(200) {
                guard.write_record(
                    entry.ts.as_deref(),
                    &entry.level,
                    "web",
                    &entry.module,
                    entry.event.as_deref().unwrap_or(""),
                    &entry.msg,
                    entry.session_id.as_deref(),
                    entry.data,
                );
            }
        }
    })
    .await;
}

#[tauri::command]
pub fn get_log_directory() -> String {
    log_dir_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_secrets_in_strings_and_json() {
        let raw = "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc key sk-1234567890abcdef1234 gsk_abcdefghijklmnop xai-1234567890abcdef tvly-1234567890abcdef xi_1234567890abcdef url=https://api.test.com/v1?api_key=secret999&lang=zh";
        let clean = redact_str(raw);
        assert!(!clean.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!clean.contains("1234567890abcdef1234"));
        assert!(!clean.contains("abcdefghijklmnop"));
        assert!(!clean.contains("secret999"));
        assert!(clean.contains("Bearer [REDACTED]"));
        assert!(clean.contains("sk-[REDACTED]"));
        assert!(clean.contains("gsk_[REDACTED]"));
        assert!(clean.contains("xai-[REDACTED]"));
        assert!(clean.contains("tvly-[REDACTED]"));
        assert!(clean.contains("xi_[REDACTED]"));
        assert!(clean.contains("api_key=[REDACTED]&lang=zh"));

        let obj = json!({
            "provider": "openai",
            "apiKey": "sk-supersecret123456789",
            "nested": {
                "authorization": "Bearer my-secret-token-value",
                "status": 429
            }
        });
        let redacted = redact_value(&obj);
        assert_eq!(redacted["provider"], "openai");
        assert_eq!(redacted["apiKey"], "[REDACTED]");
        assert_eq!(redacted["nested"]["authorization"], "[REDACTED]");
        assert_eq!(redacted["nested"]["status"], 429);
    }

    #[test]
    fn redacts_before_truncating_and_covers_chinese_cloud_and_elevenlabs_keys() {
        // Key straddling the 4000-byte truncation boundary must be redacted BEFORE truncation
        let padding = "a".repeat(MAX_STRING_LEN - 6);
        let boundary_raw = format!("{padding}sk-supersecret1234567890abcdef");
        let clean_boundary = redact_str(&boundary_raw);
        assert!(!clean_boundary.contains("supersecret"));
        assert!(!clean_boundary.contains("1234567890"));
        assert!(clean_boundary.contains("sk-[REDACTED]") || clean_boundary.contains("truncated"));

        // ElevenLabs sk_ and Azure/Chinese cloud query parameters
        let raw = "eleven=sk_1234567890abcdef1234 url=https://speech.microsoft.com/ws?subscription-key=az_secret_val&sig=hmac_sig_val&appkey=ali_app_key";
        let clean = redact_str(raw);
        assert!(clean.contains("sk_[REDACTED]"));
        assert!(clean.contains("subscription-key=[REDACTED]"));
        assert!(clean.contains("sig=[REDACTED]"));
        assert!(clean.contains("appkey=[REDACTED]"));
        assert!(!clean.contains("az_secret_val"));
        assert!(!clean.contains("hmac_sig_val"));
        assert!(!clean.contains("ali_app_key"));

        // Sensitive JSON keys
        let obj = json!({
            "appKey": "ali-app-123",
            "accessKey": "ak-456",
            "private_key": "-----BEGIN PRIVATE KEY-----",
            "signal": "normal-field"
        });
        let redacted = redact_value(&obj);
        assert_eq!(redacted["appKey"], "[REDACTED]");
        assert_eq!(redacted["accessKey"], "[REDACTED]");
        assert_eq!(redacted["private_key"], "[REDACTED]");
        assert_eq!(redacted["signal"], "normal-field");
    }

    #[test]
    fn writes_single_logfmt_file_and_archives_previous_run() {
        let temp_dir = std::env::temp_dir().join(format!(
            "vk_logger_test_{}_{}",
            std::process::id(),
            now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&temp_dir);

        {
            let mut logger = LoggerInner::new(temp_dir.clone(), "1.4.2", false);
            logger.write_record(
                None,
                "WARN",
                "web",
                "failover",
                "stt.failover",
                "Fallback triggered with Bearer secret_token_123456",
                Some("rec_123"),
                Some(json!({
                    "apiKey": "sk-abc123456789012345",
                    "sttChain": ["qwen3-asr", "local-whisper"],
                    "nested": { "status": 429, "token": "my-secret" }
                })),
            );
        }

        let log_txt = fs::read_to_string(temp_dir.join("latest.log")).unwrap();
        assert!(!temp_dir.join("latest.jsonl").exists());
        assert!(!temp_dir.join("README.md").exists());
        assert!(log_txt.contains("# Voice Kitchen Log (structured logfmt)"));
        assert!(log_txt.contains("WARN "));
        assert!(log_txt.contains("web/failover"));
        assert!(log_txt.contains("event=stt.failover"));
        assert!(log_txt.contains("session=rec_123"));
        assert!(log_txt.contains("apiKey=[REDACTED]"));
        assert!(log_txt.contains("nested.status=429"));
        assert!(log_txt.contains("nested.token=[REDACTED]"));
        assert!(log_txt.contains("sttChain=qwen3-asr,local-whisper"));
        assert!(!log_txt.contains("secret_token_123456"));
        assert!(!log_txt.contains("sk-abc123456789012345"));

        // Second run should archive the first run's latest.log into archive/
        {
            let mut logger2 = LoggerInner::new(temp_dir.clone(), "1.4.2", false);
            logger2.write_record(None, "INFO", "rust", "app", "app.start", "Run 2", None, None);
        }
        let archived: Vec<_> = fs::read_dir(temp_dir.join("archive"))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(archived.len(), 1);
        assert!(archived[0].path().extension().and_then(|e| e.to_str()) == Some("log"));

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
