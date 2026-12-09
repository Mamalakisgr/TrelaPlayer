use crate::procutil::{command, find_tool, tool_path_env, ANIME_SETUP_HINT};
use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager};

fn ani_cli_path() -> String {
    // The extensionless "ani-cli" shim is a POSIX shell script and isn't
    // runnable by CreateProcess, so .cmd/.exe/.bat must come first.
    let names: &[&str] = if cfg!(target_os = "windows") {
        &["ani-cli.cmd", "ani-cli.exe", "ani-cli.bat"]
    } else {
        &["ani-cli"]
    };
    find_tool(names).unwrap_or_else(|| names[0].to_string())
}

// Every ani-cli run goes through here so it can see the tools dir and the
// bundled mpv (see tool_path_env).
fn ani_cli_command() -> Command {
    let mut cmd = command(ani_cli_path());
    cmd.env("PATH", tool_path_env());
    cmd
}

fn launch_error(action: &str, e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        ANIME_SETUP_HINT.to_string()
    } else {
        format!("Failed to {}: {}", action, e)
    }
}

// ani-cli's die() wraps its error text in ANSI color codes (via `printf
// "\033[1;31m%s\033[0m"`), which would otherwise show up as garbled escape
// sequences in the GUI.
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // Skip the ESC and the rest of the CSI sequence up to its final
            // byte (an ASCII letter) — e.g. "[2K", "[1;31m", "[0m".
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
        } else if c != '\r' {
            out.push(c);
        }
    }
    out.trim().to_string()
}

// `query`/`index` non-interactively replay a specific search result (-S
// index) against ani-cli's own search for `query`, resolved ahead of time by
// resolve_anime (anidb.rs) — trusting a blind `-S 1` on the raw AniList title
// is exactly what let mismatched/wrong episodes through for multi-season or
// ambiguous titles. `episode` is expected to already be in whatever
// numbering ani-cli's matched entry actually uses (also resolve_anime's job
// to work out — it can be global across seasons, not always 1..N).
//
// ani-cli launches mpv itself; ANI_CLI_PLAYER_FLAGS (appended to its mpv
// command line) is what makes that mpv render inside Trela's window
// (embed.rs). `async` keeps the up-to-8s wait below off the main thread,
// which has to stay free to pump the embedded video window.
#[tauri::command(async)]
pub fn watch_episode(app: AppHandle, query: &str, index: u32, episode: &str, quality: &str) -> Result<String, String> {
    let session = crate::embed::begin(&app, Duration::from_secs(90), None);
    let result = run_ani_cli(&session, query, index, episode, quality);
    if result.is_err() {
        crate::embed::abandon(&app, &session);
    }
    result
}

fn run_ani_cli(session: &crate::embed::Session, query: &str, index: u32, episode: &str, quality: &str) -> Result<String, String> {
    let index = index.to_string();
    let quality = if quality.is_empty() { "best" } else { quality };

    let mut child = ani_cli_command()
        .env("ANI_CLI_PLAYER_FLAGS", session.mpv_args().join(" "))
        // --exit-after-play: run the player in the foreground and quit
        // ani-cli as soon as it closes, instead of dropping into
        // ani-cli's own next/replay/quality terminal menu afterward.
        .args(["-S", &index, "-e", episode, "-q", quality, "--exit-after-play", query])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| launch_error("launch ani-cli", e))?;

    // ani-cli validates the search result and episode against its own
    // (different) source before it ever gets far enough to launch a player,
    // so a mismatch like "Invalid episode!" surfaces almost immediately.
    // Give it a short grace window to fail fast and report that clearly;
    // if it's still running past that, treat it as playing and let it run
    // detached for the rest of the (long) viewing session, same as before.
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    // Measured ani-cli's own fast-fail path (dependency check + search +
    // episode validation, no player launch) at a consistent ~3.8-4.0s on
    // this machine — 8s gives real margin over that before assuming success.
    let deadline = Instant::now() + Duration::from_secs(8);

    loop {
        if let Ok(Some(status)) = child.try_wait() {
            let mut text = String::new();
            if let Some(s) = stderr.as_mut() {
                let _ = s.read_to_string(&mut text);
            }
            if text.trim().is_empty() {
                if let Some(s) = stdout.as_mut() {
                    let _ = s.read_to_string(&mut text);
                }
            }
            let text = strip_ansi(&text);

            return if status.success() {
                Ok(format!("Playing episode {}...", episode))
            } else if text.contains("Invalid episode") {
                Err(format!(
                    "ani-cli couldn't find episode {episode} for \"{query}\" (search result #{index}) — it may not \
                     be out on ani-cli's source yet, or the episode numbering resolved doesn't match what's actually there."
                ))
            } else if !text.is_empty() {
                Err(text)
            } else {
                Err(format!("ani-cli exited without playing (status {})", status))
            };
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }

    // Keep reading (and discarding) ani-cli's output until it exits, rather
    // than dropping the pipes here. ani-cli prints progress the whole time it
    // resolves — 5.2+ checks several sources and takes ~20s before launching
    // mpv — and once nothing reads its output, its next line kills it
    // (broken pipe) before mpv ever starts.
    std::thread::spawn(move || {
        if let Some(mut err) = stderr {
            std::thread::spawn(move || std::io::copy(&mut err, &mut std::io::sink()));
        }
        if let Some(mut out) = stdout {
            let _ = std::io::copy(&mut out, &mut std::io::sink());
        }
        let _ = child.wait();
    });
    Ok(format!("Playing episode {}...", episode))
}

#[tauri::command]
pub fn update_ani_cli() -> Result<String, String> {
    // `ani-cli -U` self-updates: it diffs the running script against the
    // latest master and patches itself in place. It's fully non-interactive
    // (no prompts), so this is safe to block on and run straight from the UI.
    let output = ani_cli_command()
        .arg("-U")
        .output()
        .map_err(|e| launch_error("run ani-cli -U", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let text = [stdout, stderr].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
        return Err(if text.is_empty() { format!("ani-cli -U exited with status {}", output.status) } else { text });
    }

    Ok(if stdout.is_empty() { "ani-cli is up to date.".to_string() } else { stdout })
}

#[tauri::command]
pub fn get_ani_cli_version() -> Result<String, String> {
    let output = ani_cli_command()
        .arg("--version")
        .output()
        .map_err(|e| launch_error("run ani-cli", e))?;
    let text = strip_ansi(&String::from_utf8_lossy(&output.stdout));
    if text.is_empty() {
        return Err("ani-cli --version returned no output".to_string());
    }
    Ok(text)
}

// Runs scripts/setup-anime.ps1 (bundled as a resource, see tauri.conf.json),
// streaming each line it prints to the About page as an "anime-setup-log"
// event: on a machine without Git it downloads ~65 MB, too long to sit on a
// silent spinner. The full log is also the return value, so the page ends on
// the complete transcript either way.
#[tauri::command]
pub async fn setup_anime_tools(app: AppHandle) -> Result<String, String> {
    let script = app
        .path()
        .resolve("setup-anime.ps1", BaseDirectory::Resource)
        .map_err(|e| format!("Couldn't locate the bundled setup script: {}", e))?;

    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = command("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(&script)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| format!("Failed to start PowerShell: {}", e))?;

        // Lossy, line by line: PowerShell writes in the console's code page,
        // and one non-UTF-8 byte (a localized error message) must not stop
        // the read and leave the script blocked on a full pipe.
        let mut log = String::new();
        if let Some(stdout) = child.stdout.take() {
            let mut reader = BufReader::new(stdout);
            let mut buf = Vec::new();
            while reader.read_until(b'\n', &mut buf).is_ok_and(|n| n > 0) {
                let line = String::from_utf8_lossy(&buf).trim_end().to_string();
                buf.clear();
                let _ = app.emit("anime-setup-log", &line);
                log.push_str(&line);
                log.push('\n');
            }
        }
        let mut stderr = Vec::new();
        if let Some(mut s) = child.stderr.take() {
            let _ = s.read_to_end(&mut stderr);
        }
        log.push_str(&String::from_utf8_lossy(&stderr));

        let status = child.wait().map_err(|e| format!("Setup script didn't finish: {}", e))?;
        let log = log.trim().to_string();
        if status.success() {
            Ok(log)
        } else if log.is_empty() {
            Err(format!("Setup script exited with status {}", status))
        } else {
            Err(log)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

// moviebox-tui is compiled directly into this binary, not shelled out to, so
// its version isn't something a running process can query — it's baked in at
// compile time by build.rs (which reads the exact version Cargo.lock
// resolved, since Cargo.toml itself only pins a minimum).
#[tauri::command]
pub fn get_moviebox_tui_version() -> String {
    env!("MOVIEBOX_TUI_VERSION").to_string()
}
