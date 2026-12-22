// Loopback HTTP Bridge for the Chromium Extension (127.0.0.1:49152)
//
// Receives active focused tab domain updates from the WorkSync Companion
// Extension (`chrome.windows`, `chrome.tabs`, `chrome.idle`).
// Runs strictly on 127.0.0.1 (loopback only, never exposed on LAN).

use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

pub const BRIDGE_BIND_ADDR: &str = "127.0.0.1:49152";
/// Events older than 25 seconds (missed >1.5x the 15s extension keepalive) expire.
const FRESHNESS_WINDOW_MS: u64 = 25_000;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserExtensionEvent {
    #[serde(default)]
    pub browser: String,
    #[serde(default)]
    pub window_focused: bool,
    #[serde(default)]
    pub idle_state: String,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub trigger: Option<String>,
    #[serde(default)]
    pub timestamp: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct ActiveBrowserDomain {
    pub browser: String,
    pub domain: String,
    pub window_focused: bool,
    pub idle_state: String,
    pub received_at_ms: u64,
}

static LATEST_BROWSER_STATE: OnceLock<Mutex<Option<ActiveBrowserDomain>>> = OnceLock::new();

fn state_lock() -> &'static Mutex<Option<ActiveBrowserDomain>> {
    LATEST_BROWSER_STATE.get_or_init(|| Mutex::new(None))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Normalizes a raw hostname or URL into a safe lowercase domain (no path/query/port).
pub fn sanitize_domain(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_proto = if let Some(s) = trimmed.strip_prefix("https://") {
        s
    } else if let Some(s) = trimmed.strip_prefix("http://") {
        s
    } else {
        trimmed
    };
    let host = without_proto
        .split('/')
        .next()?
        .split('?')
        .next()?
        .split('#')
        .next()?
        .split(':')
        .next()?
        .trim()
        .trim_end_matches('.')
        .to_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host);
    if host.is_empty() || (!host.contains('.') && host != "localhost" && host != "local-file") {
        return None;
    }
    if host.chars().any(|c| c.is_whitespace() || c == '@' || c == '\\') {
        return None;
    }
    Some(host.to_string())
}

fn record_event(evt: BrowserExtensionEvent) {
    let now = now_ms();
    let browser = if evt.browser.trim().is_empty() {
        "Chrome".to_string()
    } else {
        evt.browser.trim().to_string()
    };
    let idle_state = if evt.idle_state.trim().is_empty() {
        "active".to_string()
    } else {
        evt.idle_state.trim().to_lowercase()
    };

    if let Ok(mut guard) = state_lock().lock() {
        if !evt.window_focused || idle_state != "active" {
            *guard = Some(ActiveBrowserDomain {
                browser,
                domain: String::new(),
                window_focused: evt.window_focused,
                idle_state,
                received_at_ms: now,
            });
            return;
        }
        let clean_domain = evt.domain.as_deref().and_then(sanitize_domain).unwrap_or_default();
        *guard = Some(ActiveBrowserDomain {
            browser,
            domain: clean_domain,
            window_focused: true,
            idle_state,
            received_at_ms: now,
        });
    }
}

/// Returns the active focused domain reported by the Chromium extension if it is
/// fresh (< 25s), focused, active (not idle/locked), and optionally matches the
/// foreground browser family.
pub fn get_fresh_extension_domain(foreground_proc: &str) -> Option<(String, String)> {
    let now = now_ms();
    let guard = state_lock().lock().ok()?;
    let state = guard.as_ref()?;

    if now.saturating_sub(state.received_at_ms) > FRESHNESS_WINDOW_MS {
        return None;
    }
    if !state.window_focused || state.idle_state != "active" || state.domain.is_empty() {
        return None;
    }

    let p = foreground_proc.to_lowercase();
    let p_clean = p.trim_end_matches(".exe");
    let is_chromium_or_browser = [
        "chrome", "google chrome", "msedge", "microsoft edge", "edge", "brave", "brave browser",
        "opera", "vivaldi", "arc",
    ]
    .iter()
    .any(|b| p_clean == *b || (*b != "arc" && p_clean.contains(b)));

    if !is_chromium_or_browser {
        return None;
    }

    Some((state.domain.clone(), state.browser.clone()))
}

/// Starts the lightweight async HTTP loopback listener on 127.0.0.1:49152.
pub async fn run_loopback_bridge() {
    let listener = match TcpListener::bind(BRIDGE_BIND_ADDR).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[browser_bridge] could not bind {}: {}", BRIDGE_BIND_ADDR, e);
            return;
        }
    };

    loop {
        let Ok((mut stream, _peer)) = listener.accept().await else {
            continue;
        };

        tokio::spawn(async move {
            let mut buf = vec![0u8; 8192];
            let Ok(n) = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                stream.read(&mut buf),
            )
            .await
            .unwrap_or(Ok(0)) else {
                return;
            };
            if n == 0 {
                return;
            }

            let req = String::from_utf8_lossy(&buf[..n]);
            let first_line = req.lines().next().unwrap_or("");

            // Handle CORS preflight from Chromium extension service worker
            if first_line.starts_with("OPTIONS ") {
                let resp = "HTTP/1.1 204 No Content\r\n\
                    Access-Control-Allow-Origin: *\r\n\
                    Access-Control-Allow-Methods: POST, GET, OPTIONS\r\n\
                    Access-Control-Allow-Headers: Content-Type\r\n\
                    Content-Length: 0\r\n\
                    Connection: close\r\n\r\n";
                let _ = stream.write_all(resp.as_bytes()).await;
                return;
            }

            if first_line.starts_with("GET /v1/health") {
                let body = r#"{"status":"ok","service":"worksync-agent-bridge"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                return;
            }

            if first_line.starts_with("POST /v1/browser-event") {
                if let Some(idx) = req.find("\r\n\r\n") {
                    let mut body_bytes = buf[idx + 4..n].to_vec();
                    // Check Content-Length in case body arrived in a second TCP segment
                    let content_len = req[..idx]
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("content-length:"))
                        .and_then(|l| l.split(':').nth(1))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                        .unwrap_or(body_bytes.len());

                    while body_bytes.len() < content_len && body_bytes.len() < 16384 {
                        let mut more = [0u8; 2048];
                        match tokio::time::timeout(
                            std::time::Duration::from_millis(500),
                            stream.read(&mut more),
                        )
                        .await
                        {
                            Ok(Ok(m)) if m > 0 => body_bytes.extend_from_slice(&more[..m]),
                            _ => break,
                        }
                    }

                    if let Ok(evt) = serde_json::from_slice::<BrowserExtensionEvent>(&body_bytes) {
                        record_event(evt);
                        let body = r#"{"status":"ok"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        return;
                    }
                }

                let body = r#"{"status":"error","message":"bad_json"}"#;
                let resp = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                return;
            }

            let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(resp.as_bytes()).await;
        });
    }
}
