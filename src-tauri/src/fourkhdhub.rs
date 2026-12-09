use crate::models::StreamOption;
use crate::movplayer::{
    extract_stream_options, first_with_resources, parse_year, quality_resolution, search_with_year_retry, spawn_mpv, year_rank,
};
use moviebox_tui::providers::fourkhdhub::FourKHdHubClient;
use moviebox_tui::providers::models::{CatalogItem, MediaType, Release, ResolutionIntent};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tauri::AppHandle;

// Deliberately NOT cached as a long-lived singleton (unlike MovieBoxClient,
// which is worth caching because its .init() does a real auth handshake).
// FourKHdHubClient::new() is a plain, free constructor, and a client that
// sits alive for the whole app session pools/reuses TCP connections that can
// go stale (server closes it, a router/NAT drops an idle connection) —
// reusing a stale pooled connection to hubcloud/hubdrive can fail
// consistently for the rest of that session even though the same request
// from a fresh client succeeds immediately. A fresh client per call costs
// nothing here and sidesteps that entirely.
// As of moviebox-tui 0.1.14, new() is fallible (it wasn't in 0.1.8).
fn get_client() -> Result<FourKHdHubClient, String> {
    FourKHdHubClient::new().map_err(|e| format!("Failed to create 4KHDHub client: {:?}", e))
}

// See parse_year in movplayer.rs for why the year matters.
fn item_year(item: &CatalogItem) -> Option<i32> {
    parse_year(item.year.as_deref()?)
}

fn rank_item(item: &CatalogItem, title: &str, expected_year: Option<u32>) -> (u8, u8) {
    (year_rank(expected_year, item_year(item)), if item.title == title { 0 } else { 1 })
}

fn normalize_words(s: &str) -> std::collections::HashSet<String> {
    s.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.len() > 2).map(str::to_string).collect()
}

// 4KHDHub's own search does loose fuzzy text matching and, when it has
// nothing genuinely related, still returns whatever vaguely resembles the
// query string instead of an empty list — e.g. searching "Eastbound and
// Down" returns exactly one result, "Dekin no Mogura: The Earthbound Mole",
// an unrelated Japanese series that only superficially resembles "Eastbound"
// / "Earthbound". Blindly taking that "best available" candidate is exactly
// what silently played the wrong show. This requires a candidate to share at
// least half of the query's significant words (case/punctuation-insensitive)
// before it's considered a real match at all — loose enough to survive a
// colon/subtitle difference ("Spider-Man" vs "Spider-Man: The Animated
// Series"), tight enough to reject results that just don't relate.
fn title_plausibly_matches(candidate_title: &str, query_title: &str) -> bool {
    let query_words = normalize_words(query_title);
    if query_words.is_empty() {
        return true;
    }
    let candidate_words = normalize_words(candidate_title);
    query_words.intersection(&candidate_words).count() * 2 >= query_words.len()
}

async fn search_candidates(client: &FourKHdHubClient, title: &str, expected_year: Option<u32>) -> Result<Vec<CatalogItem>, String> {
    search_with_year_retry(
        title,
        expected_year,
        |query| async move { client.search(&query).await.map_err(|e| format!("Search failed: {:?}", e)) },
        |item: &CatalogItem| Some(item.id.value.clone()),
        item_year,
    )
    .await
}

// 4KHDHub can list the same title more than once too (e.g. different shows
// sharing a name, or a listing that turns out not to actually carry the
// requested season/episode) — previously this took the first exact-title
// match (or just the first result) and gave up if it had no releases for
// the requested episode. Now it ranks candidates the same way MovieBox's
// find_playable_subject does (year first, then title) and tries them in
// that order until one actually has releases — but unlike MovieBox, a
// candidate first has to clear three gates before it's even a candidate:
// the right media type (a season/episode request can't be satisfied by a
// Movie-typed entry), a plausible title (see title_plausibly_matches), and —
// when both sides know a year — a year that isn't a confident mismatch.
// MovieBox still treats a wrong year as a soft, last-resort fallback; here
// it's a hard exclusion, because 4KHDHub's fuzzy search has already been
// seen returning a completely unrelated show as its only result rather than
// an empty list (see title_plausibly_matches), so "the best of what's left"
// isn't a safe assumption the way it is on MovieBox.
// A show's 4KHDHub item id doesn't change between episodes, but nothing
// previously remembered it — every single episode click re-ran the full
// search (a POST) plus up to 8 sequential candidate-page fetches from
// scratch, even for the show already being watched. MovieBox avoids this via
// the frontend caching subject_id and passing it back in (see
// prepareMovieboxSubject in main.js); 4KHDHub has no such parameter, so the
// equivalent cache lives here instead — same OnceLock<Mutex<..>> singleton
// shape as MovieBoxClient's cache in movplayer.rs. Self-healing: a cached id
// that no longer has the requested episode (rare — a differently-indexed
// season, or a stale id from a same-titled show) just falls through to a
// full re-resolve, same as if nothing had been cached.
static ITEM_ID_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn cache_key(title: &str, expected_year: Option<u32>) -> String {
    format!("{title}|{expected_year:?}")
}

async fn find_playable_release(
    client: &FourKHdHubClient,
    title: &str,
    season: usize,
    episode: usize,
    expected_year: Option<u32>,
) -> Result<(String, Vec<Release>), String> {
    let cache = ITEM_ID_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let key = cache_key(title, expected_year);
    let cached_id = cache.lock().unwrap().get(&key).cloned();
    if let Some(id) = cached_id {
        if let Ok(releases) = client.releases(&id, season, episode).await {
            if !releases.is_empty() {
                return Ok((id, releases));
            }
        }
    }

    let results = search_candidates(client, title, expected_year).await?;

    let wanted_type = if season > 0 || episode > 0 { MediaType::Series } else { MediaType::Movie };
    let mut ranked: Vec<&CatalogItem> = results
        .iter()
        .filter(|i| {
            i.media_type == wanted_type
                && title_plausibly_matches(&i.title, title)
                && year_rank(expected_year, item_year(i)) < 2
        })
        .collect();
    ranked.sort_by_key(|i| rank_item(i, title, expected_year));

    // Collected for the same async Send-check reason as find_playable_subject's.
    let ids: Vec<String> = ranked.into_iter().map(|i| i.id.value.clone()).collect();
    let found = first_with_resources(ids, |id| async move {
        client.releases(&id, season, episode).await.map_err(|e| format!("{:?}", e))
    })
    .await;
    if let Some((id, releases)) = &found {
        if !releases.is_empty() {
            cache.lock().unwrap().insert(key, id.clone());
        }
    }
    found.ok_or_else(|| format!("4KHDHub doesn't have a matching source for \"{}\" — try switching to MovieBox.", title))
}

// moviebox-tui 0.1.14 shipped a releases_to_moviebox_json() that converted
// 4KHDHub releases into the exact same resource-list JSON shape MovieBox's
// API returns, letting this reuse extract_stream_options from movplayer.rs
// instead of a second parallel parser. 0.1.15 deleted it (and every other
// provider's *_to_moviebox_json bridge) as part of moving the whole crate off
// JSON internally — this reproduces just the part this app still needs
// (verified against the current Release/SourceMirror struct shape, which
// 0.1.15 left unchanged) rather than following that migration itself, since
// extract_stream_options staying JSON-shaped is what lets it keep serving
// both providers from one place.
fn release_to_moviebox_json(index: usize, release: &Release) -> serde_json::Value {
    // Deliberately not release.resolution_u64() — that helper defaults an
    // unparseable/missing quality to 1080 (tuned for moviebox-tui's own DASH
    // auto-selection), which would silently mislabel a real "unknown
    // resolution" release as a plausible-looking wrong one here. This keeps
    // the old bridge function's default of 0, which sorts/groups as a
    // distinct, honestly-unknown bucket instead.
    let resolution = quality_resolution(release.quality.as_deref());
    serde_json::json!({
        "resourceId": format!("fourk-{}", index),
        "resourceLink": release.mirrors.first().map(|m| m.resolver_url.clone()),
        "title": release.filename,
        "fileName": release.filename,
        "size": release.size_bytes.map(|s| s.to_string()),
        "resolution": resolution,
        "codecName": release.codec,
        "language": release.language,
        "sourceCount": release.mirrors.len(),
        "uploadBy": "4KHDHub",
        "se": release.season.unwrap_or_default(),
        "ep": release.episode.unwrap_or_default(),
        "_fourk_release": release,
    })
}

#[tauri::command]
pub async fn get_fourk_stream_options(title: String, season: u32, episode: u32, year: Option<u32>) -> Result<Vec<StreamOption>, String> {
    let client = get_client()?;
    let (_, releases) = find_playable_release(&client, &title, season as usize, episode as usize, year).await?;

    let list: Vec<serde_json::Value> = releases.iter().enumerate().map(|(i, r)| release_to_moviebox_json(i, r)).collect();
    let options = extract_stream_options("", &list);
    if options.is_empty() {
        return Err("No playable source found for this title/episode.".to_string());
    }
    Ok(options)
}

// resolve_release swallows every per-mirror error internally and only ever
// reports the generic NoPlayableMirror, which isn't enough to tell "the
// mirror is genuinely down" apart from "something on this machine (firewall,
// antivirus, proxy) is blocking hubcloud/hubdrive specifically" — the two
// need very different fixes. This makes one plain, unrelated HTTP request
// straight to the first mirror to surface whatever the real underlying
// failure actually is (timeout, connection refused, TLS failure, DNS, or a
// real HTTP status) alongside the final error.
async fn diagnose_unreachable(url: &str) -> String {
    match reqwest::Client::new().get(url).timeout(std::time::Duration::from_secs(10)).send().await {
        Ok(resp) => format!("direct probe to {} got HTTP {} (so it's reachable — the failure is deeper inside 4KHDHub's own redirect/resolution chain)", url, resp.status()),
        Err(e) => format!("direct probe to {} failed: {} (this machine likely can't reach that host at all right now)", url, e),
    }
}

// Unlike MovieBox's resourceLink (already a direct video URL), a 4KHDHub
// release's link is a mirror/hosting page — resolve_release follows it
// (through hubcloud/hubdrive if needed) to find the real playable URL,
// which sometimes also needs specific headers to be accepted by the CDN.
//
// hubcloud.ist/hubdrive.tips are third-party file hosts, not something this
// app controls, and resolve_release doesn't retry — it tries a release's two
// mirrors once each and gives up. Those mirrors going down is common enough
// in practice that the fallback list matters: `releases` is the user's
// chosen quality first, followed by the other quality/codec options for the
// same episode, each with its own independent pair of mirrors, so one
// release's mirrors being temporarily down doesn't have to be a dead end.
#[tauri::command]
pub async fn play_fourk_stream(
    app: AppHandle,
    releases: Vec<Release>,
    window_title: String,
    start_seconds: Option<f64>,
    watch_id: String,
) -> Result<String, String> {
    if releases.is_empty() {
        return Err("No source selected".to_string());
    }

    let client = get_client()?;
    let mut last_err = String::new();
    let mut resolved = None;
    for release in &releases {
        // Playback, not Download: moviebox-tui 0.1.21 made the mirror scorer
        // intent-aware, and the two intents genuinely disagree. Playback
        // promotes streamable hosts (pixel.hubcloud., googleusercontent.com,
        // googlevideo.com) to the top rank, where the old intent-less scorer
        // ranked them 2nd and 3rd behind download-oriented mirrors. This is
        // the play command, so anything that streams beats anything that
        // merely downloads intact.
        match client.resolve_release(release, ResolutionIntent::Playback).await {
            Ok(source) => {
                resolved = Some(source);
                break;
            }
            Err(e) => last_err = format!("{:?}", e),
        }
    }
    let source = match resolved {
        Some(source) => source,
        None => {
            let diagnostic = match releases.first().and_then(|r| r.mirrors.first()) {
                Some(mirror) => diagnose_unreachable(&mirror.resolver_url).await,
                None => "no mirrors to probe".to_string(),
            };
            return Err(format!(
                "Failed to resolve a playable link ({} option(s) tried): {}. {}",
                releases.len(),
                last_err,
                diagnostic
            ));
        }
    };

    // Same launch as MovieBox's (cache sizing, reconnect, progress tracking);
    // the reconnect option matters even more here, hubcloud/hubdrive mirrors
    // being more prone to mid-stream hiccups.
    let subs: Vec<(String, Option<String>)> = source.subtitle.iter().map(|url| (url.clone(), None)).collect();
    spawn_mpv(&app, &source.url, &window_title, &subs, &source.headers, start_seconds, watch_id)?;
    Ok(format!("Playing \"{}\"", window_title))
}
