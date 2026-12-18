// Prevents additional console window on Windows in release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod capture;
mod client;
mod db;
mod live;
mod namaz;
mod net;
mod single_instance;
mod tracker {
    pub mod browser_bridge;
    pub mod idle;
    pub mod network;
    pub mod process;
    pub mod session;
    pub mod win_collector;
}
mod tray;

use client::{AppConfig, DomainUsagePayload, HeartbeatPayload, HeartbeatResponse, NetworkStatsPayload};
use db::OfflineStore;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{Manager, State};
use tokio::time::{sleep, Duration};
use uuid::Uuid;

static IS_MANUAL_BREAK: AtomicBool = AtomicBool::new(false);
// When this agent last ended a break (unix ms). A heartbeat sent before the
// end can still answer "on break"; only within this window is that ignored.
static LOCAL_BREAK_ENDED_AT: AtomicU64 = AtomicU64::new(0);
const STALE_BREAK_REPLY_MS: u64 = 90_000;
// Active seconds counted locally since the last delivered heartbeat. The
// widget shows server-credited time plus this, so it never runs ahead of what
// the server will actually record and then snaps back.
static PENDING_ACTIVE_SECONDS: AtomicU64 = AtomicU64::new(0);
/// Unix ms of the last heartbeat the server answered (0 = none yet), so the
/// widget can say when it isn't syncing instead of showing a frozen "Active".
static LAST_SYNC_OK_AT: AtomicU64 = AtomicU64::new(0);

// "Are you there?": asked 10 minutes into a stretch without input (unlocked,
// in working hours, not on break). Answered within the next 10 minutes, the
// server counts the whole stretch as worked, not idle; so does coming back
// (mouse or keyboard) while it is open. 0 = no prompt open.
static PRESENCE_PROMPT_SINCE: AtomicU64 = AtomicU64::new(0);
static PRESENCE_PROMPT_EXPIRES: AtomicU64 = AtomicU64::new(0);
// The stretch last asked about (answered or expired), so it isn't asked twice.
static PRESENCE_PROMPT_DONE_FOR: AtomicU64 = AtomicU64::new(0);
const PRESENCE_ASK_AFTER_SECS: u64 = 10 * 60;
const PRESENCE_ANSWER_WITHIN_MS: u64 = 10 * 60 * 1000;

fn now_unix_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn close_presence_prompt(app: &tauri::AppHandle) {
    let since = PRESENCE_PROMPT_SINCE.swap(0, Ordering::SeqCst);
    if since != 0 {
        PRESENCE_PROMPT_DONE_FOR.store(since, Ordering::SeqCst);
    }
    if let Some(window) = app.get_window("main") {
        if !IS_MANUAL_BREAK.load(Ordering::SeqCst) {
            let _ = window.set_always_on_top(false);
        }
    }
}

/// "Yes, I'm here": the stretch since the prompt's idle start is not idle.
#[tauri::command]
async fn confirm_presence(state: State<'_, AppState>, app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let since = PRESENCE_PROMPT_SINCE.load(Ordering::SeqCst);
    if since == 0 {
        return Err("Nothing to confirm.".to_string());
    }
    let now = now_unix_ms();
    if now > PRESENCE_PROMPT_EXPIRES.load(Ordering::SeqCst) {
        close_presence_prompt(&app);
        return Err("This question has expired.".to_string());
    }
    let cfg = state.config.lock().unwrap().clone();
    let r = client::send_presence_confirm(&cfg, since, now).await;
    close_presence_prompt(&app);
    r
}

// The break lock screen fills the screen. Every switch between it and the
// normal 360x460 widget goes through apply_break_window, because overlapping
// calls broke it on macOS: leaving full screen there is a ~1 s animation, a
// resize during it is lost, and a second full-screen call during it can flip
// the window back. Arsalan, 20 Oct 2026: the break ended but the window stayed
// full screen with the normal layout. Each request supersedes older ones.
static BREAK_WINDOW_EPOCH: AtomicU64 = AtomicU64::new(0);
static BREAK_WINDOW_EXITING: AtomicBool = AtomicBool::new(false);

pub(crate) fn apply_break_window(app: &tauri::AppHandle, on_break: bool) {
    let epoch = BREAK_WINDOW_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(window) = app.get_window("main") else { return };
        let current = || BREAK_WINDOW_EPOCH.load(Ordering::SeqCst) == epoch;
        if on_break {
            let _ = window.show();
            let _ = window.unminimize();
            if !window.is_fullscreen().unwrap_or(false) && !BREAK_WINDOW_EXITING.load(Ordering::SeqCst) {
                let _ = window.set_fullscreen(true);
            }
            // Full screen, but NOT always on top: other apps (and whatever
            // they are doing in the background) stay reachable with
            // Alt+Tab / Cmd+Tab during a break.
            let _ = window.set_always_on_top(false);
            let _ = window.set_focus();
            return;
        }
        let _ = window.set_always_on_top(false);
        if !window.is_fullscreen().unwrap_or(false) && !BREAK_WINDOW_EXITING.load(Ordering::SeqCst) {
            // Already the normal widget: nothing to undo (don't move it around).
            return;
        }
        // Only one exit at a time: a second full-screen call during the
        // animation would toggle the window back in.
        if !BREAK_WINDOW_EXITING.swap(true, Ordering::SeqCst) {
            let _ = window.set_fullscreen(false);
        }
        // Wait out the exit animation before sizing the widget back.
        for _ in 0..30 {
            if !window.is_fullscreen().unwrap_or(false) { break; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
        if window.is_fullscreen().unwrap_or(false) {
            // Still full screen (the exit was swallowed): ask once more.
            let _ = window.set_fullscreen(false);
            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
        BREAK_WINDOW_EXITING.store(false, Ordering::SeqCst);
        if !current() { return; }
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize { width: 360.0, height: 460.0 }));
        let _ = window.center();
    });
}

/// The widget asks for the window it needs (it no longer drives full screen itself).
#[tauri::command]
fn sync_break_window(on_break: bool, app: tauri::AppHandle) {
    apply_break_window(&app, on_break);
}

/// A desktop notification that also works on macOS for this unsigned app.
///
/// Tauri's notification API posts through the app's own bundle, and recent
/// macOS versions silently drop those from apps that aren't signed with a
/// Developer ID (no error, nothing shown): the namaz reminder never appeared
/// on Macs (2 Nov 2026). On macOS it goes through osascript's
/// `display notification` instead, which every Mac allows (shown under
/// "Script Editor" in Notification settings). Windows keeps the native API.
pub(crate) fn show_notification(title: &str, body: &str) {
    #[cfg(target_os = "macos")]
    {
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!("display notification \"{}\" with title \"{}\"", esc(body), esc(title));
        match std::process::Command::new("/usr/bin/osascript").args(["-e", script.as_str()]).spawn() {
            Ok(mut child) => {
                // Reap it off the async runtime; osascript exits in well under a second.
                std::thread::spawn(move || { let _ = child.wait(); });
                return;
            }
            Err(e) => eprintln!("[notify] osascript failed ({e}); trying the native API"),
        }
    }
    let _ = tauri::api::notification::Notification::new("com.rethink.officetracker.desktop")
        .title(title)
        .body(body)
        .show();
}

// Namaz reminder: a small native notification at the exact minute of each
// prayer inside working hours, worked out on this laptop from the device clock
// (namaz.rs) - it needs no server and works offline. Nothing to click and
// nothing else changes: the server counts idle / a locked laptop / stepping
// out in the 15 minutes after as working. Shown during a break too (the break
// stays a break). Working hours: the 11:00-19:00 shift, and the server's last
// answer when there is one (shorter shifts, leave, a day already ended).
const SHIFT_START_MIN: i64 = 11 * 60;
const SHIFT_END_MIN: i64 = 19 * 60;

fn spawn_namaz_reminders(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut shown: std::collections::HashSet<u64> = std::collections::HashSet::new();
        loop {
            let now = now_unix_ms();
            // The next prayer not yet shown, at most 2 minutes late (after a sleep or start-up).
            let next = namaz::today(now).into_iter()
                .filter(|p| !shown.contains(&p.at_ms) && p.at_ms + 120_000 > now)
                .min_by_key(|p| p.at_ms);
            let Some(p) = next else {
                // Nothing left today: check again later (the date rolls over at midnight).
                tokio::time::sleep(Duration::from_secs(60)).await;
                continue;
            };
            if p.at_ms > now {
                // Wake on the exact minute; re-checked at least every 30 s.
                tokio::time::sleep(Duration::from_millis((p.at_ms - now).min(30_000))).await;
                continue;
            }
            shown.insert(p.at_ms);
            if shown.len() > 64 { shown.clear(); shown.insert(p.at_ms); }

            let enrolled = !app.state::<AppState>().config.lock().unwrap().token.is_empty();
            let minute = namaz::office_minutes(p.at_ms);
            let in_shift = minute >= SHIFT_START_MIN && minute < SHIFT_END_MIN;
            let server_outside = {
                let state = app.state::<AppState>();
                let resp = state.latest_response.lock().unwrap();
                resp.as_ref().and_then(|r| r.outside_working_hours)
            };
            if !enrolled || !in_shift || server_outside == Some(true) {
                continue;
            }
            let body = if p.name.starts_with("Jumu") {
                format!("{} \u{00B7} Jumu'ah Mubarak. Prayer time until 2:00 PM counts as work.", p.label)
            } else {
                format!("{} \u{00B7} Time for {}. The next {} minutes count as work, nothing to press.", p.label, p.name, namaz::WINDOW_MINUTES)
            };
            show_notification(&format!("\u{1F54C} {}", p.name), &body);
        }
    });
}

fn mark_synced() {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    LAST_SYNC_OK_AT.store(now, Ordering::SeqCst);
}

const CAPTURE_SCRIPT: &str = include_str!("../../capture-screen.ps1");

fn capture_screen_frame() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::path::PathBuf;

        let script_path = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.join("capture-screen.ps1")))
            .filter(|p| p.exists())
            .or_else(|| {
                let cwd = PathBuf::from("capture-screen.ps1");
                if cwd.exists() {
                    Some(cwd)
                } else {
                    None
                }
            })
            .unwrap_or_else(|| {
                let temp_script = std::env::temp_dir().join("ot_capture_screen.ps1");
                let _ = std::fs::write(&temp_script, CAPTURE_SCRIPT);
                temp_script
            });

        if let Ok(out) = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-NoLogo",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                script_path.to_str().unwrap_or("capture-screen.ps1"),
            ])
            .creation_flags(0x08000000)
            .output()
        {
            let frame = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if (frame.starts_with("/9j/") || frame.starts_with("iVBOR")) && frame.len() > 100 {
                return Some(frame);
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let tmp_file = std::env::temp_dir().join(format!("ot_stream_{}.jpg", std::process::id()));
        let tmp_str = tmp_file.to_str().unwrap_or("/tmp/ot_stream.jpg");
        let _ = std::process::Command::new("/usr/sbin/screencapture")
            .args(["-x", "-t", "jpg", tmp_str])
            .output();
        if tmp_file.exists() {
            if let Ok(out) = std::process::Command::new("/usr/bin/base64")
                .args(["-i", tmp_str])
                .output()
            {
                let _ = std::fs::remove_file(&tmp_file);
                let frame = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if (frame.starts_with("/9j/") || frame.starts_with("iVBOR")) && frame.len() > 100 {
                    return Some(frame);
                }
            }
            let _ = std::fs::remove_file(&tmp_file);
        }
    }

    None
}

struct AppState {
    config: Mutex<AppConfig>,
    latest_response: Mutex<Option<HeartbeatResponse>>,
    // Durable local queue for heartbeats that failed to send (backend
    // outage / no network), so a crash or restart during that outage
    // doesn't silently lose the accumulated work time -- see db.rs.
    offline_store: OfflineStore,
}

#[tauri::command]
async fn get_app_status(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let cfg = state.config.lock().unwrap().clone();
    let resp = state.latest_response.lock().unwrap().clone();
    let server_on_break = resp.as_ref().map(|r| r.today.on_break).unwrap_or(false);
    let server_break_taken = resp.as_ref().map(|r| r.today.break_already_taken).unwrap_or(false);

    // If server reports break was already taken and no break is running, reconcile local state to false
    let is_break = if server_break_taken && !server_on_break {
        IS_MANUAL_BREAK.store(false, Ordering::SeqCst);
        false
    } else {
        IS_MANUAL_BREAK.load(Ordering::SeqCst) || server_on_break
    };
    let (lock_state, _) = tracker::session::get_lock_state();
    let idle_secs = tracker::idle::get_idle_seconds();
    let prompt_since = PRESENCE_PROMPT_SINCE.load(Ordering::SeqCst);
    let presence_prompt = if prompt_since == 0 {
        serde_json::Value::Null
    } else {
        serde_json::json!({ "since": prompt_since, "expiresAt": PRESENCE_PROMPT_EXPIRES.load(Ordering::SeqCst) })
    };

    Ok(serde_json::json!({
        "enrolled": !cfg.token.is_empty(),
        "version": env!("CARGO_PKG_VERSION"),
        "employeeName": cfg.employee_name,
        "employeeRole": cfg.employee_role,
        "serverUrl": cfg.server_url,
        "isManualBreak": is_break,
        "lockState": lock_state,
        "idleSeconds": idle_secs,
        "pendingActiveSeconds": PENDING_ACTIVE_SECONDS.load(Ordering::SeqCst),
        "lastSyncAt": LAST_SYNC_OK_AT.load(Ordering::SeqCst),
        "presencePrompt": presence_prompt,
        "latest": resp,
    }))
}

#[tauri::command]
async fn enroll_device(
    server_url: String,
    code: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let cfg = client::enroll(&server_url, &code).await?;
    *state.config.lock().unwrap() = cfg.clone();
    Ok(serde_json::json!({ "success": true, "name": cfg.employee_name }))
}

/// Hidden developer option in the widget: unpair this laptop so it can be
/// paired again (e.g. its token was revoked or the record was replaced).
#[tauri::command]
async fn developer_unpair(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let cfg = state.config.lock().unwrap().clone();
    let server_revoked = tokio::time::timeout(Duration::from_secs(6), client::send_unpair(&cfg))
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false);
    let cleared = client::clear_pairing(&cfg);
    let dropped = state.offline_store.clear_all().await.unwrap_or(0);
    *state.config.lock().unwrap() = cleared;
    *state.latest_response.lock().unwrap() = None;
    IS_MANUAL_BREAK.store(false, Ordering::SeqCst);
    PENDING_ACTIVE_SECONDS.store(0, Ordering::SeqCst);
    eprintln!("[unpair] pairing cleared (server revoked: {server_revoked}, queued events dropped: {dropped})");
    Ok(serde_json::json!({ "success": true, "serverRevoked": server_revoked }))
}

#[tauri::command]
async fn set_manual_break(on_break: bool, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<bool, String> {
    let cfg = state.config.lock().unwrap().clone();
    let target = on_break;

    if !cfg.token.is_empty() {
        if let Err(err) = client::send_break(&cfg, target).await {
            let err_lower = err.to_lowercase();
            // If trying to end break, but server reports no break is currently active,
            // recover cleanly by reconciling local break flag to false
            if !target && (err_lower.contains("no break") || err_lower.contains("not_on_break")) {
                IS_MANUAL_BREAK.store(false, Ordering::SeqCst);
                LOCAL_BREAK_ENDED_AT.store(now_unix_ms(), Ordering::SeqCst);
                if let Ok(mut resp_guard) = state.latest_response.lock() {
                    if let Some(ref mut r) = *resp_guard {
                        r.today.on_break = false;
                        r.today.break_already_taken = true;
                    }
                }
                apply_break_window(&app, false);
                return Ok(false);
            }
            return Err(err);
        }
    }

    IS_MANUAL_BREAK.store(target, Ordering::SeqCst);
    if !target {
        LOCAL_BREAK_ENDED_AT.store(now_unix_ms(), Ordering::SeqCst);
    }

    if let Ok(mut resp_guard) = state.latest_response.lock() {
        if let Some(ref mut r) = *resp_guard {
            r.today.on_break = target;
            if !target {
                r.today.break_already_taken = true;
            }
        }
    }

    apply_break_window(&app, target);

    Ok(target)
}

#[tauri::command]
async fn toggle_manual_break(state: State<'_, AppState>, app: tauri::AppHandle) -> Result<bool, String> {
    let is_break = IS_MANUAL_BREAK.load(Ordering::SeqCst);
    set_manual_break(!is_break, state, app).await
}

#[tauri::command]
async fn connect_office_wifi() -> Result<(), String> {
    tracker::network::auto_connect_office_wifi();
    Ok(())
}

#[tauri::command]
async fn checkout_shift(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let cfg = state.config.lock().unwrap().clone();
    if !cfg.token.is_empty() {
        client::send_checkout(&cfg).await
    } else {
        Err("Not enrolled".to_string())
    }
}

/// "Resume shift": undoes a mistaken End shift the same day.
#[tauri::command]
async fn resume_shift(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let cfg = state.config.lock().unwrap().clone();
    if cfg.token.is_empty() {
        return Err("Not enrolled".to_string());
    }
    client::send_resume(&cfg).await
}

/// Tray "Exit". The agent can be closed -- it's the employee's machine -- but
/// the stop is put on the record first so HR sees a gap with a reason, not
/// silently missing data. It starts again at the next sign-in (autostart.rs).
/// A clean exit also means no config write is cut off half-way, which used to
/// be able to wipe the device's pairing.
fn request_exit(app: tauri::AppHandle) {
    let window = app.get_window("main");
    tauri::api::dialog::ask(
        window.as_ref(),
        "Exit WorkSync?",
        "WorkSync records your working time on this laptop. If you exit, HR will see that \
         the agent was stopped at this time, and nothing is recorded until it runs again \
         (it starts automatically the next time you sign in).\n\nExit anyway?",
        move |confirmed| {
            if !confirmed {
                return;
            }
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let cfg = app.state::<AppState>().config.lock().unwrap().clone();
                let _ = tokio::time::timeout(
                    Duration::from_secs(4),
                    client::send_agent_stopped(&cfg, "Exited from the tray menu"),
                )
                .await;
                client::save_config(&cfg);
                app.exit(0);
            });
        },
    );
}

/// Windows: the updater runs the MSI in passive mode and exits so the files can
/// be replaced, and nothing starts WorkSync again afterwards -- the agent stayed
/// closed (recording nothing) until the next sign-in. On 2026-10-05 every
/// laptop that took the 1.0.55 update stopped reporting mid-afternoon.
///
/// So before installing, a hidden, detached PowerShell waits for this process
/// to exit, then checks a few times over the next minutes and starts WorkSync
/// if it is not running. Starting it while it already runs is harmless: the
/// single-instance listener hands over to the running copy.
#[cfg(target_os = "windows")]
fn schedule_relaunch_after_update() {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    let Ok(exe) = std::env::current_exe() else { return };
    let name = exe
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "WorkSync".to_string())
        .replace('\'', "''");
    let path = exe.to_string_lossy().replace('\'', "''");
    let pid = std::process::id();
    let script = format!(
        "$ErrorActionPreference='SilentlyContinue'; Wait-Process -Id {pid} -Timeout 900; \
         foreach ($d in 15,30,60,120,240) {{ Start-Sleep -Seconds $d; \
         if (-not (Get-Process -Name '{name}')) {{ Start-Process -FilePath '{path}' }} }}"
    );
    match std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .spawn()
    {
        Ok(_) => println!("[updater] relaunch scheduled after install"),
        Err(e) => eprintln!("[updater] could not schedule relaunch: {}", e),
    }
}

/// macOS: after an update installs, a detached helper brings WorkSync back.
///
/// Tauri's app.restart() starts the program file directly, and after the
/// updater has replaced the bundle that new copy often never came up: Mac
/// users found WorkSync closed after every update and had to relaunch it.
/// Now the app quits normally and this helper - detached with nohup, so it
/// outlives the app - waits for the old process to go, opens the bundle
/// through LaunchServices (`open`, as a double-click would), then checks by
/// the executable's full path for two minutes and opens it again if it isn't
/// running. What it did goes to ~/Library/Logs/WorkSync/relaunch.log.
#[cfg(target_os = "macos")]
fn schedule_relaunch_after_update() {
    let Ok(exe) = std::env::current_exe() else { return };
    // .../WorkSync.app/Contents/MacOS/WorkSync -> .../WorkSync.app
    let Some(bundle) = exe.ancestors().nth(3).map(|p| p.to_path_buf()) else { return };
    let quote = |s: &str| format!("'{}'", s.replace('\'', r"'\''"));
    let exe_dir = format!("{}/Contents/MacOS/", bundle.to_string_lossy());
    let pid = std::process::id();
    let inner = format!(
        "i=0; while kill -0 {pid} 2>/dev/null && [ $i -lt 120 ]; do sleep 1; i=$((i+1)); done; \
         echo \"$(date) old process gone, opening {b}\"; /usr/bin/open {b}; \
         for d in 5 10 15 30 60; do sleep $d; \
           if pgrep -f {dir} >/dev/null; then echo \"$(date) running\"; exit 0; fi; \
           echo \"$(date) not running, opening again\"; /usr/bin/open {b}; \
         done",
        b = quote(&bundle.to_string_lossy()),
        dir = quote(&exe_dir),
    );
    let log_dir = std::env::var("HOME").map(|h| format!("{h}/Library/Logs/WorkSync")).unwrap_or_else(|_| "/tmp".into());
    let _ = std::fs::create_dir_all(&log_dir);
    let outer = format!(
        "nohup /bin/sh -c {inner} >> {log} 2>&1 &",
        inner = quote(&inner),
        log = quote(&format!("{log_dir}/relaunch.log")),
    );
    match std::process::Command::new("/bin/sh")
        .args(["-c", outer.as_str()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
    {
        Ok(_) => println!("[updater] relaunch helper started"),
        Err(e) => eprintln!("[updater] could not start relaunch helper: {}", e),
    }
}

/// After an installed update. macOS: the detached helper relaunches WorkSync
/// (schedule_relaunch_after_update) and this copy quits normally - not
/// app.restart(), which left Macs with WorkSync closed. Elsewhere: restart.
#[allow(unused_variables)]
async fn finish_update(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        show_notification("WorkSync updated", "WorkSync is restarting with the new version. It reopens on its own.");
        schedule_relaunch_after_update();
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        let cfg = app.state::<AppState>().config.lock().unwrap().clone();
        client::save_config(&cfg);
        app.exit(0);
    }
}

async fn check_and_install_silent(app: &tauri::AppHandle) {
    match tauri::updater::builder(app.clone()).check().await {
        Ok(update) if update.is_update_available() => {
            println!(
                "[updater] {} available (current {}); installing",
                update.latest_version(),
                update.current_version()
            );
            show_notification("WorkSync Update", &format!(
                "Updating to version {} (current {})...",
                update.latest_version(),
                update.current_version()
            ));
            #[cfg(target_os = "windows")]
            schedule_relaunch_after_update();
            match update.download_and_install().await {
                Ok(()) => {
                    println!("[updater] update installed successfully");
                    finish_update(app).await;
                }
                Err(e) => eprintln!("[updater] install failed: {}", e),
            }
        }
        Ok(_) => {}
        Err(e) => eprintln!("[updater] check failed: {}", e),
    }
}

/// The widget's "Check for updates" button (same as the tray item).
#[tauri::command]
fn check_for_updates(app: tauri::AppHandle) {
    trigger_update_check(app);
}

pub fn trigger_update_check(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        println!("[updater] manual check triggered");
        show_notification("WorkSync", "Checking for updates...");

        match tauri::updater::builder(app.clone()).check().await {
            Ok(update) if update.is_update_available() => {
                let msg = format!(
                    "Updating to version {} (current {})...",
                    update.latest_version(),
                    update.current_version()
                );
                show_notification("WorkSync", &msg);
                println!("[updater] {}", msg);
                #[cfg(target_os = "windows")]
                schedule_relaunch_after_update();
                match update.download_and_install().await {
                    Ok(()) => {
                        println!("[updater] update installed successfully");
                        finish_update(&app).await;
                    }
                    Err(e) => {
                        eprintln!("[updater] install failed: {}", e);
                        show_notification("WorkSync", &format!("Update installation failed: {}", e));
                    }
                }
            }
            Ok(_) => {
                let msg = format!("WorkSync is up to date (v{}).", env!("CARGO_PKG_VERSION"));
                show_notification("WorkSync", &msg);
                println!("[updater] up to date");
            }
            Err(e) => {
                eprintln!("[updater] check failed: {}", e);
                show_notification("WorkSync", &format!("Could not check for updates: {}", e));
            }
        }
    });
}

fn main() {
    let instance_role = single_instance::check_single_instance();
    let single_instance_listener = match instance_role {
        single_instance::InstanceRole::Primary(listener) => listener,
        single_instance::InstanceRole::Secondary => {
            // Another instance is already running and has been instructed to show window.
            return;
        }
    };

    autostart::ensure_autostart_registered();
    let initial_config = client::load_config();
    let offline_store = tauri::async_runtime::block_on(OfflineStore::init(client::offline_db_path()))
        .expect("failed to initialize local offline-event store");

    let now_date_key = chrono::Local::now().format("%Y-%m-%d").to_string();
    let initial_latest_response = if !initial_config.cached_date_key.is_empty()
        && initial_config.cached_date_key == now_date_key
        && initial_config.cached_active_seconds > 0
    {
        Some(client::HeartbeatResponse {
            status: "SUCCESS".to_string(),
            workstation_status: "ACTIVE".to_string(),
            in_office: true,
            location_verdict: Some("OFFICE".to_string()),
            app_tracking_enabled: Some(true),
            outside_working_hours: Some(false),
            live_stream_requested: Some(false),
            credit_state: None,
            live_view: None,
            today: client::SessionStats {
                date_key: initial_config.cached_date_key.clone(),
                check_in_time: None,
                active_seconds: initial_config.cached_active_seconds,
                idle_seconds: 0,
                break_seconds: 0,
                on_break: false,
                break_already_taken: false,
                break_permitted_minutes: Some(30),
                break_started_at: None,
                break_remaining_seconds: None,
                // No real backend response yet at instant-launch time (this
                // is the cached-from-last-session placeholder), so there is
                // no fresh presence figure to show until the first real
                // heartbeat replaces it.
                office_presence_minutes: None,
                office_presence_formatted: None,
                // No target until the server says (the widget shows "--"
                // rather than a guessed 7h 30m).
                shift_target_minutes: None,
                shift_progress_percent: None,
                shift_remaining_minutes: None,
                shift_remaining_formatted: None,
                ..Default::default()
            },
            policy: client::PolicySettings::default(),
            extra: serde_json::Map::new(),
        })
    } else {
        None
    };

    tauri::Builder::default()
        .manage(AppState {
            config: Mutex::new(initial_config.clone()),
            latest_response: Mutex::new(initial_latest_response),
            offline_store,
        })
        .system_tray(tray::create_tray())
        .on_system_tray_event(tray::handle_tray_event)
        .invoke_handler(tauri::generate_handler![
            get_app_status,
            enroll_device,
            developer_unpair,
            set_manual_break,
            confirm_presence,
            sync_break_window,
            toggle_manual_break,
            connect_office_wifi,
            checkout_shift,
            resume_shift,
            check_for_updates
        ])
        .setup(move |app| {
            let app_handle = app.handle();
            client::set_agent_version(app.package_info().version.to_string());
            single_instance::start_listener(single_instance_listener, app_handle.clone());
            spawn_namaz_reminders(app_handle.clone());
            // Ask for Screen Recording at launch, not first when HR opens the
            // live view (see capture::mac_permission).
            // Afterwards it re-checks every 5 minutes and reports a change, so
            // the dashboard's "Screen Recording off" clears once it's allowed.
            #[cfg(target_os = "macos")]
            {
                let app_for_perm = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    let mut reported = capture::mac_permission::ensure();
                    loop {
                        tokio::time::sleep(Duration::from_secs(300)).await;
                        let now = capture::mac_permission::granted();
                        if now != reported {
                            let cfg = app_for_perm.state::<AppState>().config.lock().unwrap().clone();
                            if client::send_live_hello(&cfg, true, capture::capture_label()).await.is_ok() {
                                reported = now;
                            }
                        }
                    }
                });
            }

            // On macOS: disable App Nap, hold idle-sleep power assertion, and show window on launch
            #[cfg(target_os = "macos")]
            {
                // Explicitly disable App Nap in user defaults for this bundle ID
                let _ = std::process::Command::new("defaults")
                    .args(["write", "com.rethink.officetracker.desktop", "NSAppSleepDisabled", "-bool", "YES"])
                    .output();

                // Prevent the system from idle-sleeping while the tracker is running (-i).
                // Screen display can still turn off to save battery, but the CPU and network
                // stay awake so heartbeats never freeze. -w <pid> ties it to this process lifetime.
                let pid = std::process::id();
                let _ = std::process::Command::new("/usr/bin/caffeinate")
                    .args(["-i", "-w", &pid.to_string()])
                    .spawn();

                if let Some(window) = app.get_window("main") {
                    let _ = window.show();
                    let _ = window.center();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            #[cfg(not(target_os = "macos"))]
            if initial_config.token.is_empty() {
                if let Some(window) = app.get_window("main") {
                    let _ = window.show();
                    let _ = window.center();
                    let _ = window.set_focus();
                }
            }

            // An already-enrolled device starts with the window hidden and only
            // a tray icon visible (see the branch above and the CloseRequested
            // handler at the bottom of this file, which hides rather than
            // closes). With no other signal, that's indistinguishable from
            // covert background monitoring. Surface a native OS notification on
            // every launch so the person at the keyboard is told monitoring has
            // started for this session, not just once at enrollment time.
            if !initial_config.token.is_empty() {
                show_notification("WorkSync", "Monitoring has started for this session. Right-click the tray icon for status and options.");
            }

            // Silent auto-update. tauri.conf.json sets updater.dialog=false and
            // windows.installMode="quiet", so this is the only trigger --
            // Tauri's own update-prompt UI is disabled by that config, and
            // nothing else calls the updater. A confirmed update is verified
            // against updater.pubkey before anything is installed (built into
            // download_and_install()), so a compromised or MITM'd download
            // can't silently replace the app -- only a release actually signed
            // with the matching private key (kept only as a GitHub Actions
            // secret, never in this repo) will be accepted.
            let app_handle_updater = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                // Boot checks: 15s (after network is stably initialized), 45s, 90s, then every 30 minutes
                let initial_delays = [15, 30, 45];
                for d in initial_delays {
                    sleep(Duration::from_secs(d)).await;
                    check_and_install_silent(&app_handle_updater).await;
                }

                loop {
                    sleep(Duration::from_secs(30 * 60)).await;
                    check_and_install_silent(&app_handle_updater).await;
                }
            });

            // Live screen view + instant break sync (live.rs): the doorbell
            // WebSocket, the stream worker it wakes, and the break-state
            // refresh it triggers when the phone starts or ends a break.
            tauri::async_runtime::spawn(live::run_doorbell(app_handle.clone()));
            tauri::async_runtime::spawn(live::run_stream_worker(app_handle.clone()));
            tauri::async_runtime::spawn(live::run_break_sync(app_handle.clone()));

            // Browser extension loopback listener (127.0.0.1:49152) + Native Windows ETW/IP-Helper collector
            tauri::async_runtime::spawn(tracker::browser_bridge::run_loopback_bridge());
            tracker::win_collector::start_native_collector();

            // Dedicated Periodic Screenshot Task (Customizable HR Interval + Self-Healing Watchdog)
            let app_handle_shots = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let mut last_shot_time = std::time::Instant::now() - Duration::from_secs(3600);

                loop {
                    sleep(Duration::from_secs(10)).await;

                    let state = app_handle_shots.state::<AppState>();
                    let cfg = state.config.lock().unwrap().clone();
                    if cfg.token.is_empty() {
                        continue;
                    }

                    let (policy_enabled, interval_mins, mode, is_out_hours) = {
                        let resp_guard = state.latest_response.lock().unwrap();
                        if let Some(ref r) = *resp_guard {
                            let p = r.policy.screenshot_policy.clone().unwrap_or_default();
                            (p.enabled, p.interval_minutes.max(1), p.mode, r.outside_working_hours.unwrap_or(false))
                        } else {
                            (false, 5, "ACTIVE_ONLY".to_string(), false)
                        }
                    };

                    if !policy_enabled || is_out_hours {
                        continue;
                    }

                    let interval_duration = Duration::from_secs((interval_mins as u64) * 60);
                    if last_shot_time.elapsed() < interval_duration {
                        continue;
                    }

                    let is_break = IS_MANUAL_BREAK.load(Ordering::SeqCst);
                    let (_lock_state, lock_duration) = tracker::session::get_lock_state();
                    let idle_secs = tracker::idle::get_idle_seconds();

                    if is_break {
                        continue;
                    }

                    if mode == "ACTIVE_ONLY" && (lock_duration > 300 || idle_secs >= 300) {
                        continue;
                    }

                    let capture_status = if lock_duration > 300 || idle_secs >= 300 {
                        "IDLE"
                    } else {
                        "ACTIVE"
                    };

                    // Watchdog & Self-Healing Frame Capture:
                    let frame_opt = tokio::task::spawn_blocking(|| {
                        capture_screen_frame()
                    }).await.unwrap_or(None);

                    if let Some(frame) = frame_opt {
                        last_shot_time = std::time::Instant::now();
                        let mut active_app_name = None;
                        let mut win_title = None;
                        if let Some((proc_name, title)) = tracker::process::get_foreground_window_info() {
                            active_app_name = Some(tracker::process::parse_active_application(&proc_name, &title));
                            win_title = Some(title);
                        }

                        let _ = client::send_screenshot(
                            &cfg,
                            &frame,
                            active_app_name.as_deref(),
                            win_title.as_deref(),
                            capture_status,
                        ).await;
                    }
                }
            });

            // Background Monitoring & Heartbeat Task
            tauri::async_runtime::spawn(async move {
                let mut sample_count = 0;
                let mut accumulated_active = 0;
                let mut accumulated_idle = 0;
                let mut app_breakdown: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
                let mut domain_breakdown: std::collections::HashMap<(String, String), DomainUsagePayload> = std::collections::HashMap::new();
                let mut accumulated_rx_bytes: u64 = 0;
                let mut accumulated_tx_bytes: u64 = 0;
                let mut latest_active_connections: u32 = 0;
                let mut latest_app: Option<String> = None;
                let mut first_run = true;
                // Real elapsed time since the previous tick, not the loop's own
                // nominal 10s sleep interval. tokio's sleep (like any timer) does
                // not advance while the OS itself is suspended, so a laptop that
                // sleeps for 20 minutes over lunch previously resumed this loop
                // with exactly one tick having passed -- crediting only 10 of
                // those ~1200 real seconds to either active or idle, silently
                // losing the rest. Every employee's workstation shows this same
                // shape of gap against the phone/Wi-Fi presence figure, which is
                // tracked independently and doesn't have this failure mode.
                let mut last_tick_at = std::time::Instant::now();

                loop {
                    let state = app_handle.state::<AppState>();
                    let cfg = state.config.lock().unwrap().clone();

                    // On app launch, query initial status immediately without waiting 60s
                    if !cfg.token.is_empty() && first_run {
                        let bssid = tracker::network::get_connected_bssid();
                        let ssid = tracker::network::get_connected_ssid();
                        let visible = tracker::network::get_visible_office_bssids();
                        let local_ip = tracker::network::get_local_ip();
                        let payload = HeartbeatPayload {
                            // A zero-delta status probe, never queued/retried -- applying
                            // "add 0 seconds" twice is a no-op, so no id is needed here.
                            event_id: None,
                            observed_at: None,
                            active_seconds: 0,
                            idle_seconds: 0,
                            lock_state: "UNLOCKED".to_string(),
                            lock_duration_seconds: 0,
                            connected_bssid: bssid,
                            connected_ssid: ssid,
                            visible_office_bssids: if visible.is_empty() { None } else { Some(visible) },
                            current_wifi_mac: None,
                            local_ip,
                            is_manual_break: false,
                            current_app: None,
                            app_breakdown: None,
                            domain_breakdown: None,
                            net_stats: None,
                        };
                        match client::send_heartbeat(&cfg, payload).await {
                            Ok(resp) => {
                                first_run = false;
                                mark_synced();
                                live::on_heartbeat(&resp);
                                *state.latest_response.lock().unwrap() = Some(resp.clone());
                                let mut cfg_to_save = cfg.clone();
                                let effective_secs = std::cmp::max(
                                    resp.today.active_seconds,
                                    resp.today.office_presence_minutes.unwrap_or(0).max(0) as u64 * 60,
                                );
                                cfg_to_save.cached_active_seconds = effective_secs;
                                cfg_to_save.cached_date_key = resp.today.date_key.clone();
                                // Only while still paired with the same token: an unpair
                                // (developer option) during this request must not be undone.
                                let still_paired = state.config.lock().unwrap().token == cfg.token;
                                if still_paired {
                                    client::save_config(&cfg_to_save);
                                    *state.config.lock().unwrap() = cfg_to_save;
                                }
                                let _ = app_handle.emit_all("heartbeat-updated", resp);
                            }
                            Err(e) => {
                                eprintln!("[main] initial heartbeat probe failed ({}), will retry on next 10s tick", e);
                            }
                        }
                    }

                    sleep(Duration::from_secs(10)).await;
                    sample_count += 1;

                    // The real gap since the last tick, not an assumed 10s. Under
                    // normal operation this IS ~10s; after a sleep/suspend/resume
                    // (or any other stall that parks this async task) it can be
                    // far larger, and that whole gap must be accounted for
                    // somewhere rather than silently discarded. Clamped so one
                    // freak stall (system asleep for hours, clock changed) can't
                    // dump an implausible multi-hour credit into a single day's
                    // total; 3600s already comfortably covers a real lunch-break
                    // sleep, and anything beyond that is capped rather than lost.
                    let now_instant = std::time::Instant::now();
                    let elapsed_secs = now_instant
                        .duration_since(last_tick_at)
                        .as_secs()
                        .clamp(1, 3600);
                    last_tick_at = now_instant;

                    if cfg.token.is_empty() {
                        continue;
                    }

                    let idle_secs = tracker::idle::get_idle_seconds();
                    // Refreshes IS_LOCKED/LOCKED_SINCE before reading them, so
                    // get_lock_state() below (and every other reader of it --
                    // the screenshot task, get_app_status) reflects real lock
                    // state instead of the permanently-UNLOCKED default this
                    // never having been called left it at.
                    tracker::session::set_screen_locked(tracker::session::poll_is_locked());
                    let (lock_state, lock_duration) = tracker::session::get_lock_state();
                    let bssid = tracker::network::get_connected_bssid();
                    let is_break = IS_MANUAL_BREAK.load(Ordering::SeqCst);

                    // "Are you there?" (see PRESENCE_PROMPT_SINCE).
                    {
                        let now_ms = now_unix_ms();
                        let outside = {
                            let resp = state.latest_response.lock().unwrap();
                            resp.as_ref().and_then(|r| r.outside_working_hours).unwrap_or(true)
                        };
                        let open_since = PRESENCE_PROMPT_SINCE.load(Ordering::SeqCst);
                        if open_since != 0 {
                            let expired = now_ms >= PRESENCE_PROMPT_EXPIRES.load(Ordering::SeqCst);
                            if !expired && !is_break && !outside && lock_state == "UNLOCKED" && idle_secs < 30 {
                                // Mouse moved or a key was pressed while the question was
                                // open: the person is back, which answers it like
                                // "Yes, I'm here" (the stretch up to now counts as worked).
                                let _ = client::send_presence_confirm(&cfg, open_since, now_ms).await;
                                close_presence_prompt(&app_handle);
                            } else if expired || is_break || outside || lock_state != "UNLOCKED" {
                                close_presence_prompt(&app_handle);
                            }
                        } else if !outside && !is_break && lock_state == "UNLOCKED" && idle_secs >= PRESENCE_ASK_AFTER_SECS {
                            let stretch_start = now_ms.saturating_sub(idle_secs * 1000);
                            let done_for = PRESENCE_PROMPT_DONE_FOR.load(Ordering::SeqCst);
                            // The same stretch (within a minute) is asked about once.
                            if stretch_start.abs_diff(done_for) > 60_000 {
                                PRESENCE_PROMPT_EXPIRES.store(now_ms + PRESENCE_ANSWER_WITHIN_MS, Ordering::SeqCst);
                                PRESENCE_PROMPT_SINCE.store(stretch_start, Ordering::SeqCst);
                                if let Some(window) = app_handle.get_window("main") {
                                    let _ = window.show();
                                    let _ = window.unminimize();
                                    let _ = window.set_always_on_top(true);
                                    let _ = window.set_focus();
                                }
                                let _ = app_handle.emit_all("presence-check", serde_json::json!({ "since": stretch_start }));
                            }
                        }
                    }

                    let app_tracking_allowed = {
                        let resp = state.latest_response.lock().unwrap();
                        resp.as_ref()
                            .and_then(|r| r.app_tracking_enabled)
                            .unwrap_or(true)
                    };

                    // Sample Native Windows GetIfTable2 interface counters & active socket counts
                    let net_delta = tracker::win_collector::sample_network_traffic_delta();
                    accumulated_rx_bytes = accumulated_rx_bytes.saturating_add(net_delta.rx_bytes);
                    accumulated_tx_bytes = accumulated_tx_bytes.saturating_add(net_delta.tx_bytes);
                    latest_active_connections = net_delta.active_connections;

                    // Track active vs idle seconds using the real elapsed time for
                    // this tick. A stall long enough to push idle_secs past the
                    // threshold (which includes a sleep/suspend gap, since
                    // GetLastInputInfo's reference clock keeps advancing through
                    // suspend) is correctly attributed to idle in full, rather
                    // than only 10 of its actual seconds.
                    if is_break || lock_duration > 300 || idle_secs >= 300 {
                        accumulated_idle += elapsed_secs;
                    } else {
                        accumulated_active += elapsed_secs;
                        if app_tracking_allowed {
                            if let Some((fg_pid, proc_name, title)) = tracker::process::get_foreground_window_details() {
                                let resolved_domain = tracker::win_collector::resolve_foreground_domain(fg_pid, &proc_name, &title);
                                let app_name = if let Some(ref dom) = resolved_domain {
                                    let entry = domain_breakdown
                                        .entry((dom.domain.clone(), dom.app_name.clone()))
                                        .or_insert_with(|| DomainUsagePayload {
                                            domain: dom.domain.clone(),
                                            app_name: dom.app_name.clone(),
                                            source: dom.source.clone(),
                                            seconds: 0,
                                            bytes_rx: 0,
                                            bytes_tx: 0,
                                            connections_count: dom.connections_count,
                                        });
                                    entry.seconds = entry.seconds.saturating_add(elapsed_secs);
                                    entry.bytes_rx = entry.bytes_rx.saturating_add(net_delta.rx_bytes);
                                    entry.bytes_tx = entry.bytes_tx.saturating_add(net_delta.tx_bytes);
                                    if dom.source == "EXTENSION" {
                                        entry.source = "EXTENSION".to_string();
                                    }
                                    entry.connections_count = entry.connections_count.max(dom.connections_count);
                                    format!("{} ({})", dom.domain, dom.app_name)
                                } else {
                                    tracker::process::parse_active_application(&proc_name, &title)
                                };
                                latest_app = Some(app_name.clone());
                                *app_breakdown.entry(app_name).or_insert(0) += elapsed_secs;
                            } else {
                                *app_breakdown.entry("Desktop Active".to_string()).or_insert(0) += elapsed_secs;
                            }
                        } else {
                            latest_app = Some("Active Workstation".to_string());
                            app_breakdown.clear();
                            domain_breakdown.clear();
                        }
                    }

                    PENDING_ACTIVE_SECONDS.store(accumulated_active, Ordering::SeqCst);

                    // Check for unapproved process anomalies (e.g. mouse jigglers / unknown apps)
                    let approved_csv = {
                        let resp = state.latest_response.lock().unwrap();
                        resp.as_ref()
                            .map(|r| r.policy.approved_work_processes.clone())
                            .unwrap_or_default()
                    };
                    if let Some((proc_name, dur)) = tracker::process::inspect_and_track_anomaly(&approved_csv) {
                        let _ = client::report_anomaly(&cfg, &proc_name, dur).await;
                    }



                    // Send a heartbeat every 60 seconds (6 samples x 10s) during
                    // working hours, and every 10 minutes outside them, when the
                    // server credits nothing anyway. Unsent seconds carry over to
                    // the next heartbeat, so nothing is lost; the in-hours window
                    // opens 15 minutes before the shift, so the first in-hours
                    // heartbeat still arrives before the shift starts.
                    let outside_hours = {
                        let resp = state.latest_response.lock().unwrap();
                        resp.as_ref().and_then(|r| r.outside_working_hours).unwrap_or(false)
                    };
                    // A new day starts fresh as soon as the server answers, so
                    // don't wait for the outside-hours cadence then: after a
                    // wake from sleep (a long gap since the last tick) send at
                    // once, and while the last answer is from an earlier day
                    // (yesterday's clock-out left the cadence at 10 minutes)
                    // send every minute. The widget shows nothing from an
                    // earlier day meanwhile.
                    let today_key = chrono::Local::now().format("%Y-%m-%d").to_string();
                    let stale_day = {
                        let resp = state.latest_response.lock().unwrap();
                        resp.as_ref().map(|r| r.today.date_key != today_key).unwrap_or(false)
                    };
                    let woke = elapsed_secs > 120;
                    let samples_per_heartbeat = if outside_hours && !stale_day { 60 } else { 6 };
                    if sample_count >= samples_per_heartbeat || woke {
                        sample_count = 0;
                        let local_ip = tracker::network::get_local_ip();
                        let ssid = tracker::network::get_connected_ssid();
                        let visible = tracker::network::get_visible_office_bssids();
                        // Generated once per interval, not per send attempt: this same
                        // id must survive a queue-then-replay round trip unchanged (see
                        // HeartbeatPayload::event_id) so a retried delivery can be
                        // recognised as a repeat rather than double-counted.
                        let domain_list: Vec<DomainUsagePayload> = domain_breakdown.values().cloned().collect();
                        let net_stats_payload = if accumulated_rx_bytes > 0 || accumulated_tx_bytes > 0 || latest_active_connections > 0 {
                            Some(NetworkStatsPayload {
                                rx_bytes: accumulated_rx_bytes,
                                tx_bytes: accumulated_tx_bytes,
                                active_connections: latest_active_connections,
                            })
                        } else {
                            None
                        };
                        let payload = HeartbeatPayload {
                            event_id: Some(format!("evt_{}", Uuid::new_v4())),
                            observed_at: Some(now_unix_ms()),
                            active_seconds: accumulated_active,
                            idle_seconds: accumulated_idle,
                            lock_state,
                            lock_duration_seconds: lock_duration,
                            connected_bssid: bssid,
                            connected_ssid: ssid,
                            visible_office_bssids: if visible.is_empty() { None } else { Some(visible.clone()) },
                            current_wifi_mac: None,
                            local_ip,
                            is_manual_break: is_break,
                            current_app: latest_app.clone(),
                            app_breakdown: if app_breakdown.is_empty() { None } else { Some(app_breakdown.clone()) },
                            domain_breakdown: if domain_list.is_empty() { None } else { Some(domain_list) },
                            net_stats: net_stats_payload,
                        };
                        let payload_for_retry = payload.clone();
                        match client::send_heartbeat(&cfg, payload).await {
                            Ok(resp) => {
                                mark_synced();
                                accumulated_active = 0;
                                accumulated_idle = 0;
                                app_breakdown.clear();
                                domain_breakdown.clear();
                                accumulated_rx_bytes = 0;
                                accumulated_tx_bytes = 0;
                                PENDING_ACTIVE_SECONDS.store(0, Ordering::SeqCst);

                                let local_is_break = IS_MANUAL_BREAK.load(Ordering::SeqCst);
                                let mut final_resp = resp.clone();

                                // A break ended here moments ago: a reply to a heartbeat sent
                                // before the end must not bring it back. Any other "on break"
                                // from the server is real -- after a restart (an update during
                                // a break) the agent starts with no break of its own and used to
                                // overwrite the server's, so the break screen vanished while the
                                // break carried on; a break started from the phone too.
                                let just_ended = now_unix_ms()
                                    .saturating_sub(LOCAL_BREAK_ENDED_AT.load(Ordering::SeqCst))
                                    < STALE_BREAK_REPLY_MS;
                                if !local_is_break && resp.today.on_break && !just_ended {
                                    IS_MANUAL_BREAK.store(true, Ordering::SeqCst);
                                    apply_break_window(&app_handle, true);
                                } else if !local_is_break {
                                    final_resp.today.on_break = false;
                                    if resp.today.break_seconds > 0 || resp.today.break_already_taken {
                                        final_resp.today.break_already_taken = true;
                                    }
                                } else {
                                    IS_MANUAL_BREAK.store(final_resp.today.on_break, Ordering::SeqCst);
                                }

                                live::on_heartbeat(&final_resp);
                                *state.latest_response.lock().unwrap() = Some(final_resp.clone());
                                let mut cfg_to_save = cfg.clone();
                                let effective_secs = std::cmp::max(
                                    final_resp.today.active_seconds,
                                    final_resp.today.office_presence_minutes.unwrap_or(0).max(0) as u64 * 60,
                                );
                                cfg_to_save.cached_active_seconds = effective_secs;
                                cfg_to_save.cached_date_key = final_resp.today.date_key.clone();
                                // Only while still paired with the same token: an unpair
                                // (developer option) during this request must not be undone.
                                let still_paired = state.config.lock().unwrap().token == cfg.token;
                                if still_paired {
                                    client::save_config(&cfg_to_save);
                                    *state.config.lock().unwrap() = cfg_to_save;
                                }
                                let _ = app_handle.emit_all("heartbeat-updated", final_resp.clone());

                                // If server determined we are outside office, but office Wi-Fi is visible in the air, auto-connect
                                if !final_resp.in_office && !visible.is_empty() {
                                    tracker::network::auto_connect_office_wifi();
                                }

                                // Backend is reachable again: opportunistically drain anything
                                // queued from a prior outage. Each queued entry carries its own
                                // observedAt timestamp (falling back to SQLite's created_at for
                                // rows queued by older agent builds) so the backend books both
                                // active seconds and presence events at the exact minute the
                                // employee actually worked, even across an internet drop or
                                // next-morning reconnect.
                                if let Ok(queued) = state.offline_store.fetch_unsynced(30).await {
                                    for evt in queued {
                                        if evt.event_type != "heartbeat" {
                                            continue;
                                        }
                                        match serde_json::from_str::<HeartbeatPayload>(&evt.payload) {
                                            Ok(mut queued_payload) => {
                                                if queued_payload.observed_at.is_none() && evt.created_at > 0 {
                                                    queued_payload.observed_at = Some(evt.created_at as u64);
                                                }
                                                match client::send_heartbeat(&cfg, queued_payload).await {
                                                    Ok(_) => {
                                                        let _ = state.offline_store.mark_synced(&evt.event_id).await;
                                                    }
                                                    Err(_) => {
                                                        let _ = state.offline_store.increment_retry(&evt.event_id).await;
                                                        break;
                                                    }
                                                }
                                            }
                                            Err(_) => {
                                                // Corrupt entry; drop it rather than retrying it forever.
                                                let _ = state.offline_store.mark_synced(&evt.event_id).await;
                                            }
                                        }
                                    }
                                }
                                let _ = state.offline_store.cleanup_synced(7 * 24 * 60 * 60 * 1000).await;
                            }
                            Err(e) => {
                                eprintln!("[tracker] Heartbeat delivery failed (internet outage?): {e}. Queuing this interval to the local offline store instead of holding it only in memory.");
                                // Durably persist this interval so a crash/restart during the
                                // outage can't silently lose it, then reset the in-memory
                                // accumulators -- the next interval starts a fresh 60s window
                                // instead of growing an ever-larger in-memory-only bucket.
                                match serde_json::to_string(&payload_for_retry) {
                                    Ok(json) => {
                                        if state.offline_store.queue_event("heartbeat", &json).await.is_ok() {
                                            accumulated_active = 0;
                                            accumulated_idle = 0;
                                            app_breakdown.clear();
                                            domain_breakdown.clear();
                                            accumulated_rx_bytes = 0;
                                            accumulated_tx_bytes = 0;
                                        }
                                        // If the disk write itself failed, keep accumulating in
                                        // memory and retry queuing next cycle rather than
                                        // dropping this interval's data outright.
                                    }
                                    Err(_) => {}
                                }
                            }
                        }
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event.event() {
                if IS_MANUAL_BREAK.load(Ordering::SeqCst) {
                    // The break screen stays open (Resume is on it), but nothing
                    // is forced on top: the person can switch to other apps.
                    api.prevent_close();
                    return;
                }
                let _ = event.window().hide();
                api.prevent_close();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
