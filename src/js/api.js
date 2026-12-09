// withGlobalTauri (tauri.conf.json) exposes the Tauri 2 API as window.__TAURI__.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// <select> values and optional numbers arrive as strings/empty — Tauri's IPC
// won't coerce "28" -> 28 for a Rust u64/u32 itself.
const num = (v) => (v ? Number(v) : undefined);

// Download progress/completion/failure arrive as events, not an invoke()
// return value, since a download can run for minutes and the command
// returns as soon as it's started. Returns the unlisten function.
export const onEvent = (name, callback) => listen(name, (event) => callback(event.payload));

export const api = {
  // AniList-only metadata search for the command palette — not tied to
  // whatever ani-cli itself will resolve for a title (see watchEpisode).
  searchAnimeMeta: (query) => invoke('search_anime', { query }),
  getSeasonalAnime: (genre) => invoke('get_seasonal_anime', { genre: genre || undefined }),
  getSeasonalAnimeBy: (year, season, genre) => invoke('get_seasonal_anime_by', { year, season, genre: genre || undefined }),
  getTrendingAnime: () => invoke('get_trending_anime', {}),
  getRecentEpisodes: () => invoke('get_recent_episodes', {}),
  getAnimeInfo: (title) => invoke('get_anime_info', { title }),
  getRandomAnime: (genre) => invoke('get_random_anime', { genre: genre || undefined }),
  getAnimeGenres: () => invoke('get_anime_genres', {}),
  getAnimeRecommendations: (id) => invoke('get_anime_recommendations', { id }),
  // [] whenever AniList's franchise-level episode list can't be trusted
  // for this exact entry (see stills_if_complete in anilist.rs).
  getAnimeEpisodeStills: (id) => invoke('get_anime_episode_stills', { id }),
  // Verifies (at watch time only) which of ani-cli's own search results for
  // `title` is actually the right one, using AniList's known episode count
  // to disambiguate, and returns that entry's real episode numbering —
  // needed because ani-cli's source doesn't always split seasons/cours the
  // same way AniList does. See anidb.rs for why.
  resolveAnime: (title, expectedEpisodes, isReleasing) => invoke('resolve_anime', { title, expectedEpisodes: expectedEpisodes || undefined, isReleasing: !!isReleasing }),
  watchEpisode: (query, index, episode, quality) => invoke('watch_episode', { query, index, episode, quality }),
  updateAniCli: () => invoke('update_ani_cli', {}),
  getAniCliVersion: () => invoke('get_ani_cli_version', {}),
  // Streams its output as 'anime-setup-log' events while it runs.
  setupAnimeTools: () => invoke('setup_anime_tools', {}),
  updateMovieboxTui: () => invoke('update_moviebox_tui', {}),
  getMovieboxTuiVersion: () => invoke('get_moviebox_tui_version', {}),
  // page starts at 1; returns { results, has_more } so the UI can offer
  // "Load more" instead of silently capping results at one page.
  searchMovies: (query, apiKey, page) => invoke('search_movies', { query, apiKey, page: page || 1 }),
  getGenres: (mediaType, apiKey) => invoke('get_genres', { mediaType, apiKey }),
  getTrendingMoviesTv: (apiKey) => invoke('get_trending_movies_tv', { apiKey }),
  discoverMedia: (mediaType, genreId, year, apiKey, page) =>
    invoke('discover_media', { mediaType, genreId: num(genreId), year: num(year), apiKey, page: page || 1 }),
  getRandomMedia: (mediaType, genreId, apiKey) =>
    invoke('get_random_media', { mediaType, genreId: num(genreId), apiKey }),
  getRecommendations: (mediaType, tmdbId, apiKey) => invoke('get_recommendations', { mediaType, tmdbId, apiKey }),
  getTvSeasons: (tmdbId, apiKey) => invoke('get_tv_seasons', { tmdbId, apiKey }),
  getSeasonEpisodes: (tmdbId, seasonNumber, apiKey) => invoke('get_season_episodes', { tmdbId, seasonNumber, apiKey }),
  // year (TMDB's release/first-air year, when known) disambiguates a title
  // that's indexed multiple times on the same provider under different
  // years (e.g. more than one "Spider-Man" animated series) — see
  // find_playable_subject/find_playable_release in the backend.
  getStreamOptions: (title, season, episode, subjectId, year) =>
    invoke('get_stream_options', { title, season, episode, subjectId, year: num(year) }),
  playStream: (resourceLink, windowTitle, subjectId, resourceId, headers, startSeconds, watchId) =>
    invoke('play_stream', { resourceLink, windowTitle, subjectId, resourceId, headers, startSeconds: startSeconds || undefined, watchId }),
  getMovieSubject: (title, year) => invoke('get_movie_subject', { title, year: num(year) }),
  startDownload: (resourceLink, title, season, episode, windowTitle, subjectId, resourceId) =>
    invoke('start_download', { resourceLink, title, season, episode, windowTitle, subjectId, resourceId }),
  getDownloadsInfo: () => invoke('get_downloads_info', {}),
  clearDownloads: () => invoke('clear_downloads', {}),
  // Alternate source to MovieBox for movie/series playback.
  getFourkStreamOptions: (title, season, episode, year) =>
    invoke('get_fourk_stream_options', { title, season, episode, year: num(year) }),
  // releases: chosen quality first, then the other quality/codec options as
  // fallback — 4KHDHub's mirrors are third-party file hosts that go down
  // independently per-release, so the backend tries each in order.
  playFourkStream: (releases, windowTitle, startSeconds, watchId) =>
    invoke('play_fourk_stream', { releases, windowTitle, startSeconds: startSeconds || undefined, watchId }),
  // Embedded player (embed.rs): where the video slot is on screen (physical
  // pixels; null hides the video), stop, and window fullscreen.
  playerSetBounds: (bounds) => invoke('player_set_bounds', { bounds }),
  // One raw mpv IPC command for the playing session, e.g. ['seek', -10].
  playerCommand: (...args) => invoke('player_command', { args }),
  playerStop: () => invoke('player_stop', {}),
  playerSetFullscreen: (fullscreen) => invoke('player_set_fullscreen', { fullscreen }),
  // In-app updates (updater.rs). checkForUpdate resolves to null when up to
  // date; installUpdate reports 'update-progress' events, then Trela restarts.
  getAppVersion: () => invoke('get_app_version', {}),
  checkForUpdate: () => invoke('check_for_update', {}),
  installUpdate: () => invoke('install_update', {}),
  // Over the video only (the host window draws its own cursor).
  playerSetCursorHidden: (hidden) => invoke('player_set_cursor_hidden', { hidden }),
};
