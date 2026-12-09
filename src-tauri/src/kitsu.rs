use crate::anilist::epoch_from_civil;
use crate::models::SeasonalAnime;
use crate::procutil::{http_client, json_with_retry, random_below, unix_now, urlencode};
use serde_json::Value;

// Fallback anime catalog for when AniList is down — it has been, for days at
// a time ("The AniList API has been temporarily disabled due to severe
// stability issues"), taking search, Home and Browse with it. Kitsu is free
// and keyless like AniList; Jikan, the other obvious pick, was unreachable
// when this was written. Only the anilist.rs commands that browse/search fall
// back here — recommendations and stills are AniList-graph features with no
// Kitsu equivalent, and just stay unavailable during an outage.
//
// Every item comes back with id 0: ids are AniList ids everywhere else
// (recommendations, stills), and a Kitsu id handed to those would quietly
// fetch some unrelated show once AniList is back. The frontend already skips
// both for a falsy id.
const KITSU_API: &str = "https://kitsu.app/api/edge";
const PAGE_LIMIT: u32 = 20; // Kitsu's maximum page size

// AniList's genre names, which the Browse/Spotlight genre filters pass back
// verbatim. Only two differ from Kitsu's category titles.
const GENRES: [&str; 18] = [
    "Action", "Adventure", "Comedy", "Drama", "Ecchi", "Fantasy", "Horror", "Mahou Shoujo", "Mecha", "Music",
    "Mystery", "Psychological", "Romance", "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller",
];

fn genre_from_category(title: &str) -> Option<&'static str> {
    let title = match title {
        "Science Fiction" => "Sci-Fi",
        "Magical Girl" => "Mahou Shoujo",
        other => other,
    };
    GENRES.iter().copied().find(|g| g.eq_ignore_ascii_case(title))
}

fn category_slug(genre: &str) -> String {
    match genre {
        "Sci-Fi" => "science-fiction".to_string(),
        "Mahou Shoujo" => "magical-girl".to_string(),
        other => other.to_lowercase().replace(' ', "-"),
    }
}

async fn kitsu_get(path_and_query: &str) -> Result<Value, String> {
    let client = http_client();
    let url = format!("{}{}", KITSU_API, path_and_query);
    json_with_retry("Kitsu", || client.get(&url).header("Accept", "application/vnd.api+json").send()).await
}

fn parse_date(date: &str) -> Option<i64> {
    let mut parts = date.splitn(3, '-').map(|p| p.parse::<i64>().ok());
    Some(epoch_from_civil(parts.next()??, parts.next()??, parts.next()??))
}

fn humanize_status(status: &str) -> String {
    match status {
        "current" => "Currently airing",
        "finished" => "Finished airing",
        "upcoming" | "unreleased" | "tba" => "Not yet aired",
        other => other,
    }
    .to_string()
}

fn parse_item(item: &Value, included: &[Value]) -> Option<SeasonalAnime> {
    let attrs = &item["attributes"];
    // en_jp (romaji) first: that's what AniList titles are, and Continue
    // Watching / Wishlist are keyed by title — "Attack on Titan" here and
    // "Shingeki no Kyojin" from AniList would be two entries for one show.
    let title = attrs["titles"]["en_jp"].as_str().or_else(|| attrs["canonicalTitle"].as_str())?.to_string();
    let genres = item["relationships"]["categories"]["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| included.iter().find(|i| i["type"] == "categories" && i["id"] == c["id"]))
        .filter_map(|c| c["attributes"]["title"].as_str().and_then(genre_from_category))
        .map(str::to_string)
        .collect();
    let status = attrs["status"].as_str().unwrap_or_default();
    Some(SeasonalAnime {
        id: 0,
        title,
        image_url: attrs["posterImage"]["large"]
            .as_str()
            .or_else(|| attrs["posterImage"]["original"].as_str())
            .unwrap_or_default()
            .to_string(),
        episodes: attrs["episodeCount"].as_u64(),
        // "75.97" out of 100 -> AniList-style 0-10.
        score: attrs["averageRating"].as_str().and_then(|r| r.parse::<f64>().ok()).map(|r| r.round() / 10.0),
        status: humanize_status(status),
        genres,
        synopsis: attrs["synopsis"].as_str().map(str::to_string),
        // Upcoming: count down to the premiere. Airing: filled in by
        // add_airing_progress, which needs the episode list.
        next_airing_at: if status == "current" { None } else { attrs["startDate"].as_str().and_then(parse_date) },
        next_episode: None,
    })
}

// AniList says outright which episode airs next; Kitsu only has a per-episode
// airdate, and won't filter on it. Newest airdate first (undated placeholders
// sort last), the first one already past is the latest released episode and
// anything dated above it is still to come. The /anime/{id}/episodes route
// ignores `sort`, hence the plain /episodes one.
//
// Kitsu stops updating some long runners — One Piece's airdates end at
// episode 866, in 2018 — so a "latest" episode older than a normal season
// break means the data is stale: unknown beats confidently wrong.
async fn airing_progress(kitsu_id: &str) -> Option<(u64, Option<i64>)> {
    const STALE_AFTER_SECS: i64 = 45 * 86400;
    let now = unix_now();
    let data = kitsu_get(&format!(
        "/episodes?filter%5BmediaId%5D={}&filter%5BmediaType%5D=Anime&sort=-airdate&page%5Blimit%5D={}&fields%5Bepisodes%5D=number,airdate",
        kitsu_id, PAGE_LIMIT
    ))
    .await
    .ok()?;
    let mut next_airing_at = None;
    for ep in data["data"].as_array()? {
        let Some(airs) = ep["attributes"]["airdate"].as_str().and_then(parse_date) else { break };
        if airs > now {
            next_airing_at = Some(airs);
            continue;
        }
        if now - airs > STALE_AFTER_SECS {
            return None;
        }
        return Some((ep["attributes"]["number"].as_u64()? + 1, next_airing_at));
    }
    None
}

async fn fetch_list(filters: &str) -> Result<Vec<SeasonalAnime>, String> {
    let data = kitsu_get(&format!("/anime?{}&include=categories", filters)).await?;
    let included = data["included"].as_array().cloned().unwrap_or_default();
    let mut items = Vec::new();
    let mut airing_ids = Vec::new(); // (index into items, Kitsu id)
    for item in data["data"].as_array().into_iter().flatten() {
        let Some(anime) = parse_item(item, &included) else { continue };
        if item["attributes"]["status"] == "current" {
            airing_ids.push((items.len(), item["id"].as_str().unwrap_or_default().to_string()));
        }
        items.push(anime);
    }

    // Released-episode counts for airing shows, looked up concurrently — the
    // episode grids grey out anything past next_episode - 1.
    let mut lookups = tokio::task::JoinSet::new();
    for (index, id) in airing_ids {
        lookups.spawn(async move { (index, airing_progress(&id).await) });
    }
    while let Some(Ok((index, progress))) = lookups.join_next().await {
        if let Some((next_episode, next_airing_at)) = progress {
            items[index].next_episode = Some(next_episode);
            items[index].next_airing_at = next_airing_at;
        }
    }
    Ok(items)
}

fn genre_filter(genre: Option<&str>) -> String {
    genre.map(|g| format!("&filter%5Bcategories%5D={}", category_slug(g))).unwrap_or_default()
}

pub async fn search(query: &str, limit: u32) -> Result<Vec<SeasonalAnime>, String> {
    fetch_list(&format!("filter%5Btext%5D={}&page%5Blimit%5D={}", urlencode(query), limit.min(PAGE_LIMIT))).await
}

pub async fn seasonal(year: i32, season: &str, genre: Option<&str>) -> Result<Vec<SeasonalAnime>, String> {
    fetch_list(&format!(
        "filter%5Bseason%5D={}&filter%5BseasonYear%5D={}&sort=-userCount&page%5Blimit%5D={}{}",
        season.to_lowercase(),
        year,
        PAGE_LIMIT,
        genre_filter(genre)
    ))
    .await
}

// Kitsu's own /trending endpoint returns years-old shows; what's airing now,
// by popularity, is the closer match to AniList's TRENDING_DESC.
pub async fn trending() -> Result<Vec<SeasonalAnime>, String> {
    fetch_list("filter%5Bstatus%5D=current&sort=-userCount&page%5Blimit%5D=10").await
}

// Same capped-popularity-pool idea as anilist.rs's get_random_anime.
pub async fn random(genre: Option<&str>) -> Result<Option<SeasonalAnime>, String> {
    const POOL_CAP: u64 = 500;
    let offset = random_below(POOL_CAP);
    let items = fetch_list(&format!("sort=-userCount&page%5Blimit%5D=1&page%5Boffset%5D={}{}", offset, genre_filter(genre))).await?;
    if let Some(item) = items.into_iter().next() {
        return Ok(Some(item));
    }
    // A narrow genre can have fewer than `offset` shows; start of its list instead.
    Ok(fetch_list(&format!("sort=-userCount&page%5Blimit%5D=1{}", genre_filter(genre))).await?.into_iter().next())
}

pub fn genres() -> Vec<String> {
    GENRES.iter().map(|g| g.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn genres_round_trip_through_kitsu_categories() {
        assert_eq!(category_slug("Sci-Fi"), "science-fiction");
        assert_eq!(category_slug("Slice of Life"), "slice-of-life");
        assert_eq!(genre_from_category("Science Fiction"), Some("Sci-Fi"));
        assert_eq!(genre_from_category("Magical Girl"), Some("Mahou Shoujo"));
        assert_eq!(genre_from_category("Fantasy World"), None);
    }

    #[test]
    fn parses_romaji_title_and_rating() {
        let item = serde_json::json!({
            "id": "1",
            "attributes": {
                "canonicalTitle": "Attack on Titan",
                "titles": { "en_jp": "Shingeki no Kyojin" },
                "averageRating": "84.27",
                "status": "finished",
                "episodeCount": 25,
                "startDate": "2013-04-07"
            },
            "relationships": { "categories": { "data": [{ "type": "categories", "id": "9" }] } }
        });
        let included = vec![serde_json::json!({ "type": "categories", "id": "9", "attributes": { "title": "Action" } })];
        let anime = parse_item(&item, &included).unwrap();
        assert_eq!(anime.title, "Shingeki no Kyojin");
        assert_eq!(anime.score, Some(8.4));
        assert_eq!(anime.status, "Finished airing");
        assert_eq!(anime.genres, vec!["Action".to_string()]);
        assert_eq!(anime.id, 0);
    }
}
