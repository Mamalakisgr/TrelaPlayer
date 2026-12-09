// Plays video inside Trela's own window instead of a separate mpv window.
//
// mpv stays the player (a WebView <video> can't play the MKV/HEVC/DTS files
// 4KHDHub serves, nor MovieBox's header-signed DASH manifests), but it now
// renders into a native child window of Trela's main window via --wid. That
// child ("the host") sits on top of the WebView, and the frontend keeps it
// lined up with the video slot on the Watching page by reporting the slot's
// on-screen rect (player_set_bounds) whenever layout or scroll changes.
//
// A native window always paints over the WebView, so nothing HTML can be
// drawn on top of the video: mpv's own on-screen controller handles
// seek/pause/tracks, and the page puts its controls around the video.
//
// Each playback is a "session" identified by its mpv IPC pipe. One watcher
// task per session holds a connection to that pipe: it's how Trela learns
// mpv has started (show the host) and exited (hide it), how the page's
// control bar gets position/tracks/volume and sends seek/pause/etc.
//
// An embedded mpv window is transparent to the mouse: clicks and movement
// over the video land on the host itself (host_proc), never in mpv, and
// keyboard focus stays in the page — so all input handling is Trela's.

use crate::models::PlaybackProgressEvent;
use serde::Deserialize;
use std::cell::Cell;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, GetStockObject, SetWindowRgn, BLACK_BRUSH, RGN_AND, RGN_DIFF};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, LoadCursorW, RegisterClassW, SetCursor, SetWindowPos, ShowWindow, CS_DBLCLKS, HWND_TOP, IDC_ARROW,
    SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_MOUSEMOVE, WM_SETCURSOR, WNDCLASSW, WS_CHILD,
    WS_CLIPCHILDREN, WS_CLIPSIBLINGS,
};

// HWND is a raw pointer (not Send), so it's kept as an integer.
static HOST: AtomicIsize = AtomicIsize::new(0);
static APP: OnceLock<AppHandle> = OnceLock::new();
// Fullscreen hides the cursor along with the idle controls (player_set_cursor_hidden).
static CURSOR_HIDDEN: AtomicBool = AtomicBool::new(false);

// Mouse moves reach the page as "player-activity" (fullscreen shows the
// controls again on it), throttled, and only on a real position change:
// Windows also sends WM_MOUSEMOVE when the window under a still cursor
// changes shape — which hiding the controls itself does.
const ACTIVITY_INTERVAL: Duration = Duration::from_millis(150);
thread_local! {
    static LAST_MOUSE: Cell<(LPARAM, Option<Instant>)> = const { Cell::new((-1, None)) };
}

unsafe extern "system" fn host_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let Some(app) = APP.get() else { return DefWindowProcW(hwnd, msg, wparam, lparam) };
    match msg {
        // A double-click arrives as DOWN, UP, DBLCLK, UP: the first DOWN
        // already toggled pause, so DBLCLK toggles it back besides going
        // fullscreen — pausing stays instant instead of waiting out the
        // double-click time.
        WM_LBUTTONDOWN | WM_LBUTTONDBLCLK => {
            send_command(serde_json::json!(["cycle", "pause"]));
            if msg == WM_LBUTTONDBLCLK {
                let _ = app.emit("player-fullscreen", "toggle");
            }
            let _ = app.emit("player-activity", "click");
            0
        }
        WM_MOUSEMOVE => {
            let (last_pos, last_emit) = LAST_MOUSE.get();
            if lparam != last_pos {
                let due = last_emit.is_none_or(|t| t.elapsed() >= ACTIVITY_INTERVAL);
                LAST_MOUSE.set((lparam, if due { Some(Instant::now()) } else { last_emit }));
                if due {
                    let _ = app.emit("player-activity", "move");
                }
            }
            0
        }
        WM_SETCURSOR => {
            SetCursor(if CURSOR_HIDDEN.load(Ordering::SeqCst) { std::ptr::null_mut() } else { LoadCursorW(std::ptr::null_mut(), IDC_ARROW) });
            1
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/// A rect in the same space as Bounds, cut out of the video so page elements
/// under it (the control bar's pop-up menus) show through.
#[derive(Clone, Copy, Deserialize, PartialEq, Debug)]
pub struct Hole {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

/// Physical pixels in the main window's client area. `clip_*` is the part of
/// the slot actually visible (not scrolled out of the page's scroll area);
/// the rest of the host is cut away with a window region, as are `holes`.
#[derive(Clone, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    clip_x: i32,
    clip_y: i32,
    clip_width: i32,
    clip_height: i32,
    radius: i32,
    #[serde(default)]
    holes: Vec<Hole>,
}

struct Live {
    id: u64,
    started: bool,
    /// Lines for the session's pipe writer; set once mpv has connected.
    commands: Option<tokio::sync::mpsc::UnboundedSender<String>>,
    /// Commands queued (on_start) to run as soon as mpv connects.
    pending: Vec<String>,
}

struct State {
    bounds: Option<Bounds>,
    session: Option<Live>,
}

static STATE: Mutex<State> = Mutex::new(State { bounds: None, session: None });

/// Creates the (hidden) host window. Must run on the main thread, which owns
/// the parent window and pumps the host's messages — called from setup().
pub fn init(app: &AppHandle) -> Result<(), String> {
    let _ = APP.set(app.clone());
    let window = app.get_webview_window("main").ok_or("main window not found")?;
    let parent = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
    let class: Vec<u16> = "TrelaPlayerHost\0".encode_utf16().collect();
    unsafe {
        let instance = GetModuleHandleW(std::ptr::null());
        let mut wc: WNDCLASSW = std::mem::zeroed();
        wc.style = CS_DBLCLKS;
        wc.lpfnWndProc = Some(host_proc);
        wc.hInstance = instance;
        wc.hbrBackground = GetStockObject(BLACK_BRUSH);
        wc.lpszClassName = class.as_ptr();
        RegisterClassW(&wc);
        let hwnd = CreateWindowExW(
            0,
            class.as_ptr(),
            std::ptr::null(),
            WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
            0,
            0,
            0,
            0,
            parent,
            std::ptr::null_mut(),
            instance,
            std::ptr::null(),
        );
        if hwnd.is_null() {
            return Err("Failed to create the video host window".to_string());
        }
        HOST.store(hwnd as isize, Ordering::SeqCst);
    }
    Ok(())
}

// Only what the host should look like right now: visible only while mpv is
// actually running and the page has a slot on screen for it.
fn refresh(app: &AppHandle, state: &State) {
    let target = match &state.session {
        Some(live) if live.started => state.bounds.clone(),
        _ => None,
    };
    let _ = app.run_on_main_thread(move || unsafe { apply(target) });
}

unsafe fn apply(target: Option<Bounds>) {
    let hwnd = HOST.load(Ordering::SeqCst) as HWND;
    if hwnd.is_null() {
        return;
    }
    let Some(b) = target else {
        ShowWindow(hwnd, SW_HIDE);
        return;
    };
    // Visible part, relative to the host's own top-left.
    let left = b.clip_x.max(b.x) - b.x;
    let top = b.clip_y.max(b.y) - b.y;
    let right = (b.clip_x + b.clip_width).min(b.x + b.width) - b.x;
    let bottom = (b.clip_y + b.clip_height).min(b.y + b.height) - b.y;
    if right <= left || bottom <= top {
        ShowWindow(hwnd, SW_HIDE);
        return;
    }
    // Only the top corners follow the panel's rounding (the page's bar sits
    // right below the video): the rounded rect runs past the bottom edge.
    let region = CreateRoundRectRgn(0, 0, b.width + 1, b.height + 1 + b.radius * 2, b.radius * 2, b.radius * 2);
    let clip = CreateRectRgn(left, top, right, bottom);
    CombineRgn(region, region, clip, RGN_AND);
    DeleteObject(clip);
    for hole in &b.holes {
        let cut = CreateRectRgn(hole.x - b.x, hole.y - b.y, hole.x - b.x + hole.width, hole.y - b.y + hole.height);
        CombineRgn(region, region, cut, RGN_DIFF);
        DeleteObject(cut);
    }
    SetWindowRgn(hwnd, region, 1); // the system owns `region` from here on
    SetWindowPos(hwnd, HWND_TOP, b.x, b.y, b.width, b.height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
}

const QUIT: &str = r#"{"command":["quit"]}"#;

// Everything the page's control bar shows, forwarded as "player-state"
// events ({ name, data }) whenever mpv reports a change.
const OBSERVED: [&str; 11] = [
    "pause",
    "duration",
    "time-pos",
    "demuxer-cache-time",
    "paused-for-cache",
    "seeking",
    "volume",
    "mute",
    "speed",
    "track-list",
    "chapter-list",
];

// time-pos changes every frame; the control bar doesn't need 60 updates a
// second crossing IPC. Unthrottled while paused, so a seek made while paused
// still lands on its final position.
const POSITION_INTERVAL: Duration = Duration::from_millis(250);

pub struct Session {
    id: u64,
    pipe: String,
}

impl Session {
    /// Space-free on purpose: anime passes these through ani-cli's
    /// ANI_CLI_PLAYER_FLAGS, which the shell word-splits.
    pub fn mpv_args(&self) -> Vec<String> {
        vec![
            format!("--wid={}", HOST.load(Ordering::SeqCst)),
            format!("--input-ipc-server={}", self.pipe),
            // Black slot while the stream opens, instead of nothing.
            "--force-window=yes".to_string(),
            // The page draws the controls (seek bar, tracks, volume...).
            "--osc=no".to_string(),
        ]
    }
}

/// Starts a new playback session, quitting whatever was playing before.
/// `connect_timeout` is how long mpv may take to appear — ani-cli spends
/// several seconds scraping before it launches mpv at all. With a
/// `watch_id` (its Continue Watching entry), how far playback got is
/// reported as "playback-progress" when mpv exits.
pub fn begin(app: &AppHandle, connect_timeout: Duration, watch_id: Option<String>) -> Session {
    let id: u64 = rand::random();
    let pipe = format!(r"\\.\pipe\trela-mpv-{id:016x}");
    let previous = {
        let mut state = STATE.lock().unwrap();
        let previous = state.session.replace(Live { id, started: false, commands: None, pending: Vec::new() });
        refresh(app, &state);
        previous
    };
    // One that never started is quit by its own watcher if mpv shows up.
    if let Some(commands) = previous.and_then(|live| live.commands) {
        let _ = commands.send(QUIT.to_string());
    }
    tauri::async_runtime::spawn(watch(app.clone(), id, pipe.clone(), connect_timeout, watch_id));
    Session { id, pipe }
}

/// Queues an mpv command (e.g. ["sub-add", url, "auto", title]) to run
/// once this session's mpv has connected.
pub fn on_start(session: &Session, args: serde_json::Value) {
    let mut state = STATE.lock().unwrap();
    if let Some(live) = state.session.as_mut().filter(|live| live.id == session.id) {
        live.pending.push(serde_json::json!({ "command": args }).to_string());
    }
}

/// For a launch that failed before mpv ever started.
pub fn abandon(app: &AppHandle, session: &Session) {
    end(app, session.id);
}

// Clears the session if it's still the current one; false if a newer
// session already replaced it (whose host must then be left alone).
fn end(app: &AppHandle, id: u64) -> bool {
    let mut state = STATE.lock().unwrap();
    if state.session.as_ref().is_some_and(|live| live.id == id) {
        state.session = None;
        refresh(app, &state);
        true
    } else {
        false
    }
}

fn is_current(id: u64) -> bool {
    STATE.lock().unwrap().session.as_ref().is_some_and(|live| live.id == id)
}

async fn watch(app: AppHandle, id: u64, pipe: String, connect_timeout: Duration, watch_id: Option<String>) {
    use tokio::net::windows::named_pipe::ClientOptions;

    let deadline = Instant::now() + connect_timeout;
    let client = loop {
        match ClientOptions::new().open(&pipe) {
            Ok(client) => break client,
            // 231 == ERROR_PIPE_BUSY. Not there yet / busy: keep waiting,
            // unless the session was stopped or replaced meanwhile.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(231) => {
                if Instant::now() >= deadline || !is_current(id) {
                    end(&app, id);
                    return;
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
            Err(_) => {
                end(&app, id);
                return;
            }
        }
    };

    // One writer task owns the pipe's write half; everything else (the
    // control bar's commands, Stop, a newer session's quit) goes through
    // this channel, one JSON command per line.
    let (read_half, mut write_half) = tokio::io::split(client);
    let (commands, mut queue) = tokio::sync::mpsc::unbounded_channel::<String>();
    tauri::async_runtime::spawn(async move {
        while let Some(json) = queue.recv().await {
            if write_half.write_all(format!("{json}\n").as_bytes()).await.is_err() {
                break;
            }
        }
    });

    let pending = {
        let mut state = STATE.lock().unwrap();
        match state.session.as_mut() {
            Some(live) if live.id == id => {
                live.started = true;
                live.commands = Some(commands.clone());
                let pending = std::mem::take(&mut live.pending);
                refresh(&app, &state);
                Some(pending)
            }
            _ => None,
        }
    };
    // Stopped while ani-cli was still resolving: mpv came up anyway, and
    // would otherwise play hidden with nothing to stop it.
    let Some(pending) = pending else {
        let _ = commands.send(QUIT.to_string());
        return;
    };
    let _ = app.emit("player-started", ());

    for command in pending {
        let _ = commands.send(command);
    }
    for (i, name) in OBSERVED.iter().enumerate() {
        let _ = commands.send(serde_json::json!({ "command": ["observe_property", i + 1, name] }).to_string());
    }
    drop(commands);

    let mut paused = false;
    // For "playback-progress": the last real values, unthrottled.
    let (mut position, mut duration, mut reached_end) = (None, None, false);
    let mut last_position_emit = Instant::now() - POSITION_INTERVAL;
    let mut last_cache_emit = Instant::now() - POSITION_INTERVAL;
    let mut lines = BufReader::new(read_half).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        match event["event"].as_str() {
            Some("end-file") => reached_end |= event["reason"] == "eof",
            Some("property-change") => {
                let name = event["name"].as_str().unwrap_or_default();
                match (name, event["data"].as_f64()) {
                    ("time-pos", Some(t)) => position = Some(t),
                    ("duration", Some(d)) => duration = Some(d),
                    _ => {}
                }
                let throttle = match name {
                    "time-pos" => Some(&mut last_position_emit),
                    "demuxer-cache-time" => Some(&mut last_cache_emit),
                    _ => None,
                };
                if let Some(last) = throttle {
                    if !paused && last.elapsed() < POSITION_INTERVAL {
                        continue;
                    }
                    *last = Instant::now();
                }
                if name == "pause" {
                    paused = event["data"].as_bool().unwrap_or(false);
                }
                // A replaced session's mpv keeps reporting while it shuts
                // down (empty track list, no duration...); the page's
                // control bar belongs to the new session by then.
                if !is_current(id) {
                    continue;
                }
                let _ = app.emit("player-state", serde_json::json!({ "name": name, "data": event["data"] }));
            }
            _ => {}
        }
    }

    // Pipe closed: mpv exited (end of file, q, Stop, or replaced).
    if let Some(watch_id) = watch_id {
        let _ = app.emit(
            "playback-progress",
            PlaybackProgressEvent { watch_id, position_seconds: position, duration_seconds: duration, finished: reached_end },
        );
    }
    if end(&app, id) {
        let _ = app.emit("player-closed", ());
    }
}

fn current_commands() -> Option<tokio::sync::mpsc::UnboundedSender<String>> {
    STATE.lock().unwrap().session.as_ref().and_then(|live| live.commands.clone())
}

fn send_command(args: serde_json::Value) {
    if let Some(commands) = current_commands() {
        let _ = commands.send(serde_json::json!({ "command": args }).to_string());
    }
}

#[tauri::command]
pub fn player_set_bounds(app: AppHandle, bounds: Option<Bounds>) {
    let mut state = STATE.lock().unwrap();
    if state.bounds != bounds {
        state.bounds = bounds;
        refresh(&app, &state);
    }
}

/// One mpv IPC command for the playing session, e.g. ["seek", -10] or
/// ["set_property", "sid", 2]. A no-op when nothing is playing.
#[tauri::command]
pub fn player_command(args: Vec<serde_json::Value>) {
    send_command(serde_json::Value::Array(args));
}

#[tauri::command]
pub fn player_set_cursor_hidden(app: AppHandle, hidden: bool) {
    CURSOR_HIDDEN.store(hidden, Ordering::SeqCst);
    // Applies now rather than on the next mouse move; SetCursor only takes
    // effect while the cursor is over the host (a main-thread window).
    let _ = app.run_on_main_thread(move || unsafe {
        SetCursor(if hidden { std::ptr::null_mut() } else { LoadCursorW(std::ptr::null_mut(), IDC_ARROW) });
    });
}

#[tauri::command]
pub fn player_stop(app: AppHandle) {
    let current = STATE.lock().unwrap().session.as_ref().map(|live| (live.id, live.commands.clone()));
    match current {
        // The watcher sees mpv exit and cleans up (and saves progress).
        Some((_, Some(commands))) => {
            let _ = commands.send(QUIT.to_string());
        }
        // Not started yet: just drop it; the watcher quits mpv if it shows up.
        Some((id, None)) => {
            if end(&app, id) {
                let _ = app.emit("player-closed", ());
            }
        }
        None => {}
    }
}

#[tauri::command]
pub fn player_set_fullscreen(app: AppHandle, fullscreen: bool) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("main window not found")?;
    window.set_fullscreen(fullscreen).map_err(|e| e.to_string())
}
