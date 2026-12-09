// In-app updates, the simple way: ask GitHub for the latest release, and if
// its version is newer than this build, download the installer the release
// workflow attached to it and run that. Nothing to set up on GitHub's side.

use serde::Serialize;
use tauri::{AppHandle, Emitter};

const LATEST_RELEASE: &str = "https://api.github.com/repos/Mamalakisgr/TrelaPlayer/releases/latest";

#[derive(Serialize)]
pub struct UpdateInfo {
    version: String,
    current_version: String,
}

#[derive(Serialize, Clone)]
struct UpdateProgress {
    downloaded: u64,
    total: Option<u64>,
}

struct Release {
    version: String,
    installer_name: String,
    installer_url: String,
}

// "v1.0.10" -> [1, 0, 10], so 1.0.10 sorts above 1.0.9.
fn version_parts(v: &str) -> Vec<u64> {
    v.trim_start_matches('v').split('.').map(|p| p.parse().unwrap_or(0)).collect()
}

async fn latest_release() -> Result<Release, String> {
    let json: serde_json::Value = crate::procutil::http_client()
        .get(LATEST_RELEASE)
        .header("User-Agent", "Trela") // GitHub's API rejects requests without one
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Couldn't reach GitHub: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Unexpected reply from GitHub: {e}"))?;
    let installer = json["assets"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|a| a["name"].as_str().is_some_and(|n| n.ends_with("-setup.exe")))
        .ok_or("The latest release has no installer attached yet.")?;
    Ok(Release {
        version: json["tag_name"].as_str().unwrap_or_default().trim_start_matches('v').to_string(),
        installer_name: installer["name"].as_str().unwrap_or("trela-setup.exe").to_string(),
        installer_url: installer["browser_download_url"].as_str().unwrap_or_default().to_string(),
    })
}

#[tauri::command]
pub fn get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

/// `None` when already on the newest release.
#[tauri::command]
pub async fn check_for_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    let current = app.package_info().version.to_string();
    let release = latest_release().await?;
    Ok((version_parts(&release.version) > version_parts(&current)).then(|| UpdateInfo { version: release.version, current_version: current }))
}

/// Downloads the latest installer ("update-progress" events while it does)
/// and runs it. Trela then closes; the installer updates it in place and
/// starts it again.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let release = latest_release().await?;
    let mut response = crate::procutil::http_client()
        .get(&release.installer_url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Download failed: {e}"))?;

    let path = std::env::temp_dir().join(&release.installer_name);
    let mut file = std::fs::File::create(&path).map_err(|e| format!("Couldn't save the update: {e}"))?;
    let total = response.content_length();
    let mut downloaded = 0u64;
    while let Some(chunk) = response.chunk().await.map_err(|e| format!("Download failed: {e}"))? {
        std::io::Write::write_all(&mut file, &chunk).map_err(|e| format!("Couldn't save the update: {e}"))?;
        downloaded += chunk.len() as u64;
        let _ = app.emit("update-progress", UpdateProgress { downloaded, total });
    }
    drop(file);

    // mpv.exe is one of the files the installer replaces, and Windows won't
    // let it overwrite a running one.
    crate::embed::player_stop(app.clone());

    // Same flags Tauri's own updater uses: /P passive (progress bar only, no
    // questions), /UPDATE update in place, /R start Trela again afterwards.
    std::process::Command::new(&path)
        .args(["/P", "/UPDATE", "/R"])
        .spawn()
        .map_err(|e| format!("Couldn't start the installer: {e}"))?;
    app.exit(0);
    Ok(())
}
