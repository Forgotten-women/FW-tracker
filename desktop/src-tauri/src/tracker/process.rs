// Foreground Process & Unapproved Anomaly Detection
//
// Identifies the active foreground executable name.
// Matches against the organization's approved_work_processes allowlist.
// If an unapproved process stays active > 15 minutes (900 seconds), flags an anomaly!

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct ProcessAnomalyTracker {
    pub current_process: String,
    pub active_duration_secs: u64,
    pub last_sample_epoch: u64,
}

static TRACKER: Mutex<ProcessAnomalyTracker> = Mutex::new(ProcessAnomalyTracker {
    current_process: String::new(),
    active_duration_secs: 0,
    last_sample_epoch: 0,
});

/// Cross-platform window inspection via xcap (CoreGraphics + NSWorkspace on macOS,
/// Win32 on Windows). Requires zero AppleEvents / Accessibility TCC permissions on macOS.
pub fn front_window_details_via_xcap() -> Option<(u32, String, String)> {
    let windows = xcap::Window::all().ok()?;
    let mut fallback: Option<(u32, String)> = None;

    for w in windows {
        if !w.is_focused().unwrap_or(false) {
            continue;
        }
        let app = w.app_name().unwrap_or_default().trim().to_string();
        if app.is_empty() {
            continue;
        }
        let lower = app.to_lowercase();
        if matches!(
            lower.as_str(),
            "window server"
                | "windowserver"
                | "dock"
                | "control center"
                | "systemuiserver"
                | "notification center"
                | "spotlight"
                | "loginwindow"
        ) {
            continue;
        }
        let pid = w.pid().unwrap_or(0);
        if fallback.is_none() {
            fallback = Some((pid, lower.clone()));
        }
        if w.is_minimized().unwrap_or(false) {
            continue;
        }
        let title = w.title().unwrap_or_default().trim().to_string();
        if !title.is_empty() {
            return Some((pid, lower, title));
        }
    }

    fallback.map(|(pid, app)| (pid, app, String::new()))
}

#[cfg(target_os = "windows")]
pub fn get_foreground_window_details() -> Option<(u32, String, String)> {
    use std::mem;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::GetProcessImageFileNameW;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId, GetWindowTextW};

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd == 0 {
            return None;
        }

        let mut title_buf: [u16; 512] = mem::zeroed();
        let title_len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), 512);
        let title = if title_len > 0 {
            String::from_utf16_lossy(&title_buf[..title_len as usize])
        } else {
            String::new()
        };

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return None;
        }

        let process_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process_handle == 0 {
            return front_window_details_via_xcap();
        }

        let mut buffer: [u16; 1024] = mem::zeroed();
        let len = GetProcessImageFileNameW(process_handle, buffer.as_mut_ptr(), 1024);
        CloseHandle(process_handle);

        if len > 0 {
            let full_path = String::from_utf16_lossy(&buffer[..len as usize]);
            let filename = full_path
                .rsplit('\\')
                .next()
                .unwrap_or(&full_path)
                .to_lowercase();
            Some((pid, filename, title))
        } else {
            None
        }
    }
}

#[cfg(target_os = "macos")]
fn run_cmd_timeout(program: &str, args: &[&str], timeout_ms: u64) -> Option<(String, String, bool)> {
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let mut child = Command::new(program)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;

    let start = Instant::now();
    let timeout = Duration::from_millis(timeout_ms);

    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                let output = child.wait_with_output().ok()?;
                let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
                return Some((out, err, output.status.success()));
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn macos_front_app_via_lsappinfo() -> Option<String> {
    let (asn_raw, _, ok) = run_cmd_timeout("/usr/bin/lsappinfo", &["front"], 400)?;
    if !ok || asn_raw.is_empty() || asn_raw == "-" {
        return None;
    }
    let (info_raw, _, ok2) = run_cmd_timeout(
        "/usr/bin/lsappinfo",
        &["info", "-only", "LSDisplayName", &asn_raw],
        400,
    )?;
    if !ok2 || info_raw.is_empty() {
        return None;
    }
    for line in info_raw.lines() {
        let trimmed = line.trim();
        if !trimmed.contains("LSDisplayName") {
            continue;
        }
        if let Some((_, rhs)) = trimmed.split_once('=') {
            let cleaned = rhs.trim().trim_matches('"').trim().to_lowercase();
            if !cleaned.is_empty()
                && !cleaned.contains("[ null ]")
                && !cleaned.contains("bundle path=")
                && !cleaned.contains("!cgsconnection")
                && cleaned != "null"
            {
                return Some(cleaned);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn macos_browser_active_tab(app_lower: &str) -> Option<String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static BACKOFF_UNTIL_EPOCH: AtomicU64 = AtomicU64::new(0);

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    if now < BACKOFF_UNTIL_EPOCH.load(Ordering::Relaxed) {
        return None;
    }

    let script = match app_lower {
        "google chrome" | "chrome" => Some(
            r#"tell application "Google Chrome" to if (count of windows) > 0 then return (title of active tab of front window) & " [URL:" & (URL of active tab of front window) & "]""#,
        ),
        "brave browser" | "brave" => Some(
            r#"tell application "Brave Browser" to if (count of windows) > 0 then return (title of active tab of front window) & " [URL:" & (URL of active tab of front window) & "]""#,
        ),
        "microsoft edge" | "msedge" | "edge" => Some(
            r#"tell application "Microsoft Edge" to if (count of windows) > 0 then return (title of active tab of front window) & " [URL:" & (URL of active tab of front window) & "]""#,
        ),
        "arc" => Some(
            r#"tell application "Arc" to if (count of windows) > 0 then return (title of active tab of front window) & " [URL:" & (URL of active tab of front window) & "]""#,
        ),
        "safari" => Some(
            r#"tell application "Safari" to if (count of windows) > 0 then return (name of current tab of front window) & " [URL:" & (URL of current tab of front window) & "]""#,
        ),
        _ => None,
    }?;

    let (out, err, ok) = run_cmd_timeout("/usr/bin/osascript", &["-e", script], 500)?;
    if !ok {
        if err.contains("-1743") || err.to_lowercase().contains("not authorized") {
            BACKOFF_UNTIL_EPOCH.store(now + 600, Ordering::Relaxed);
        }
        return None;
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

#[cfg(target_os = "macos")]
pub fn get_foreground_window_details() -> Option<(u32, String, String)> {
    if crate::tracker::session::poll_is_locked() {
        return None;
    }

    // 1. Native CoreGraphics + NSWorkspace via xcap (fast, zero AppleEvents TCC).
    let (pid, mut app_lower, mut win_title) = match front_window_details_via_xcap() {
        Some(found) => found,
        None => (0, String::new(), String::new()),
    };

    // 2. Zero-permission LaunchServices fallback (`lsappinfo`) when no window is open.
    if app_lower.is_empty() {
        if let Some(ls_app) = macos_front_app_via_lsappinfo() {
            app_lower = ls_app;
        }
    }

    if app_lower.is_empty() {
        return None;
    }

    // 3. Direct browser active-tab URL enrichment when permitted.
    if matches!(
        app_lower.as_str(),
        "google chrome" | "chrome" | "brave browser" | "brave" | "microsoft edge" | "msedge" | "edge" | "arc" | "safari"
    ) {
        if let Some(tab_info) = macos_browser_active_tab(&app_lower) {
            win_title = tab_info;
        }
    }

    Some((pid, app_lower, win_title))
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn get_foreground_window_details() -> Option<(u32, String, String)> {
    None
}

pub fn get_foreground_window_info() -> Option<(String, String)> {
    get_foreground_window_details().map(|(_, proc_name, title)| (proc_name, title))
}

pub fn get_foreground_process_name() -> Option<String> {
    get_foreground_window_info().map(|(proc, _)| proc)
}

pub fn extract_domain_from_browser_title(title: &str) -> Option<String> {
    let t = title.trim();
    if t.is_empty() {
        return None;
    }

    if let Some(idx) = t.find("[URL:") {
        if let Some(end_idx) = t[idx..].find(']') {
            let raw_url = &t[idx + 5..idx + end_idx];
            if let Some(domain) = extract_domain_from_url(raw_url) {
                return Some(domain);
            }
        }
    }

    let lower = t.to_lowercase();
    let known_sites: &[(&[&str], &str)] = &[
        (&["fwtracker", "office tracker"], "fwtracker.tech"),
        (&["gmail", "mail.google"], "mail.google.com"),
        (&["google calendar", "calendar.google"], "calendar.google.com"),
        (&["google meet", "meet.google"], "meet.google.com"),
        (&["google docs", "docs.google"], "docs.google.com"),
        (&["google sheets", "sheets.google"], "sheets.google.com"),
        (&["google slides", "slides.google"], "slides.google.com"),
        (&["google drive", "drive.google"], "drive.google.com"),
        (&["google forms", "forms.google"], "forms.google.com"),
        (&["gemini"], "gemini.google.com"),
        (&["youtube"], "youtube.com"),
        (&["outlook"], "outlook.office.com"),
        (&["microsoft teams", "teams.microsoft"], "teams.microsoft.com"),
        (&["sharepoint"], "sharepoint.com"),
        (&["onedrive"], "onedrive.live.com"),
        (&["slack"], "app.slack.com"),
        (&["whatsapp"], "web.whatsapp.com"),
        (&["chatgpt", "openai"], "chatgpt.com"),
        (&["claude"], "claude.ai"),
        (&["perplexity"], "perplexity.ai"),
        (&["deepseek"], "chat.deepseek.com"),
        (&["github"], "github.com"),
        (&["gitlab"], "gitlab.com"),
        (&["figma"], "figma.com"),
        (&["canva"], "canva.com"),
        (&["notion"], "notion.so"),
        (&["jira", "confluence", "atlassian", "trello"], "atlassian.net"),
        (&["asana"], "asana.com"),
        (&["monday.com", "monday -"], "monday.com"),
        (&["clickup"], "clickup.com"),
        (&["linear"], "linear.app"),
        (&["salesforce", "lightning experience"], "salesforce.com"),
        (&["hubspot"], "hubspot.com"),
        (&["meta business suite", "business suite", "ads manager"], "business.facebook.com"),
        (&["facebook"], "facebook.com"),
        (&["instagram"], "instagram.com"),
        (&["linkedin"], "linkedin.com"),
        (&["twitter", " / x", "x.com"], "x.com"),
        (&["reddit"], "reddit.com"),
        (&["stack overflow", "stackoverflow"], "stackoverflow.com"),
        (&["stripe"], "stripe.com"),
        (&["paypal"], "paypal.com"),
        (&["donorbox"], "donorbox.org"),
        (&["justgiving"], "justgiving.com"),
        (&["launchgood"], "launchgood.com"),
        (&["mailchimp"], "mailchimp.com"),
        (&["wordpress"], "wordpress.com"),
        (&["vercel"], "vercel.com"),
        (&["supabase"], "supabase.com"),
        (&["cloudflare"], "cloudflare.com"),
        (&["dropbox"], "dropbox.com"),
        (&["zoom"], "zoom.us"),
        (&["netflix"], "netflix.com"),
        (&["- google search", "google search"], "google.com"),
        (&["- bing"], "bing.com"),
    ];
    for (keywords, domain) in known_sites {
        if keywords.iter().any(|kw| lower.contains(kw)) {
            return Some((*domain).to_string());
        }
    }

    // Check if any dash-separated segment in the title is itself an explicit domain (e.g. "fwtracker.tech")
    for part in t.split(" - ") {
        let candidate = part.trim();
        if !candidate.contains(' ') && candidate.contains('.') {
            if let Some(dom) = extract_domain_from_url(candidate) {
                return Some(dom);
            }
        }
    }

    None
}

fn extract_domain_from_url(raw: &str) -> Option<String> {
    let clean = raw.trim();
    let without_proto = if let Some(stripped) = clean.strip_prefix("https://") {
        stripped
    } else if let Some(stripped) = clean.strip_prefix("http://") {
        stripped
    } else {
        clean
    };
    let host = without_proto.split('/').next()?.split(':').next()?.trim().to_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host);
    if host.contains('.') {
        Some(host.to_string())
    } else {
        None
    }
}

pub fn parse_active_application(proc_name: &str, title: &str) -> String {
    let p = proc_name.to_lowercase();
    let p_clean = p.trim_end_matches(".exe");
    let t = title.trim();

    let is_browser = [
        "chrome",
        "google chrome",
        "msedge",
        "microsoft edge",
        "edge",
        "firefox",
        "mozilla firefox",
        "brave",
        "brave browser",
        "arc",
        "opera",
        "vivaldi",
        "safari",
    ]
    .iter()
    .any(|&b| p_clean == b);
    if is_browser {
        let b = if p_clean == "chrome" || p_clean == "google chrome" {
            "Chrome"
        } else if p_clean.contains("edge") {
            "Edge"
        } else if p_clean.contains("firefox") {
            "Firefox"
        } else if p_clean.contains("brave") {
            "Brave"
        } else if p_clean == "arc" {
            "Arc"
        } else if p_clean == "safari" {
            "Safari"
        } else {
            "Browser"
        };

        // Tier 1: Check live Chromium extension domain first if fresh
        if let Some((domain, ext_browser)) =
            crate::tracker::browser_bridge::get_fresh_extension_domain(proc_name)
        {
            return format!("{} ({})", domain, ext_browser);
        }

        if let Some(domain) = extract_domain_from_browser_title(t) {
            return format!("{} ({})", domain, b);
        }

        if !t.is_empty() {
            let parts: Vec<&str> = t.split(" - ").collect();
            if parts.len() >= 2 {
                let site = parts[parts.len() - 2].trim();
                if !site.is_empty() && site.len() < 28 && !site.to_lowercase().contains("google") && !site.to_lowercase().contains("microsoft") {
                    let clean = site.to_lowercase().replace(' ', "");
                    return format!("{} ({})", clean, b);
                }
            }
        }
        return format!("Web Browsing ({})", b);
    }

    match p_clean {
        "antigravity ide" | "antigravity" => "Antigravity IDE".to_string(),
        "code" | "visual studio code" => "VS Code".to_string(),
        "cursor" => "Cursor Editor".to_string(),
        "webstorm64" | "webstorm" => "WebStorm".to_string(),
        "idea64" | "idea" | "intellij idea" => "IntelliJ IDEA".to_string(),
        "pycharm64" | "pycharm" => "PyCharm".to_string(),
        "xcode" => "Xcode".to_string(),
        "slack" => "Slack".to_string(),
        "teams" | "ms-teams" | "microsoft teams" => "Microsoft Teams".to_string(),
        "zoom" | "zoom.us" => "Zoom Meetings".to_string(),
        "whatsapp" | "whatsapp.root" => "WhatsApp".to_string(),
        "excel" | "microsoft excel" => "Microsoft Excel".to_string(),
        "winword" | "microsoft word" => "Microsoft Word".to_string(),
        "powerpnt" | "microsoft powerpoint" => "Microsoft PowerPoint".to_string(),
        "outlook" | "microsoft outlook" => "Microsoft Outlook".to_string(),
        "onenote" | "microsoft onenote" => "OneNote".to_string(),
        "notepad" => "Notepad".to_string(),
        "notepad++" => "Notepad++".to_string(),
        "notes" => "Apple Notes".to_string(),
        "preview" => "Preview".to_string(),
        "mail" => "Apple Mail".to_string(),
        "calendar" => "Apple Calendar".to_string(),
        "messages" => "Messages".to_string(),
        "finder" => "Finder".to_string(),
        "spotify" => "Spotify".to_string(),
        "discord" => "Discord".to_string(),
        "postman" => "Postman".to_string(),
        "dbeaver" => "DBeaver".to_string(),
        "figma" => "Figma".to_string(),
        "canva" => "Canva".to_string(),
        "notion" => "Notion".to_string(),
        "terminal" | "windowsterminal" => "Windows Terminal".to_string(),
        "iterm2" | "iterm" => "iTerm2".to_string(),
        "powershell" | "pwsh" => "PowerShell".to_string(),
        "cmd" => "Command Prompt".to_string(),
        "explorer" => "File Explorer".to_string(),
        "worksync" | "office-tracker-desktop" => "WorkSync".to_string(),
        other => {
            if other.is_empty() || other == "unknown" {
                "Desktop Active".to_string()
            } else {
                let mut chars = other.chars();
                match chars.next() {
                    Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                    None => "Desktop Active".to_string(),
                }
            }
        }
    }
}

/// Checks the current process against the approved allowlist.
/// Returns Some((process_name, duration_secs)) if an unapproved process has been active > 15m.
pub fn inspect_and_track_anomaly(approved_csv: &str) -> Option<(String, u64)> {
    let proc = get_foreground_process_name().unwrap_or_else(|| "unknown".to_string());
    if proc == "unknown"
        || proc.is_empty()
        || proc.contains("[ null ]")
        || proc.contains("bundle path=")
        || proc.contains("!cgsconnection")
    {
        return None;
    }

    // Standard baseline system processes that are always allowed
    let is_approved = proc.contains("explorer")
        || proc.contains("finder")
        || proc.contains("loginwindow")
        || proc.contains("screensaver")
        || proc.contains("lockscreen")
        || proc.contains("windowserver")
        || proc.contains("dock")
        || proc.contains("officetracker")
        || proc.contains("office-tracker")
        || proc.contains("worksync")
        || proc.contains("taskmgr")
        || approved_csv
            .split(',')
            .any(|item| item.trim().eq_ignore_ascii_case(&proc));

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    let mut guard = TRACKER.lock().ok()?;
    let elapsed = if guard.last_sample_epoch > 0 {
        now.saturating_sub(guard.last_sample_epoch).min(30)
    } else {
        10
    };
    guard.last_sample_epoch = now;

    if is_approved {
        // Reset anomaly counter when working in approved tools
        guard.current_process = proc;
        guard.active_duration_secs = 0;
        None
    } else {
        if guard.current_process == proc {
            guard.active_duration_secs += elapsed;
        } else {
            guard.current_process = proc.clone();
            guard.active_duration_secs = elapsed;
        }

        // Anomaly threshold: 15 minutes (900 seconds)
        if guard.active_duration_secs >= 900 {
            let dur = guard.active_duration_secs;
            guard.active_duration_secs = 0; // reset after alerting
            Some((proc, dur))
        } else {
            None
        }
    }
}
