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
            return None;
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
pub fn get_foreground_window_details() -> Option<(u32, String, String)> {
    // If the screen is locked, the WindowServer / GUI session is detached.
    // Querying System Events while locked can hang indefinitely.
    if crate::tracker::session::poll_is_locked() {
        return None;
    }

    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    // Also queries active tab URL on macOS Chrome / Brave / Safari when available
    let apple_script = r#"tell application "System Events"
        set frontApp to first application process whose frontmost is true
        set appName to name of frontApp
        set winTitle to ""
        try
            tell frontApp to set winTitle to name of front window
        end try
    end tell
    set activeUrl to ""
    if appName is "Google Chrome" then
        try
            tell application "Google Chrome" to set activeUrl to URL of active tab of front window
        end try
    else if appName is "Safari" then
        try
            tell application "Safari" to set activeUrl to URL of front document
        end try
    else if appName is "Brave Browser" then
        try
            tell application "Brave Browser" to set activeUrl to URL of active tab of front window
        end try
    else if appName is "Microsoft Edge" then
        try
            tell application "Microsoft Edge" to set activeUrl to URL of active tab of front window
        end try
    end if
    if activeUrl is not "" then
        return appName & ":::" & winTitle & " [URL:" & activeUrl & "]"
    end if
    return appName & ":::" & winTitle"#;

    let mut child = Command::new("osascript")
        .args(["-e", apple_script])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let start = Instant::now();
    let timeout = Duration::from_millis(1500);

    loop {
        match child.try_wait() {
            Ok(Some(_status)) => {
                let output = child.wait_with_output().ok()?;
                let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if let Some((app, title)) = text.split_once(":::") {
                    return Some((0, app.trim().to_lowercase(), title.trim().to_string()));
                } else if !text.is_empty() {
                    return Some((0, text.to_lowercase(), String::new()));
                }
                return None;
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => {
                let _ = child.kill();
                return None;
            }
        }
    }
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
    if lower.contains("youtube") { return Some("youtube.com".to_string()); }
    if lower.contains("figma") { return Some("figma.com".to_string()); }
    if lower.contains("github") { return Some("github.com".to_string()); }
    if lower.contains("gitlab") { return Some("gitlab.com".to_string()); }
    if lower.contains("jira") || lower.contains("atlassian") { return Some("atlassian.net".to_string()); }
    if lower.contains("chatgpt") || lower.contains("openai") { return Some("chatgpt.com".to_string()); }
    if lower.contains("claude") { return Some("claude.ai".to_string()); }
    if lower.contains("google meet") || lower.contains("meet.google") { return Some("meet.google.com".to_string()); }
    if lower.contains("google docs") { return Some("docs.google.com".to_string()); }
    if lower.contains("google sheets") { return Some("sheets.google.com".to_string()); }
    if lower.contains("google slides") { return Some("slides.google.com".to_string()); }
    if lower.contains("google drive") { return Some("drive.google.com".to_string()); }
    if lower.contains("gmail") || lower.contains("mail.google") { return Some("mail.google.com".to_string()); }
    if lower.contains("notion") { return Some("notion.so".to_string()); }
    if lower.contains("canva") { return Some("canva.com".to_string()); }
    if lower.contains("stack overflow") { return Some("stackoverflow.com".to_string()); }
    if lower.contains("linkedin") { return Some("linkedin.com".to_string()); }
    if lower.contains("whatsapp") { return Some("web.whatsapp.com".to_string()); }
    if lower.contains("netflix") { return Some("netflix.com".to_string()); }
    if lower.contains("reddit") { return Some("reddit.com".to_string()); }
    if lower.contains("twitter") || lower.contains("x.com") { return Some("x.com".to_string()); }
    if lower.contains("facebook") { return Some("facebook.com".to_string()); }
    if lower.contains("instagram") { return Some("instagram.com".to_string()); }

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
        "brave",
        "brave browser",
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
        } else if p_clean == "firefox" {
            "Firefox"
        } else if p_clean.contains("brave") {
            "Brave"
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
        "code" => "VS Code".to_string(),
        "cursor" => "Cursor Editor".to_string(),
        "webstorm64" | "webstorm" => "WebStorm".to_string(),
        "idea64" | "idea" => "IntelliJ IDEA".to_string(),
        "pycharm64" | "pycharm" => "PyCharm".to_string(),
        "slack" => "Slack".to_string(),
        "teams" | "ms-teams" => "Microsoft Teams".to_string(),
        "zoom" => "Zoom Meetings".to_string(),
        "excel" => "Microsoft Excel".to_string(),
        "winword" => "Microsoft Word".to_string(),
        "powerpnt" => "Microsoft PowerPoint".to_string(),
        "outlook" => "Microsoft Outlook".to_string(),
        "onenote" => "OneNote".to_string(),
        "notepad" => "Notepad".to_string(),
        "notepad++" => "Notepad++".to_string(),
        "spotify" => "Spotify".to_string(),
        "discord" => "Discord".to_string(),
        "postman" => "Postman".to_string(),
        "dbeaver" => "DBeaver".to_string(),
        "terminal" | "windowsterminal" => "Windows Terminal".to_string(),
        "powershell" => "PowerShell".to_string(),
        "cmd" => "Command Prompt".to_string(),
        "explorer" => "File Explorer".to_string(),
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
    if proc == "unknown" || proc.is_empty() {
        return None;
    }

    // Standard baseline system processes that are always allowed
    let is_approved = proc.contains("explorer.exe")
        || proc.contains("officetracker")
        || proc.contains("taskmgr.exe")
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
