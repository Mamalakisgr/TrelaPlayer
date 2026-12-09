use crate::models::{
    DownloadCompleteEvent, DownloadErrorEvent, DownloadProgressEvent, DownloadsInfo, LanguageOption, MovieSubject,
    StreamOption,
};
use moviebox_tui::download::{download, safe_file_stem, DownloadOutcome};
use moviebox_tui::providers::moviebox::adapt::{is_deprecation_notice_url, moviebox_play_info_json_to_releases};
use moviebox_tui::providers::moviebox::client::MovieBoxClient;
use std::collections::HashSet;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Emitter};
use tauri_plugin_shell::ShellExt;
use tokio::sync::Mutex;

// MovieBoxClient is cheap to clone (Arc-backed internals) and caching the
// one instance keeps the runtime auth token `init()` fetches instead of
// re-fetching it on every play.
static CLIENT: OnceLock<Mutex<Option<MovieBoxClient>>> = OnceLock::new();

async fn get_client() -> Result<MovieBoxClient, String> {
    let lock = CLIENT.get_or_init(|| Mutex::new(None));
    let mut guard = lock.lock().await;
    if let Some(client) = guard.as_ref() {
        return Ok(client.clone());
    }

    let client = MovieBoxClient::new();
    client
        .init()
        .await
        .map_err(|e| format!("Failed to initialize MovieBox client: {:?}", e))?;
    *guard = Some(client.clone());
    Ok(client)
}

// The search response groups subjects by tab (movies/tv/anime/...) under
// `results[].subjects[]` rather than a flat top-level array.
fn extract_subjects(search_json: &serde_json::Value) -> Vec<serde_json::Value> {
    search_json["results"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|group| group["subjects"].as_array())
        .flatten()
        .cloned()
        .collect()
}

// Both providers carry a year on their own listings — MovieBox a full
// `releaseDate` ("1994-11-19"), 4KHDHub a plain "1994" — and it's a much
// stronger disambiguator than title text alone when a title is indexed more
// than once for genuinely different shows (e.g. more than one cartoon titled
// plainly "Spider-Man" from different decades).
pub(crate) fn parse_year(date: &str) -> Option<i32> {
    date.split('-').next()?.parse().ok()
}

// +-1 tolerance covers TMDB and the provider disagreeing on which regional
// release or air date counts as "the" year.
pub(crate) fn year_close(expected: u32, actual: i32) -> bool {
    (actual - expected as i32).abs() <= 1
}

// Lower is better: 0 a year match, 1 unknown on either side, 2 a confident
// mismatch. Ranked ahead of title exactness, since an exact title match is
// common across unrelated shows sharing a name, while a year mismatch (when
// both sides actually know a year) is a strong signal of the wrong show.
pub(crate) fn year_rank(expected: Option<u32>, actual: Option<i32>) -> u8 {
    match (expected, actual) {
        (Some(e), Some(a)) if year_close(e, a) => 0,
        (Some(_), Some(_)) => 2,
        _ => 1,
    }
}

// "1080p" -> 1080. 0 when missing/unparseable, an honestly-unknown bucket
// rather than a plausible-looking wrong resolution.
pub(crate) fn quality_resolution(quality: Option<&str>) -> u64 {
    quality.and_then(|q| q.trim_end_matches('p').parse().ok()).unwrap_or(0)
}

fn subject_year(s: &serde_json::Value) -> Option<i32> {
    parse_year(s["releaseDate"].as_str()?)
}

// Title exactness is the secondary tiebreaker, bracketed dubs ("[Hindi]") last.
fn rank_subject(s: &serde_json::Value, title: &str, expected_year: Option<u32>) -> (u8, u8) {
    let title_rank = match s["title"].as_str() {
        Some(t) if t == title => 0,
        Some(t) if !t.contains('[') => 1,
        _ => 2,
    };
    (year_rank(expected_year, subject_year(s)), title_rank)
}

fn best_subject_id(subjects: &[serde_json::Value], title: &str, expected_year: Option<u32>) -> Option<String> {
    subjects
        .iter()
        .min_by_key(|s| rank_subject(s, title, expected_year))
        .and_then(|s| s["subjectId"].as_str())
        .map(|s| s.to_string())
}

// A bare-title search only returns the provider's own single page of "most
// relevant" results, which can bury — or simply omit — the right listing
// when a title has been reused across multiple decades of unrelated shows.
// E.g. searching plain "Spider-Man" on MovieBox doesn't surface the 1994
// animated series anywhere in its top results, but "Spider-Man 1994" returns
// it first. So when a year is known and the plain search has no
// year-matching candidate, this re-queries with the year appended and pools
// both result sets (deduped by id) before ranking. Shared with fourkhdhub.rs.
pub(crate) async fn search_with_year_retry<T, Fut>(
    title: &str,
    expected_year: Option<u32>,
    search: impl Fn(String) -> Fut,
    id_of: impl Fn(&T) -> Option<String>,
    year_of: impl Fn(&T) -> Option<i32>,
) -> Result<Vec<T>, String>
where
    Fut: Future<Output = Result<Vec<T>, String>>,
{
    let mut items = search(title.to_string()).await?;
    if let Some(year) = expected_year {
        if !items.iter().any(|i| year_of(i).is_some_and(|a| year_close(year, a))) {
            if let Ok(more) = search(format!("{title} {year}")).await {
                let mut seen: HashSet<String> = items.iter().filter_map(&id_of).collect();
                items.extend(more.into_iter().filter(|i| id_of(i).is_some_and(|id| seen.insert(id))));
            }
        }
    }
    Ok(items)
}

// Tries the top-ranked candidates in order until one actually has resources
// for the request; failing that, the first one that answered at all. Shared
// with fourkhdhub.rs.
pub(crate) async fn first_with_resources<R, Fut>(
    ids: impl IntoIterator<Item = String>,
    fetch: impl Fn(String) -> Fut,
) -> Option<(String, Vec<R>)>
where
    Fut: Future<Output = Result<Vec<R>, String>>,
{
    let mut fallback = None;
    for id in ids.into_iter().take(8) {
        let Ok(items) = fetch(id.clone()).await else { continue };
        if !items.is_empty() {
            return Some((id, items));
        }
        fallback.get_or_insert((id, items));
    }
    fallback
}

async fn search_candidates(client: &MovieBoxClient, title: &str, expected_year: Option<u32>) -> Result<Vec<serde_json::Value>, String> {
    search_with_year_retry(
        title,
        expected_year,
        |query| async move {
            client.search(&query, 1).await.map(|json| extract_subjects(&json)).map_err(|e| format!("Search failed: {:?}", e))
        },
        |s| s["subjectId"].as_str().map(str::to_string),
        subject_year,
    )
    .await
}

fn is_episode(item: &serde_json::Value, season: usize, episode: usize) -> bool {
    item["se"].as_u64() == Some(season as u64) && item["ep"].as_u64() == Some(episode as u64)
}

async fn find_subject_id(client: &MovieBoxClient, title: &str, expected_year: Option<u32>) -> Result<String, String> {
    let subjects = search_candidates(client, title, expected_year).await?;
    best_subject_id(&subjects, title, expected_year).ok_or_else(|| format!("No results found for \"{}\"", title))
}

// MovieBox's /resource endpoint accepts `se`/`ep` query params (what
// get_resources sends) but doesn't reliably honor them as a filter — for a
// multi-season show it silently returns the same season-1-heavy page
// regardless of which season/episode was requested. fetch_resource_page
// (no se/ep params, just plain pagination) returns the real unfiltered list,
// which does contain every season mixed together — so this pages through it
// and filters client-side for the target episode, the same way moviebox-tui's
// own interactive TUI resolves episode streams (see its Action::FetchEpisodeStreams
// handling — it does the identical page-and-filter loop, capped at 60 pages).
//
// Crucially, a single "all resolutions together" pagination stream stops as
// soon as *any* item matches the target episode — which can be a lower-
// resolution encode that just happened to be indexed earlier, hiding a
// higher-resolution copy of the same episode sitting a few pages further in.
// So each resolution tier is paged through separately (and in parallel,
// mirroring moviebox-tui's own per-resolution fetch), each stopping only
// once *it* finds the episode, instead of one shared stream stopping the
// moment anything at all matches.
async fn fetch_episode_resources(
    client: &MovieBoxClient,
    subject_id: &str,
    season: usize,
    episode: usize,
) -> Result<Vec<serde_json::Value>, String> {
    let is_movie = season == 0 && episode == 0;

    if is_movie {
        let mut items = Vec::new();
        for page in 1..=10 {
            let (page_items, pager) = client
                .fetch_resource_page(subject_id, 0, 0, 0, page)
                .await
                .map_err(|e| format!("Failed to fetch sources: {:?}", e))?;
            let has_more = pager["hasMore"].as_bool().unwrap_or(false);
            items.extend(page_items);
            if !has_more {
                break;
            }
        }
        return Ok(items);
    }

    let resolutions = client.fetch_collection_resolutions(subject_id).await.unwrap_or_else(|_| vec![1080, 720, 480, 360]);

    let tasks: Vec<_> = resolutions
        .into_iter()
        .map(|resolution| {
            let client = client.clone();
            let subject_id = subject_id.to_string();
            tokio::spawn(async move {
                let mut items = Vec::new();
                // A second (or third) encode of the same episode at this same
                // resolution — e.g. two separate uploads — can land a page
                // apart rather than sharing one page. Stopping the instant the
                // *first* match appears would silently drop the later ones, so
                // once a match streak starts this keeps paging through it and
                // only stops at the first page that breaks the streak (or when
                // there's genuinely nothing more).
                let mut found_any = false;
                for page in 1..=60 {
                    // season/episode are deliberately 0 even though the real
                    // ones are in scope. moviebox-tui 0.1.20 added them as
                    // opt-in server-side filters: resource_page_path only
                    // appends &se=&ep= when they're non-zero, so 0, 0 keeps
                    // the request URL byte-identical to 0.1.14's. Passing the
                    // real values is not a future improvement to reach for:
                    // per the comment above this function, the endpoint does
                    // not reliably honor se/ep — it returns the same
                    // season-1-heavy page regardless — which is the whole
                    // reason this pages unfiltered and matches client-side.
                    let Ok((page_items, pager)) = client.fetch_resource_page(&subject_id, 0, 0, resolution, page).await else { break };
                    let has_more = pager["hasMore"].as_bool().unwrap_or(false);
                    let found_this_page = page_items.iter().any(|item| is_episode(item, season, episode));
                    items.extend(page_items);
                    if found_this_page {
                        found_any = true;
                    } else if found_any {
                        break;
                    }
                    if !has_more {
                        break;
                    }
                }
                items
            })
        })
        .collect();

    let mut items = Vec::new();
    for task in tasks {
        items.extend(task.await.unwrap_or_default());
    }

    let mut seen = HashSet::new();
    Ok(items
        .into_iter()
        .filter(|item| is_episode(item, season, episode))
        .filter(|item| seen.insert(item["resourceId"].as_str().unwrap_or_default().to_string()))
        .collect())
}

// Long-running shows are sometimes indexed multiple times on MovieBox — e.g.
// two dead-end "House of the Dragon" listings that only have Season 1
// (one of them even `subjectType`d as a movie, which can never have
// episodes), a "House of the Dragon [Hindi] S1-S3" dub, and finally the
// plain "House of the Dragon S1-S3" listing that's the one that actually
// has season 3. Picking just the first exact-title match can land on a
// listing that's simply missing the requested episode — or, worse, on an
// alternate-language dub or an unrelated same-titled show before ever
// reaching the right listing — so this ranks candidates (year match first
// when known, then exact title, then non-dub titles, then bracketed dub
// variants like "[Hindi]" last) and tries them in that order until one
// actually has resources for season/episode.
async fn find_playable_subject(
    client: &MovieBoxClient,
    title: &str,
    season: usize,
    episode: usize,
    expected_year: Option<u32>,
) -> Result<(String, Vec<serde_json::Value>), String> {
    let mut subjects = search_candidates(client, title, expected_year).await?;
    if subjects.is_empty() {
        return Err(format!("No results found for \"{}\"", title));
    }

    // subjectType 1 is a movie — it can never satisfy a season/episode request.
    if season > 0 || episode > 0 {
        subjects.retain(|s| !matches!(s["subjectType"].as_i64(), Some(1)));
    }

    subjects.sort_by_key(|s| rank_subject(s, title, expected_year));

    // Collected: a lazy closure-backed iterator held across the awaits below
    // trips rustc's async Send check ("FnOnce is not general enough").
    let ids: Vec<String> = subjects.iter().filter_map(|s| s["subjectId"].as_str().map(str::to_string)).collect();
    first_with_resources(ids, |id| async move { fetch_episode_resources(client, &id, season, episode).await })
        .await
        .ok_or_else(|| format!("No results found for \"{}\"", title))
}

// MovieBox models each dub as its own subject (its own subjectId, own
// resource/episode list) rather than a language flag on one subject — so
// "picking a language" means switching which subject subsequent
// get_stream_options/get_subtitle_options calls target.
#[tauri::command]
pub async fn get_movie_subject(title: String, year: Option<u32>) -> Result<MovieSubject, String> {
    let client = get_client().await?;
    let subject_id = find_subject_id(&client, &title, year).await?;
    let details = client
        .get_details(&subject_id)
        .await
        .map_err(|e| format!("Failed to fetch details: {:?}", e))?;

    let dubs = details["dubs"].as_array().map(Vec::as_slice).unwrap_or_default();
    let languages = if dubs.len() > 1 {
        dubs.iter()
            .filter_map(|d| {
                Some(LanguageOption {
                    subject_id: d["subjectId"].as_str()?.to_string(),
                    name: d["lanName"].as_str().unwrap_or("Unknown").to_string(),
                })
            })
            .collect()
    } else {
        Vec::new()
    };

    Ok(MovieSubject { subject_id, languages })
}

fn format_size(bytes: u64) -> String {
    let mb = bytes as f64 / 1024.0 / 1024.0;
    if bytes == 0 {
        "Unknown size".to_string()
    } else if mb > 1024.0 {
        format!("{:.1} GB", mb / 1024.0)
    } else {
        format!("{:.0} MB", mb)
    }
}

// Every distinct resource entry offers — not just the highest resolution —
// so the GUI can let the user pick between e.g. two 1080p encodes from
// different uploaders instead of silently taking whichever one a
// resolution-only comparison happens to return first. Shared with
// fourkhdhub.rs: moviebox-tui's own releases_to_moviebox_json() converts
// 4KHDHub releases into this exact same MovieBox resource-list JSON shape,
// so one extractor covers both providers instead of two.
pub(crate) fn extract_stream_options(subject_id: &str, items: &[serde_json::Value]) -> Vec<StreamOption> {
    let mut options: Vec<StreamOption> = items
        .iter()
        .filter_map(|item| {
            Some(StreamOption {
                // MovieBox now hands out the same "update the app" clip as
                // every item's resourceLink; see play_info_options.
                resource_link: item["resourceLink"].as_str().filter(|link| !is_deprecation_notice_url(link))?.to_string(),
                resolution: item["resolution"].as_u64().unwrap_or(0),
                codec: item["codecName"].as_str().unwrap_or("unknown").to_uppercase(),
                size: format_size(item["size"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0)),
                // moviebox-tui's releases_to_moviebox_json() hardcodes
                // uploadBy to the literal string "4KHDHub" for every 4KHDHub
                // release, so two different releases at the same
                // resolution/codec are otherwise indistinguishable in the
                // GUI. Its fileName does carry the real distinguishing part
                // (the release-group tag), so prefer that for 4KHDHub items;
                // MovieBox items have no fileName and keep using uploadBy.
                uploader: item["fileName"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| item["uploadBy"].as_str())
                    .unwrap_or("Unknown")
                    .to_string(),
                subject_id: subject_id.to_string(),
                resource_id: item["resourceId"].as_str().unwrap_or("").to_string(),
                fourk_release: item.get("_fourk_release").cloned(),
                mirrors: item["sourceCount"].as_u64().unwrap_or(0) as u32,
                headers: Vec::new(),
            })
        })
        .collect();
    options.sort_by(|a, b| b.resolution.cmp(&a.resolution));
    options
}

// Since MovieBox started answering every /resource item with an "update the
// app" clip (dropped in extract_stream_options), the real stream comes from
// play-info instead — the same route moviebox-tui's own player takes: a DASH
// manifest holding every resolution, which only plays with the Referer,
// User-Agent and signed Cookie headers the crate's adapter returns with it.
// Best-effort: any failure just leaves the /resource options on their own.
async fn play_info_options(
    client: &MovieBoxClient,
    subject_id: &str,
    season: usize,
    episode: usize,
    items: &[serde_json::Value],
) -> Vec<StreamOption> {
    let Ok(json) = client.get_play_info(subject_id, season, episode).await else {
        return Vec::new();
    };
    // Subtitles are keyed by the /resource items' resourceId; asking for
    // play-info's own stream id returns none.
    let caption_resource_id = items.iter().find_map(|item| item["resourceId"].as_str()).unwrap_or_default().to_string();
    let mut seen = HashSet::new();
    moviebox_play_info_json_to_releases(&json, season, episode, client.user_agent())
        .into_iter()
        .filter_map(|release| {
            // One release per resolution, all pointing at the same manifest,
            // highest first — and mpv plays the best track from it anyway.
            let mirror = release.mirrors.into_iter().next()?;
            if !seen.insert(mirror.resolver_url.clone()) {
                return None;
            }
            Some(StreamOption {
                resource_link: mirror.resolver_url,
                resolution: quality_resolution(release.quality.as_deref()),
                codec: release.codec.unwrap_or_else(|| "unknown".to_string()).to_uppercase(),
                size: format_size(release.size_bytes.unwrap_or(0)),
                uploader: "MovieBox (adaptive)".to_string(),
                subject_id: subject_id.to_string(),
                resource_id: caption_resource_id.clone(),
                fourk_release: None,
                mirrors: 0,
                headers: mirror.headers,
            })
        })
        .collect()
}

// Best-effort: subtitles are a nice-to-have, so any failure here just means
// mpv opens without external sub tracks rather than failing playback. Each
// comes with its language name, which is what the player's subtitle menu
// shows (the URL's filename otherwise).
async fn fetch_caption_urls(client: &MovieBoxClient, subject_id: &str, resource_id: &str) -> Vec<(String, Option<String>)> {
    if resource_id.is_empty() {
        return vec![];
    }
    client
        .get_ext_captions(subject_id, resource_id)
        .await
        .ok()
        .map(|json| {
            json["extCaptions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| Some((c["url"].as_str()?.to_string(), c["lanName"].as_str().map(str::to_string))))
                .collect()
        })
        .unwrap_or_default()
}

// mpv is bundled as a Tauri sidecar (see tauri.conf.json's externalBin and
// src-tauri/binaries/) rather than located on PATH, so movie/series playback
// works standalone on a machine that never installed mpv itself — unlike
// anime (ani-cli) and its own dependency chain, which still isn't bundled.
// mpv's d3d11 video output needs d3dcompiler_43.dll — bundled as a resource
// mapped to land in the same directory as the sidecar (verified against the
// actual generated NSIS installer.nsi: both install to $INSTDIR directly),
// so Windows' normal same-directory DLL search finds it with no extra code.

// Every subtitle track gets its own --sub-file so mpv adds them all as
// external sub tracks; mpv's own `j`/`J` cycles between them, so there's no
// need for a subtitle picker in the GUI. mpv renders inside Trela's window
// (embed.rs), not a window of its own.
pub(crate) fn spawn_mpv(
    app: &AppHandle,
    url: &str,
    window_title: &str,
    sub_files: &[(String, Option<String>)],
    headers: &[(String, String)],
    start_seconds: Option<f64>,
    watch_id: String,
) -> Result<(), String> {
    let mut sidecar = app.shell().sidecar("mpv").map_err(|e| format!("Failed to resolve bundled mpv: {}", e))?;
    sidecar = sidecar.arg(format!("--force-media-title={}", window_title));
    // One -append per header: the plain list option splits on commas.
    for (name, value) in headers {
        sidecar = sidecar.arg(match name.to_ascii_lowercase().as_str() {
            "referer" => format!("--referrer={value}"),
            "user-agent" => format!("--user-agent={value}"),
            _ => format!("--http-header-fields-append={name}: {value}"),
        });
    }
    if let Some(start) = start_seconds {
        sidecar = sidecar.arg(format!("--start={start}"));
    }
    let session = crate::embed::begin(app, std::time::Duration::from_secs(20), Some(watch_id));
    sidecar = sidecar.args(session.mpv_args());
    if url.starts_with("http://") || url.starts_with("https://") {
        // mpv's default demuxer cache (150MiB forward / 50MiB back) is sized
        // for local files, not a multi-GB remote episode — that thin a
        // buffer underruns often on a real network stream, and mpv pauses
        // on underrun by default (--cache-pause), which is what actually
        // shows up as "slow"/stuttery playback. Also force caching on
        // explicitly rather than relying on mpv's own URL auto-detection.
        //
        // Separately: a total file size being small (e.g. ~1.8GB) doesn't
        // protect against a mid-stream stall — a third-party CDN/mirror
        // dropping or hanging the connection looks identical to a freeze
        // regardless of file size. mpv has no auto-reconnect by default, so
        // that stall never recovers on its own; ffmpeg's own reconnect
        // options (mpv's network demuxers run on ffmpeg) make it retry
        // instead of hanging.
        //
        // Except reconnect_at_eof for a DASH manifest (MovieBox play-info):
        // the manifest is a small file whose normal end it treats as a drop,
        // retrying until opening fails and mpv exits before showing a window.
        let is_dash = url.split('?').next().is_some_and(|path| path.ends_with(".mpd"));
        sidecar = sidecar.args([
            "--cache=yes",
            "--demuxer-max-bytes=500MiB",
            "--demuxer-max-back-bytes=150MiB",
            if is_dash {
                "--stream-lavf-o=reconnect=1,reconnect_streamed=1,reconnect_delay_max=5"
            } else {
                "--stream-lavf-o=reconnect=1,reconnect_streamed=1,reconnect_at_eof=1,reconnect_delay_max=5"
            },
        ]);
    }
    // Titled ones are added over IPC once mpv is up: --sub-file can't carry
    // a title, `sub-add` can ("auto" = add without selecting).
    for (sub, title) in sub_files {
        match title {
            Some(title) => crate::embed::on_start(&session, serde_json::json!(["sub-add", sub, "auto", title])),
            None => sidecar = sidecar.arg(format!("--sub-file={}", sub)),
        }
    }
    sidecar = sidecar.arg(url);

    let (mut rx, _child) = sidecar.spawn().map_err(|e| {
        crate::embed::abandon(app, &session);
        format!("Failed to launch mpv: {}", e)
    })?;
    // Drained so mpv never blocks on a full stdout/stderr pipe. Progress is
    // reported by the embedded player's watcher (embed.rs), not from here.
    tauri::async_runtime::spawn(async move { while rx.recv().await.is_some() {} });
    Ok(())
}

#[tauri::command]
pub async fn get_stream_options(
    title: String,
    season: u32,
    episode: u32,
    subject_id: Option<String>,
    year: Option<u32>,
) -> Result<Vec<StreamOption>, String> {
    let client = get_client().await?;
    // A caller that already resolved a specific subject (e.g. after picking
    // a language) passes it directly and is trusted as-is; otherwise resolve
    // via the season/episode-aware search so a title with multiple/partial
    // MovieBox listings doesn't land on one that's missing this episode.
    let (subject_id, items) = match subject_id {
        Some(id) => {
            let items = fetch_episode_resources(&client, &id, season as usize, episode as usize).await?;
            (id, items)
        }
        None => find_playable_subject(&client, &title, season as usize, episode as usize, year).await?,
    };

    let mut options = play_info_options(&client, &subject_id, season as usize, episode as usize, &items).await;
    options.extend(extract_stream_options(&subject_id, &items));
    if options.is_empty() {
        return Err("No playable source found for this title/episode.".to_string());
    }
    Ok(options)
}

#[tauri::command]
pub async fn play_stream(
    app: AppHandle,
    resource_link: String,
    window_title: String,
    subject_id: String,
    resource_id: String,
    headers: Option<Vec<(String, String)>>,
    start_seconds: Option<f64>,
    watch_id: String,
) -> Result<String, String> {
    let client = get_client().await?;
    let sub_files = fetch_caption_urls(&client, &subject_id, &resource_id).await;
    spawn_mpv(&app, &resource_link, &window_title, &sub_files, &headers.unwrap_or_default(), start_seconds, watch_id)?;
    Ok(format!("Playing \"{}\"", window_title))
}

// Some MovieBox resource links don't serve well as a direct stream (no Range
// support, throttled, etc.) — downloading the whole file first and playing
// the local copy is the reliable fallback moviebox-tui itself falls back to.
fn downloads_base_dir() -> PathBuf {
    dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Trela")
}

fn download_destination(title: &str, season: u32, episode: u32) -> PathBuf {
    let safe_title = safe_file_stem(title);
    let base = downloads_base_dir();
    let (target_dir, base_name) = if season == 0 && episode == 0 {
        (base.join("Movies"), safe_title.clone())
    } else {
        (
            base.join("Series").join(&safe_title).join(format!("Season {season}")),
            format!("{safe_title}_S{season:02}E{episode:02}"),
        )
    };
    let mut destination = target_dir.join(format!("{base_name}.mp4"));
    let mut counter = 2;
    while destination.exists() {
        destination = target_dir.join(format!("{base_name}_{counter}.mp4"));
        counter += 1;
    }
    destination
}

// Downloads run in the background and report progress/completion via events
// ("download-progress" / "download-complete" / "download-error") rather than
// blocking this command for the whole transfer — a movie download can run
// for minutes, and the frontend needs to stay responsive (and see progress)
// while it does. Only one download is ever in flight, so events carry no id.
#[tauri::command]
pub async fn start_download(
    app: AppHandle,
    resource_link: String,
    title: String,
    season: u32,
    episode: u32,
    window_title: String,
    subject_id: String,
    resource_id: String,
) -> Result<(), String> {
    let client = get_client().await?;
    let http_client = client.http_client().clone();
    let destination = download_destination(&title, season, episode);
    // Every subtitle the stream offers, saved next to the video as
    // "<name>.<language>.srt" — same choice as streaming, in the player's CC menu.
    let captions = fetch_caption_urls(&client, &subject_id, &resource_id).await;

    tokio::spawn(async move {
        if let Some(parent) = destination.parent() {
            if let Err(e) = tokio::fs::create_dir_all(parent).await {
                let _ = app.emit(
                    "download-error",
                    DownloadErrorEvent { message: format!("Cannot create download directory: {e}") },
                );
                return;
            }
        }

        // A failed subtitle fetch isn't fatal — the video download still proceeds without it.
        let mut sub_files: Vec<(String, Option<String>)> = Vec::new();
        for (i, (url, language)) in captions.into_iter().enumerate() {
            let tag = language.as_deref().map(safe_file_stem).filter(|t| !t.is_empty()).unwrap_or_else(|| format!("sub{}", i + 1));
            // Two captions can share a language name (e.g. two "English"
            // uploads); numbered so the second doesn't overwrite the first.
            let mut subtitle_path = destination.with_extension(format!("{tag}.srt"));
            let mut n = 2;
            while sub_files.iter().any(|(path, _)| std::path::Path::new(path) == subtitle_path) {
                subtitle_path = destination.with_extension(format!("{tag}{n}.srt"));
                n += 1;
            }
            let Ok(response) = http_client.get(&url).send().await else { continue };
            let Ok(bytes) = response.bytes().await else { continue };
            if tokio::fs::write(&subtitle_path, &bytes).await.is_ok() {
                sub_files.push((subtitle_path.to_string_lossy().into_owned(), language));
            }
        }

        let cancel = Arc::new(AtomicBool::new(false));
        let progress_app = app.clone();
        let result = download(&http_client, &resource_link, &destination, cancel, move |progress| {
            let _ = progress_app.emit(
                "download-progress",
                DownloadProgressEvent {
                    downloaded: progress.downloaded,
                    total: progress.total,
                    bytes_per_second: progress.bytes_per_second,
                },
            );
        })
        .await;

        match result {
            Ok(DownloadOutcome::Completed { .. }) => {
                let path = destination.to_string_lossy().into_owned();
                let _ = app.emit("download-complete", DownloadCompleteEvent { path: path.clone() });
                let watch_id = if season == 0 && episode == 0 { format!("movie:{title}") } else { format!("series:{title}") };
                if let Err(e) = spawn_mpv(&app, &path, &window_title, &sub_files, &[], None, watch_id) {
                    let _ = app.emit("download-error", DownloadErrorEvent { message: e });
                }
            }
            Ok(DownloadOutcome::Paused { .. }) => {
                let _ = app.emit(
                    "download-error",
                    DownloadErrorEvent { message: "Download stopped before finishing.".to_string() },
                );
            }
            Err(e) => {
                let _ = app.emit("download-error", DownloadErrorEvent { message: e.to_string() });
            }
        }
    });

    Ok(())
}

// Recursively sums file count/size under `dir` — a missing/unreadable
// directory (nothing downloaded yet) just counts as empty rather than erroring.
async fn dir_stats(dir: &std::path::Path) -> (u32, u64) {
    let mut stack = vec![dir.to_path_buf()];
    let mut count = 0u32;
    let mut bytes = 0u64;
    while let Some(current) = stack.pop() {
        let Ok(mut entries) = tokio::fs::read_dir(&current).await else { continue };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if let Ok(metadata) = entry.metadata().await {
                if metadata.is_dir() {
                    stack.push(path);
                } else {
                    count += 1;
                    bytes += metadata.len();
                }
            }
        }
    }
    (count, bytes)
}

#[tauri::command]
pub async fn get_downloads_info() -> Result<DownloadsInfo, String> {
    let (file_count, total_bytes) = dir_stats(&downloads_base_dir()).await;
    Ok(DownloadsInfo { file_count, total_bytes })
}

#[tauri::command]
pub async fn clear_downloads() -> Result<String, String> {
    let base = downloads_base_dir();
    let (file_count, total_bytes) = dir_stats(&base).await;
    if file_count == 0 {
        return Ok("No downloads to clear.".to_string());
    }
    tokio::fs::remove_dir_all(&base)
        .await
        .map_err(|e| format!("Failed to clear downloads: {}", e))?;
    Ok(format!("Cleared {} file(s), {}.", file_count, format_size(total_bytes)))
}

#[cfg(test)]
mod resource_page_path_tests {
    use moviebox_tui::providers::moviebox::resource_page_path;

    // Both fetch_resource_page call sites in this file pass 0, 0 for the
    // season/episode parameters moviebox-tui 0.1.20 added, so the request URL
    // stays exactly what 0.1.14 sent. That rests entirely on the crate
    // treating those parameters as opt-in. If a later 0.1.x makes them
    // unconditional, Trela's source selection changes at the network layer
    // while `cargo check` still passes — the same class of silent 0.x
    // breakage that made this upgrade necessary. These fail instead.
    #[test]
    fn zero_season_and_episode_omit_the_se_ep_filters() {
        assert_eq!(
            resource_page_path("abc123", 0, 0, 0, 1),
            "/wefeed-mobile-bff/subject-api/resource?subjectId=abc123&page=1&perPage=20"
        );
        assert_eq!(
            resource_page_path("abc123", 0, 0, 1080, 3),
            "/wefeed-mobile-bff/subject-api/resource?subjectId=abc123&page=3&perPage=20&resolution=1080"
        );
    }

    // Pins what we deliberately are NOT doing yet: passing the real season and
    // episode moves filtering server-side, which is a source-selection change
    // and its own ticket.
    #[test]
    fn non_zero_season_or_episode_adds_server_side_filtering() {
        let path = resource_page_path("abc123", 2, 5, 1080, 1);
        assert!(path.contains("&se=2&ep=5"), "unexpected path: {path}");
    }
}
