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
    let session = crate::embed::begin(&app, Duration::from_secs(90));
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

    std::thread::spawn(move || {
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

// Unlike ani-cli, moviebox-tui isn't shelled out to at runtime — it's a Rust
// crate compiled directly into this binary (see src-tauri/Cargo.toml). A
// running process can't hot-swap its own statically-linked code, so this
// can't make Trela use a new version by itself; what it *can* do is bump
// Cargo.lock to the newest version Cargo.toml allows ("0.1.14" is a `^0.1.14`
// requirement, so any 0.1.x >= 14), same as running it by hand. Only works
// from a source checkout with cargo on PATH — there's no Cargo.toml to update
// once Trela is packaged/installed, and that failure mode is reported as a
// normal error.
//
// Plain `cargo update --package moviebox-tui` is not enough: it only lets
// moviebox-tui itself move and keeps every one of its dependencies locked, so
// a release that needs a newer dependency (0.1.30 needs zip 9 and scraper
// 0.29) is silently skipped — cargo just prints "Unchanged moviebox-tui
// v0.1.26 (available: v0.1.30)". So this asks cargo (dry run) which version is
// available, then `--precise`s to it, which also moves exactly the
// dependencies that version needs and nothing else (`--recursive` would bump
// ~170 packages, Tauri's included).
//
// Verified live against this exact dependency: 0.1.14 -> 0.1.15 removed
// `releases_to_moviebox_json`, breaking fourkhdhub.rs, despite being a
// semver-"compatible" 0.x bump. A 0.x crate cannot be trusted not to do that
// again, so this checks the new version actually compiles before reporting
// success, and restores the previous Cargo.lock if not — leaving the tree
// broken after a Settings-page button click is worse than just telling the
// user the new release needs code changes first. A byte-for-byte restore, not
// `--precise <old>`: that would put moviebox-tui back but leave the
// dependencies the new version pulled in.
#[tauri::command]
pub fn update_moviebox_tui() -> Result<String, String> {
    let cargo_exe = if cfg!(target_os = "windows") { "cargo.exe" } else { "cargo" };
    // Each cargo call relies on finding src-tauri/Cargo.toml from the current
    // directory — true when launched via `cargo tauri dev` from src-tauri
    // itself, but not guaranteed for every source-checkout launch path (a
    // desktop shortcut, an IDE run config, `tauri dev` from the repo root).
    // CARGO_MANIFEST_DIR is a compile-time constant that always points at
    // src-tauri regardless of the *running* process's cwd, so pin it
    // explicitly instead of trusting an inherited cwd.
    let manifest_dir = env!("CARGO_MANIFEST_DIR");
    // (succeeded, stderr) — cargo writes its progress and errors to stderr.
    let cargo = |args: &[&str]| -> Result<(bool, String), String> {
        let output = command(cargo_exe)
            .args(args)
            .current_dir(manifest_dir)
            .output()
            .map_err(|e| format!("Failed to run cargo (this only works from a source checkout): {}", e))?;
        Ok((output.status.success(), strip_ansi(&String::from_utf8_lossy(&output.stderr))))
    };
    let failed = |what: &str, text: String| if text.is_empty() { format!("{what} failed") } else { text };

    let (ok, plan) = cargo(&["update", "--package", "moviebox-tui", "--dry-run", "--verbose"])?;
    if !ok {
        return Err(failed("cargo update --dry-run", plan));
    }
    // Whether there's anything newer has to be read off moviebox-tui's own
    // line, not off stderr being empty: a no-op still writes "Updating
    // crates.io index" and "Locking 0 packages". That line is "Updating
    // moviebox-tui v0.1.26 -> v0.1.30" when nothing blocks it, and "Unchanged
    // moviebox-tui v0.1.26 (available: v0.1.30)" when it needs newer
    // dependencies (possibly with ", requires Rust 1.xx" inside the parens).
    let versions = plan.lines().find_map(|line| {
        let line = line.trim();
        let (old, new) = match line.strip_prefix("Updating moviebox-tui ") {
            Some(rest) => rest.split_once(" -> ")?,
            None => {
                let (old, available) = line.strip_prefix("Unchanged moviebox-tui ")?.split_once(" (available: ")?;
                (old, available.split([',', ')']).next()?)
            }
        };
        Some((old.trim().trim_start_matches('v').to_string(), new.trim().trim_start_matches('v').to_string()))
    });
    let Some((old_version, new_version)) = versions else {
        return Ok("moviebox-tui is already at the latest version Cargo.toml allows.".to_string());
    };

    let lock_path = std::path::Path::new(manifest_dir).join("Cargo.lock");
    let saved_lock = std::fs::read(&lock_path).map_err(|e| format!("Couldn't read Cargo.lock to back it up: {e}"))?;
    let (ok, update_text) = cargo(&["update", "--package", "moviebox-tui", "--precise", &new_version])?;
    if !ok {
        return Err(failed("cargo update", update_text));
    }

    // Keep cargo's output rather than reducing it to a success bit: "doesn't
    // compile" with nothing else left the user no way to see what broke, and
    // made a cargo that failed to launch indistinguishable from code that
    // genuinely doesn't build.
    let check_detail = match cargo(&["check", "--package", "trela"]) {
        Ok((true, _)) => return Ok(format!("{}\n\nRebuild and restart Trela for this to take effect.", update_text.trim())),
        Ok((false, text)) => {
            // Keep the "-->" location lines alongside the "error" headlines:
            // "this method takes 2 arguments but 1 was supplied" is close to
            // useless without the file and line it happened in, which is what
            // the first report of this actually looked like.
            let errors: Vec<&str> = text.lines().filter(|l| l.starts_with("error") || l.trim_start().starts_with("--> ")).take(12).collect();
            if errors.is_empty() {
                let tail: Vec<&str> = text.lines().rev().take(10).collect();
                tail.into_iter().rev().collect::<Vec<_>>().join("\n")
            } else {
                errors.join("\n")
            }
        }
        Err(e) => format!("cargo check could not be run: {e}"),
    };
    if std::fs::write(&lock_path, &saved_lock).is_ok() {
        Err(format!(
            "moviebox-tui {new_version} doesn't compile against Trela's current code (breaking change in a \"compatible\" 0.x release) — rolled back to {old_version}. Code changes are needed before updating further.\n\n{check_detail}"
        ))
    } else {
        Err(format!(
            "moviebox-tui {new_version} doesn't compile against Trela's current code, AND restoring the previous Cargo.lock failed too — run `git checkout src-tauri/Cargo.lock` to get back to {old_version}.\n\n{check_detail}"
        ))
    }
}
