import { api, onEvent } from './api.js';
import { capitalize, countdownLineHtml, debounce, renderError, escapeAttr, skeletonGrid, skeletonSpotlight, startCountdownTicker } from './dom.js';
import { animeSubParts, createSlideshow, movieSubParts, seasonalCardHtml, recentEpisodeCardHtml, movieCardHtml } from './slideshow.js';
import { getContinueWatching, saveContinueWatching, removeContinueWatching, updateContinueWatchingProgress } from './continueWatching.js';
import { watched, wishlist } from './storage.js';
import { getNotifications, unreadCount, markAllRead, clearNotifications, recordEpisodeCounts } from './notifications.js';
import { getTmdbKey, setTmdbKey } from './tmdbKey.js';

let pendingPlay = null; // { kind: 'anime' | 'movie' | 'series', ...kind-specific fields }
let detailsOrigin = 'home'; // which page's back-button the Details page should return to

const SEASONS = ['winter', 'spring', 'summer', 'fall'];

// Slideshows keyed by the .slide-nav buttons' data-target, so one click
// handler (initSlideNav) can drive all of them.
const slideshows = {};

// The Movies and Series pages share one layout, and every element id on them
// is `${prefix}-...` (movie-search-results, series-genre-filter, ...).
// mediaType is TMDB's name for the catalog; prefix also doubles as the
// Continue Watching/Wishlist `kind` and id prefix.
const MEDIA_TABS = {
  movie: { prefix: 'movie', mediaType: 'movie', onSelect: (item) => selectMovie(item) },
  tv: { prefix: 'series', mediaType: 'tv', onSelect: (item) => selectSeries(item) },
};

// A static grid of poster cards (createSlideshow is the paged version).
function renderPosterGrid(el, items, cardHtml, onSelect) {
  el.innerHTML = items.map((item, i) => `<div class="poster-card" data-index="${i}" tabindex="0" role="button">${cardHtml(item)}</div>`).join('');
  el.querySelectorAll('.poster-card').forEach((card) => {
    card.addEventListener('click', () => onSelect(items[Number(card.dataset.index)]));
  });
}

// ---------- View switching ----------

function showView(view) {
  // The video only lives on the Watching page — leaving it stops playback
  // (mpv saves the position on quit, so Continue Watching still resumes).
  if (view !== 'watching') {
    api.playerStop().catch(() => {});
    autoplayPending = false;
  }
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  const el = document.querySelector(`#view-${view}`);
  if (el) el.classList.remove('hidden');
  if (view === 'home') {
    renderContinueWatching();
    renderMyList();
    loadHeroContent();
    loadHomeSeasonal();
  }
}

function switchView(view) {
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
  const navBtn = document.querySelector(`.nav-item[data-view="${view}"]`);
  if (navBtn) navBtn.classList.add('active');
  showView(view);

  if (view === 'browse') loadBrowse();
  if (view === 'movies') loadMediaTab(MEDIA_TABS.movie);
  if (view === 'series') loadMediaTab(MEDIA_TABS.tv);
}

// ---------- Home: hero, continue watching, airing this season ----------

// Shared by the hero Resume button and the Continue Watching list — jumps
// straight to the Watching page for whatever kind of entry was saved.
// Missing `kind` (entries saved before movies/series were supported) is
// treated as 'anime' so old localStorage data still resumes correctly.
// mpv writes a resume position whenever it quits — including quitting during
// the credits — so a finished item ends up stored at (or a hair under) its
// full duration. Handing that back as --start opens mpv at EOF and it exits
// instantly, which reads as the player refusing to reopen the episode at all.
// Anything inside the tail counts as finished and starts over instead.
// Deliberately applied on read rather than on save, so entries already stored
// that way are fixed without needing a migration.
const RESUME_TAIL_SECONDS = 15;
function resumeTailFor(durationSeconds) {
  return Math.max(RESUME_TAIL_SECONDS, durationSeconds * 0.02);
}
function resumePositionFor(entry) {
  const pos = entry.positionSeconds;
  const dur = entry.durationSeconds;
  if (pos == null || !dur) return undefined;
  return pos >= dur - resumeTailFor(dur) ? undefined : pos;
}

// Opens a saved entry's (Continue Watching / Wishlist) own Details page —
// built from just what the entry stored; selectAnime enriches a bare title
// itself, and Back from there returns Home.
function openEntryDetails(entry) {
  detailsOrigin = 'home';
  if (entry.kind === 'movie') selectMovie(entry);
  else if (entry.kind === 'series') selectSeries(entry);
  else selectAnime(entry);
}

function resumeContinueWatching(entry) {
  detailsOrigin = 'home';
  const kind = entry.kind || 'anime';
  // Resuming from Home skips the kind's own Details page, so its container is
  // either empty or (worse) still showing whatever different title was last
  // browsed there this session — the "← Title" crumb has to build that page
  // for this entry rather than just showing it. anime/series get this
  // threaded through as backOverride so it survives every subsequent
  // Next/Prev Episode click too (each one re-runs select*ToWatch, which used
  // to silently reset Back to Details/Series Details).
  const openDetails = () => openEntryDetails({ ...entry, kind });
  const backOverride = { target: openDetails, label: entry.title };
  if (kind === 'movie') {
    selectMovieToWatch({ title: entry.title, year: entry.year, image_url: entry.image_url }, resumePositionFor(entry), backOverride);
  } else if (kind === 'series') {
    selectSeriesEpisodeToWatch(
      { title: entry.title, year: entry.year, tmdb_id: entry.tmdb_id, image_url: entry.image_url },
      entry.season,
      entry.episode,
      undefined,
      backOverride,
      resumePositionFor(entry)
    );
  } else {
    selectEpisode({ title: entry.title, status: entry.status, image_url: entry.image_url }, entry.episode, entry.quality, undefined, backOverride);
  }
}

function continueWatchingSubtitle(entry) {
  const kind = entry.kind || 'anime';
  if (kind === 'movie') return 'Movie';
  if (kind === 'series') return `Season ${entry.season} · Episode ${entry.episode}`;
  return `Episode ${entry.episode}`;
}

// Renders a hero-meta line as dot-separated pieces (".hero-meta .dot-sep" in
// styles.css) instead of one "a · b · c" text node, so each piece is its own
// flex item and the separator can be styled/spaced independently of the text.
function metaPartsHtml(parts) {
  return parts
    .filter(Boolean)
    .map((p) => `<span>${escapeAttr(p)}</span>`)
    .join('<span class="dot-sep"></span>');
}

function renderMetaParts(elId, parts) {
  document.getElementById(elId).innerHTML = metaPartsHtml(parts);
}

function renderHeroBasics(tagLabel, item, metaParts) {
  document.getElementById('hero-backdrop').style.backgroundImage = item.image_url ? `url("${item.image_url}")` : '';
  document.getElementById('hero-tag-label').textContent = tagLabel;
  document.getElementById('hero-title').textContent = item.title;
  renderMetaParts('hero-meta', metaParts);
}

// The hero shows whatever's most relevant: the user's most recent
// continue-watching entry if there is one (with a real Resume CTA), else the
// #1 trending anime (with a Details CTA) — never a mismatched combination of
// the two.
function renderHeroResume(entry) {
  const kind = entry.kind || 'anime';
  renderHeroBasics('Continue where you left off', entry, [continueWatchingSubtitle(entry)]);
  document.getElementById('hero-desc').textContent = '';
  const resumeBtn = document.getElementById('hero-resume-btn');
  resumeBtn.classList.remove('hidden');
  resumeBtn.onclick = () => resumeContinueWatching(entry);
  const detailsBtn = document.getElementById('hero-details-btn');
  // ponytail: movie/series entries only carry title/year (see startPlayback),
  // not the tmdb_id/genres/overview selectMovie/selectSeries need to render a
  // real Details page — hide Details rather than build it from partial data.
  // Ceiling: store tmdb_id in pendingPlay if a movie/series Details CTA from
  // here is ever requested.
  detailsBtn.classList.toggle('hidden', kind !== 'anime');
  if (kind === 'anime') {
    detailsBtn.onclick = () => {
      detailsOrigin = 'home';
      selectAnime({ title: entry.title });
    };
  }
}

function renderHeroTrending(anime) {
  renderHeroBasics('Trending now', anime, [...animeSubParts(anime), (anime.genres || []).slice(0, 3).join(', ')]);
  document.getElementById('hero-desc').textContent = anime.synopsis || '';
  document.getElementById('hero-resume-btn').classList.add('hidden');
  const detailsBtn = document.getElementById('hero-details-btn');
  detailsBtn.classList.remove('hidden');
  detailsBtn.onclick = () => {
    detailsOrigin = 'home';
    selectAnime(anime);
  };
}

let cachedTopTrending = null;

async function loadHeroContent() {
  const entries = getContinueWatching();
  if (entries.length) {
    renderHeroResume(entries[0]);
    return;
  }
  if (cachedTopTrending) {
    renderHeroTrending(cachedTopTrending);
    return;
  }
  try {
    const trending = await api.getTrendingAnime();
    if (!trending.length) return;
    cachedTopTrending = trending[0];
    renderHeroTrending(cachedTopTrending);
  } catch {
    // Gradient fallback in CSS covers this — nothing else to do.
  }
}

function renderContinueWatching() {
  const section = document.getElementById('continue-watching-section');
  const list = document.getElementById('continue-watching-list');
  const entries = getContinueWatching();

  if (!entries.length) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  // Reuses .poster-card/.poster-image-wrap/.poster-reveal (see slideshow.js)
  // now that saved entries carry image_url — old entries saved before that
  // (no image_url) just fall back to the poster-gradient placeholder.
  list.innerHTML = entries
    .map((e, i) => {
      // Only rendered when both numbers are real — a missing duration (mpv
      // couldn't be IPC-queried, or the value hasn't been reported at all
      // yet) means no bar rather than a wrong/nonsensical one.
      const hasProgress = e.durationSeconds > 0 && e.positionSeconds != null;
      const progressBar = hasProgress
        ? `<div class="continue-progress"><div class="continue-progress-fill" style="width:${Math.min(100, (e.positionSeconds / e.durationSeconds) * 100).toFixed(1)}%"></div></div>`
        : '';
      return `
      <div class="poster-card" data-index="${i}" tabindex="0" role="button" aria-label="Resume ${escapeAttr(e.title)}">
        <div class="poster-image-wrap">
          ${e.image_url ? `<img src="${e.image_url}" alt="${escapeAttr(e.title)}" loading="lazy" />` : ''}
          <button class="continue-remove" data-remove="${i}" aria-label="Remove" type="button">&times;</button>
          ${progressBar}
          <div class="poster-reveal">
            <div class="poster-title">${e.title}</div>
            <div class="poster-sub">${continueWatchingSubtitle(e)}</div>
          </div>
        </div>
      </div>
    `;
    })
    .join('') +
    `<button type="button" id="continue-find-new" class="see-all-card continue-find-new">
      <span class="continue-find-icon">+</span>
      <span>Find something new</span>
    </button>`;

  list.querySelectorAll('.continue-remove').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeContinueWatching(entries[Number(btn.dataset.remove)].id);
      renderContinueWatching();
      loadHeroContent();
    });
  });

  list.querySelectorAll('.poster-card[data-index]').forEach((item) => {
    item.addEventListener('click', () => {
      resumeContinueWatching(entries[Number(item.dataset.index)]);
    });
  });

  document.getElementById('continue-find-new').addEventListener('click', () => switchView('browse'));
}

// Reuses the same poster-card renderers Browse/Movies/Series already use —
// a wishlist entry is a subset of what those cards need (title/image_url/
// year), so no new card markup.
function renderMyList() {
  const section = document.getElementById('wishlist-section');
  const grid = document.getElementById('wishlist-grid');
  const entries = wishlist.getAll();

  if (!entries.length) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  renderPosterGrid(grid, entries, (e) => (e.kind === 'anime' ? seasonalCardHtml(e) : movieCardHtml(e)), openEntryDetails);
}

// A Details-page button toggling `entry`'s membership in a list store.
function wireToggleButton(btnId, store, entry, onLabel, offLabel, afterChange) {
  const btn = document.getElementById(btnId);
  const sync = () => {
    btn.textContent = store.has(entry.id) ? onLabel : offLabel;
  };
  sync();
  btn.onclick = () => {
    if (store.has(entry.id)) store.remove(entry.id);
    else store.upsert(entry);
    sync();
    afterChange?.();
  };
}

// Keeps the Home "My List" section (if currently visible) in sync.
function wireWishlistButton(btnId, entry) {
  wireToggleButton(btnId, wishlist, entry, '✓ In Wishlist', '+ Wishlist', renderMyList);
}

// A plain "I've seen this" flag — no list/page of its own for v1, just
// visible on the title's own Details page so revisiting it shows whether
// you've already watched it.
function wireWatchedButton(btnId, entry) {
  wireToggleButton(btnId, watched, entry, '✓ Watched', 'Mark as Watched');
}

// ---------- Notifications: new-episode check for tracked anime/series ----------

function renderNotifBadge() {
  const badge = document.getElementById('notif-badge');
  const count = unreadCount();
  badge.textContent = count > 9 ? '9+' : String(count);
  badge.classList.toggle('hidden', count === 0);
}

// Notifications only store id/kind/title/message — full metadata (image_url,
// tmdb_id, season/episode) for jumping to Details lives on whichever
// Continue Watching / Wishlist entry the notification came from.
function findTrackedEntry(id) {
  return [...getContinueWatching(), ...wishlist.getAll()].find((e) => e.id === id);
}

function renderNotifList() {
  const list = document.getElementById('notif-list');
  const entries = getNotifications();
  if (!entries.length) {
    list.innerHTML = '<div class="notif-empty">No notifications yet</div>';
    return;
  }
  list.innerHTML = entries
    .map(
      (n, i) => `
      <div class="notif-item${n.read ? '' : ' unread'}" data-index="${i}" tabindex="0" role="button" aria-label="${escapeAttr(n.title)}">
        <div class="notif-item-title">${n.title}</div>
        <div class="notif-item-msg">${n.message}</div>
      </div>
    `
    )
    .join('');
  list.querySelectorAll('.notif-item').forEach((el) => {
    el.addEventListener('click', () => {
      const entry = findTrackedEntry(entries[Number(el.dataset.index)].itemId);
      document.getElementById('notif-dropdown').classList.add('hidden');
      if (!entry) return;
      openEntryDetails(entry);
    });
  });
}

function initNotifications() {
  const bell = document.getElementById('notif-bell-btn');
  const dropdown = document.getElementById('notif-dropdown');
  bell.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!dropdown.classList.contains('hidden')) {
      dropdown.classList.add('hidden');
      bell.setAttribute('aria-expanded', 'false');
      return;
    }
    renderNotifList();
    dropdown.classList.remove('hidden');
    bell.setAttribute('aria-expanded', 'true');
    markAllRead();
    renderNotifBadge();
  });
  document.getElementById('notif-clear-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    clearNotifications();
    renderNotifList();
    renderNotifBadge();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.nav-notif-wrap')) {
      dropdown.classList.add('hidden');
      bell.setAttribute('aria-expanded', 'false');
    }
  });
}

// Only anime/series get "new episode" checks — movies don't get new
// episodes after release. Runs once at startup and on an interval while the
// app stays open; a closed app just catches up on the next launch, same as
// most desktop apps without a background service.
async function checkNotifications() {
  const tracked = new Map();
  for (const e of [...getContinueWatching(), ...wishlist.getAll()]) {
    if (e.kind === 'anime' || e.kind === 'series') tracked.set(e.id, e);
  }
  // Movies only make sense from Wishlist (an in-progress/finished continue-
  // watching movie is obviously already out) and don't need a re-fetch the
  // way episode counts do — a release date doesn't move, only whether
  // "today" has passed it does, so this is pure date math against whatever
  // was already stored when it was wishlisted.
  const trackedMovies = wishlist.getAll().filter((e) => e.kind === 'movie');
  if (!tracked.size && !trackedMovies.length) return;

  const episodeItems = await Promise.all(
    [...tracked.values()].map(async (e) => {
      const base = { id: e.id, kind: e.kind, title: e.title };
      try {
        if (e.kind === 'anime') {
          const info = await api.getAnimeInfo(e.title);
          return { ...base, count: info?.episodes ?? null };
        }
        const key = getTmdbKey();
        if (!key || !e.tmdb_id) return { ...base, count: null };
        const seasons = await api.getTvSeasons(e.tmdb_id, key);
        return { ...base, count: seasons.reduce((sum, s) => sum + s.episode_count, 0) };
      } catch {
        return { ...base, count: null };
      }
    })
  );
  const movieItems = trackedMovies.map((e) => ({
    id: e.id,
    kind: 'movie',
    title: e.title,
    count: e.release_date ? (new Date(e.release_date) <= new Date() ? 1 : 0) : null,
  }));

  recordEpisodeCounts([...episodeItems, ...movieItems]);
  renderNotifBadge();
}

let homeSeasonalLoaded = false;

async function loadHomeSeasonal() {
  if (homeSeasonalLoaded) return;
  homeSeasonalLoaded = true;
  const el = document.getElementById('home-seasonal-grid');
  try {
    const items = (await api.getSeasonalAnime()).slice(0, 12);
    renderPosterGrid(el, items, seasonalCardHtml, (item) => {
      detailsOrigin = 'home';
      selectAnime(item);
    });
  } catch (e) {
    homeSeasonalLoaded = false;
    renderError(el, `Error loading seasonal anime: ${e}`, loadHomeSeasonal);
  }
}

// ---------- Browse: season picker, slideshows, trending ----------

// The `count` seasons before the current one, most recent first. AniList has
// no endpoint enumerating "seasons with data", and every past season has some.
function pastSeasons(count, date = new Date()) {
  const current = date.getFullYear() * 4 + Math.floor(date.getMonth() / 3);
  return Array.from({ length: count }, (_, i) => {
    const key = current - 1 - i;
    return { year: Math.floor(key / 4), season: SEASONS[key % 4] };
  });
}

function renderSeasonButtons() {
  const el = document.getElementById('season-buttons');
  el.innerHTML =
    '<button class="season-btn active" data-current="1">Current Season</button>' +
    pastSeasons(7)
      .map((s) => `<button class="season-btn" data-year="${s.year}" data-season="${s.season}">${capitalize(s.season)} ${s.year}</button>`)
      .join('');

  el.querySelectorAll('.season-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      el.querySelectorAll('.season-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      if (btn.dataset.current) {
        loadSeasonal(null, null, 'This Season');
      } else {
        const label = `${capitalize(btn.dataset.season)} ${btn.dataset.year}`;
        loadSeasonal(Number(btn.dataset.year), btn.dataset.season, label);
      }
    });
  });
}

// Remembers the last season picked so the genre filter (a separate control)
// can re-run the same season query when it changes.
let currentSeasonSelection = { year: null, season: null, label: null };

async function loadSeasonal(year, season, label) {
  currentSeasonSelection = { year, season, label };
  document.getElementById('seasonal-heading').textContent = label || 'This Season';
  slideshows.seasonal.loading();
  try {
    const genre = document.getElementById('anime-genre-filter').value || undefined;
    const items = year && season ? await api.getSeasonalAnimeBy(year, season, genre) : await api.getSeasonalAnime(genre);
    slideshows.seasonal.setItems(items, seasonalCardHtml);
  } catch (e) {
    renderError(document.getElementById('seasonal-track'), `Error loading anime: ${e}`, () => loadSeasonal(year, season, label));
  }
}

async function loadRecentEpisodes() {
  slideshows.recent.loading();
  try {
    const items = await api.getRecentEpisodes();
    slideshows.recent.setItems(items, recentEpisodeCardHtml);
  } catch (e) {
    renderError(document.getElementById('recent-track'), `Error loading new episodes: ${e}`, loadRecentEpisodes);
  }
}

async function loadTrendingPanel() {
  const el = document.getElementById('trending-panel');
  try {
    el.innerHTML = '<p class="muted-center">Loading...</p>';
    const items = await api.getTrendingAnime();
    if (!items.length) {
      el.innerHTML = '<p class="muted-center">No trending data</p>';
      return;
    }
    el.innerHTML = items
      .map(
        (a, i) => `
        <div class="trending-item" data-index="${i}" tabindex="0" role="button" aria-label="${escapeAttr(a.title)}">
          <div class="trending-rank">${i + 1}</div>
          <img src="${a.image_url}" alt="${escapeAttr(a.title)}" loading="lazy" />
          <div class="trending-info">
            <div class="trending-title">${a.title}</div>
            ${a.score ? `<div class="trending-sub">★ ${a.score}</div>` : ''}
          </div>
        </div>
      `
      )
      .join('');
    el.querySelectorAll('.trending-item').forEach((row) => {
      row.addEventListener('click', () => {
        detailsOrigin = 'browse';
        selectAnime(items[Number(row.dataset.index)]);
      });
    });
  } catch (e) {
    renderError(el, `Error loading trending: ${e}`, loadTrendingPanel);
  }
}

// A short stagger between the four Browse requests keeps things feeling
// instant while staying well under AniList's rate limit.
function loadBrowse() {
  loadSeasonal();
  setTimeout(loadRecentEpisodes, 200);
  setTimeout(loadTrendingPanel, 400);
  setTimeout(renderSeasonButtons, 600);
}

// ---------- Spotlight: random-pick card (Browse/Movies/Series) ----------

let spotlightLoaded = false;

// Shared by the anime/movie/series spotlight cards — same backdrop hero used
// on Home (containerEl carries class="hero" in index.html now, not
// "spotlight-card"), just with a Shuffle action alongside Details. h2 (not
// h1) because each of these views already has its own <h1 class="page-title">.
function renderSpotlightCard(containerEl, item, subParts, { onDetails, onShuffle }) {
  const metaParts = [...subParts, (item.genres || []).slice(0, 3).join(', ')].filter(Boolean);
  containerEl.innerHTML = `
    <div class="hero-backdrop" style="${item.image_url ? `background-image:url('${item.image_url}')` : ''}"></div>
    <div class="hero-overlay"></div>
    <div class="hero-content">
      <span class="tag">Random pick</span>
      <h2>${item.title}</h2>
      <p class="hero-meta">${metaPartsHtml(metaParts)}</p>
      <p class="hero-desc">${item.synopsis || item.overview || ''}</p>
      <div class="hero-cta">
        <button type="button" class="btn btn-primary" data-action="details">Details</button>
        <button type="button" class="btn btn-ghost" data-action="shuffle">&#8635; Shuffle</button>
      </div>
    </div>
  `;
  containerEl.querySelector('[data-action="details"]').addEventListener('click', onDetails);
  containerEl.querySelector('[data-action="shuffle"]').addEventListener('click', onShuffle);
}

// Draws from AniList's whole popularity-ranked catalog, not just the current
// season like the seasonal charts elsewhere on this page.
async function loadAnimeSpotlight() {
  const el = document.getElementById('spotlight-card');
  el.innerHTML = skeletonSpotlight();
  try {
    const item = await api.getRandomAnime();
    if (!item) {
      el.innerHTML = '<p class="muted-center">No data</p>';
      return;
    }
    renderSpotlightCard(el, item, animeSubParts(item), {
      onDetails: () => {
        detailsOrigin = 'browse';
        selectAnime(item);
      },
      onShuffle: loadAnimeSpotlight,
    });
  } catch (e) {
    renderError(el, `Error loading spotlight: ${e}`, loadAnimeSpotlight);
  }
}

async function loadMediaSpotlight(tab) {
  const el = document.getElementById(`${tab.prefix}-spotlight-card`);
  el.innerHTML = skeletonSpotlight();
  try {
    const item = await api.getRandomMedia(tab.mediaType, undefined, getTmdbKey());
    if (!item) {
      el.innerHTML = '<p class="muted-center">No data</p>';
      return;
    }
    renderSpotlightCard(el, item, movieSubParts(item), {
      onDetails: () => tab.onSelect(item),
      onShuffle: () => loadMediaSpotlight(tab),
    });
  } catch (e) {
    renderError(el, `Error loading spotlight: ${e}`, () => loadMediaSpotlight(tab));
  }
}

async function loadRecentScroll() {
  const scrollEl = document.getElementById('browse-recent-scroll');
  scrollEl.innerHTML = skeletonGrid(5);
  try {
    const items = await api.getRecentEpisodes();
    renderPosterGrid(scrollEl, items, recentEpisodeCardHtml, (item) => {
      detailsOrigin = 'browse';
      selectAnime({ title: item.title });
    });
    if (!items.length) scrollEl.innerHTML = '<p class="muted-center">No recent episodes</p>';
  } catch (e) {
    renderError(scrollEl, `Error loading recent episodes: ${e}`, loadRecentScroll);
  }
}

function loadSpotlight() {
  if (spotlightLoaded) return;
  spotlightLoaded = true;
  loadAnimeSpotlight();
  loadRecentScroll();
}

function initBrowseLayoutToggle() {
  document.querySelectorAll('#browse-layout-seg input[name="browse-layout"]').forEach((input) => {
    input.addEventListener('change', () => {
      const mode = input.value;
      document.getElementById('browse-spotlight').classList.toggle('hidden', mode !== 'spotlight');
      document.getElementById('browse-seasons').classList.toggle('hidden', mode !== 'seasons');
      if (mode === 'spotlight') loadSpotlight();
    });
  });
}

async function initAnimeGenreFilter() {
  const select = document.getElementById('anime-genre-filter');
  select.addEventListener('change', () => {
    const { year, season, label } = currentSeasonSelection;
    loadSeasonal(year, season, label);
  });
  try {
    const genres = await api.getAnimeGenres();
    select.innerHTML = '<option value="">All genres</option>' + genres.map((g) => `<option value="${escapeAttr(g)}">${escapeAttr(g)}</option>`).join('');
  } catch (e) {
    console.error('get_anime_genres error', e);
  }
}

// AniList's own search can miss on a longer/compound title (e.g. "Attack on
// Titan: The Final Season"); retrying with just the part before the first
// colon or parenthesis cuts down "no info found" for the get_anime_info
// enrichment lookup in selectAnime below.
function simplifyTitle(title) {
  return title.split(/[:(]/)[0].trim();
}

// ---------- Details & episodes ----------

function setDetailsBackdrop(elId, imageUrl) {
  const el = document.getElementById(elId);
  if (el) el.style.backgroundImage = imageUrl ? `url("${imageUrl}")` : '';
}

// AniList's `episodes` is the planned total, and stays null for many shows
// still airing (Black Clover Season 2); nextAiringEpisode is what says how
// many are actually out. Unknown total -> just the released ones.
function animeEpisodeCounts(meta) {
  const released = meta.next_episode
    ? meta.next_episode - 1
    : meta.status === 'Not yet aired' ? 0 : meta.episodes || 0;
  return { total: Math.max(meta.episodes || 0, released), released };
}

// TMDB episodes: no date yet, or one still ahead, means not out yet.
function isEpisodeUnaired(ep) {
  return !ep.air_date || ep.air_date > new Date().toLocaleDateString('en-CA'); // en-CA = local YYYY-MM-DD
}

function episodeButtonHtml(n, unaired) {
  return unaired
    ? `<button class="episode-btn is-unaired" disabled title="Not released yet">${n}</button>`
    : `<button class="episode-btn" data-episode="${n}">${n}</button>`;
}

// Episode buttons are just 1..count generated locally — there's no fetch, and
// no id, since ani-cli owns search/episode resolution entirely now (see
// watch_episode). `anime` only needs a `title` for that to work later; `meta`
// is whichever record carries the episode counts (see animeEpisodeCounts).
function renderEpisodeGrid(anime, meta) {
  const { total, released } = animeEpisodeCounts(meta);
  const list = document.getElementById('episodes-list');
  // Reset unconditionally: returning early here used to leave the previous
  // title's buttons on screen, still wired to play the previous title.
  list.innerHTML = '';
  document.getElementById('episodes-card').classList.toggle('hidden', !total);
  if (!total) return;
  const numbers = Array.from({ length: released }, (_, i) => String(i + 1));
  list.innerHTML = Array.from({ length: total }, (_, i) => episodeButtonHtml(i + 1, i >= released)).join('');

  list.querySelectorAll('.episode-btn:not([disabled])').forEach((btn) => {
    btn.addEventListener('click', function () {
      document.querySelectorAll('.episode-btn').forEach((b) => b.classList.remove('active'));
      this.classList.add('active');
      selectEpisode(anime, this.dataset.episode, undefined, numbers);
    });
  });
}

// Caches AniList enrichment lookups for shallow { title }-only entries
// (Continue Watching, Recent Episodes) so reopening the same title doesn't
// re-hit AniList every time — a plain title->info map, cleared on reload.
const animeInfoCache = new Map();

// AniList info for a bare title (null if not found), retrying with a
// simplified title, through animeInfoCache.
async function cachedAnimeInfo(title) {
  let info = animeInfoCache.get(title);
  if (info !== undefined) return info;
  info = await api.getAnimeInfo(title);
  if (!info) {
    const simplified = simplifyTitle(title);
    if (simplified && simplified !== title) info = await api.getAnimeInfo(simplified);
  }
  animeInfoCache.set(title, info || null);
  return info || null;
}

// `anime` is either a full AniList record (Browse/Home/Trending/Spotlight/
// palette results already carry synopsis/genres/episodes) or just a bare
// { title } (Continue Watching, Recent Episodes) — the latter gets enriched
// via a single AniList lookup. Either way, ani-cli itself resolves and plays
// whatever title ends up in pendingPlay; this is display metadata only.
async function selectAnime(anime) {
  showView('details');
  setDetailsBackdrop('details-backdrop', anime.image_url || null);
  const backBtn = document.querySelector('#view-details .back-btn');
  if (backBtn) {
    backBtn.dataset.back = detailsOrigin;
    backBtn.innerHTML = detailsOrigin === 'browse' ? '&larr; Back to Browse' : '&larr; Back to Home';
  }

  const container = document.getElementById('anime-details-container');
  const hasMetadata = anime.genres !== undefined;
  if (hasMetadata) {
    container.innerHTML = mediaDetailsHtml(anime, animeSubParts(anime), anime.synopsis);
  } else {
    container.innerHTML = `<h3>${anime.title}</h3>`;
  }
  renderEpisodeGrid(anime, anime);
  wireWishlistButton('anime-wishlist-btn', { id: anime.title, kind: 'anime', title: anime.title, image_url: anime.image_url });
  // Unlike wishlist, watched doesn't need image_url (no list view for it
  // yet), so id/kind/title are enough and it doesn't need re-wiring in the
  // enrichment branch below — none of those change between the two paths.
  wireWatchedButton('anime-watched-btn', { id: anime.title, kind: 'anime', title: anime.title });

  if (hasMetadata) {
    loadAnimeRecommendations(anime.id);
    return;
  }
  try {
    const info = await cachedAnimeInfo(anime.title);
    if (info) {
      container.innerHTML = mediaDetailsHtml({ ...info, title: anime.title }, animeSubParts(info), info.synopsis);
      setDetailsBackdrop('details-backdrop', info.image_url);
      // Only `status` (used later by startPlayback to pick the resolve_anime
      // disambiguation strategy) and the cover (shown on the Watching page,
      // saved into Continue Watching) are copied onto the shared `anime`
      // object — NOT `episodes`, since for these shallow entry points
      // episodeNum is already a real (not local 1..N) episode number, and
      // setting anime.episodes would wrongly trigger the local->real remap.
      anime.status = info.status;
      anime.image_url ||= info.image_url;
      renderEpisodeGrid(anime, info);
      wireWishlistButton('anime-wishlist-btn', { id: anime.title, kind: 'anime', title: anime.title, image_url: info.image_url });
      loadAnimeRecommendations(info.id);
    }
  } catch (e) {
    console.error('get_anime_info error', e); // enrichment is best-effort — bare title above already covers this
  }
}

// "Because you watched X" — detailsOrigin is deliberately left untouched so
// clicking through to another title's Details still returns to wherever the
// *original* title was opened from, not back to this in-between page.
// fetchItems is falsy when there's nothing to look recommendations up by —
// an empty row, not an error.
async function loadRecommendations(key, trackId, onSelect, cardHtml, fetchItems) {
  slideshows[key] ||= createSlideshow(document.getElementById(trackId), { onSelect });
  if (!fetchItems) {
    slideshows[key].setItems([], cardHtml);
    return;
  }
  slideshows[key].loading();
  try {
    slideshows[key].setItems(await fetchItems(), cardHtml);
  } catch (e) {
    renderError(document.getElementById(trackId), `Error loading recommendations: ${e}`, () =>
      loadRecommendations(key, trackId, onSelect, cardHtml, fetchItems)
    );
  }
}

// id 0: the title came from the Kitsu fallback (see kitsu.rs), which has no
// AniList id to ask the recommendation graph about.
function loadAnimeRecommendations(id) {
  loadRecommendations('animeRecs', 'anime-recs-track', selectAnime, seasonalCardHtml, id && (() => api.getAnimeRecommendations(id)));
}

// ---------- Movies & Series ----------

const loadedMediaTabs = new Set();

// Search and genre/year discovery share one results grid per page (whichever
// the user touched most recently wins) and both page through the *real*
// result count from TMDB via a "Load more" button, instead of silently
// capping at whatever the first page contained. State is keyed by the grid's
// element id since search and discover are mutually exclusive for a given grid.
const gridState = new Map(); // resultsId -> { items, page, hasMore, onSelect, fetchPage }

function renderMediaGrid(resultsId) {
  const state = gridState.get(resultsId);
  const el = document.getElementById(resultsId);
  if (!state.items.length) {
    el.innerHTML = '<p class="muted-center">No results found</p>';
    return;
  }
  renderPosterGrid(el, state.items, movieCardHtml, state.onSelect);
  if (!state.hasMore) return;
  el.insertAdjacentHTML('beforeend', '<button type="button" class="btn btn-secondary load-more-btn">Load more</button>');
  el.querySelector('.load-more-btn').addEventListener('click', () => loadMoreResults(resultsId));
}

async function fetchAndRenderPage(resultsId, page) {
  const state = gridState.get(resultsId);
  const result = await state.fetchPage(page);
  state.items = page === 1 ? result.results : state.items.concat(result.results);
  state.page = page;
  state.hasMore = result.has_more;
  renderMediaGrid(resultsId);
}

async function loadMoreResults(resultsId) {
  const state = gridState.get(resultsId);
  const btn = document.getElementById(resultsId).querySelector('.load-more-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Loading...';
  }
  try {
    await fetchAndRenderPage(resultsId, state.page + 1);
  } catch (e) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Load more';
    }
    console.error('load more error', e);
  }
}

// Spotlight/Trending/genre-rows are "browse everything" content — once a
// search or genre/year filter actually has something to show, keeping all
// of that visible alongside the filtered grid is what made "See all X"
// feel cluttered rather than a clean, focused result. Hidden while a filter
// is active, restored once it's cleared back to "All genres"/empty search.
function setBrowseExtrasVisible(tab, visible) {
  ['spotlight-card', 'trending-section', 'genre-rows'].forEach((suffix) => {
    document.getElementById(`${tab.prefix}-${suffix}`)?.classList.toggle('hidden', !visible);
  });
}

// Shared by search and genre/year discovery: a falsy fetchPage (empty query,
// no filter) clears the grid and brings the browse extras back.
async function runGridQuery(tab, fetchPage, retry) {
  const resultsId = `${tab.prefix}-search-results`;
  const el = document.getElementById(resultsId);
  setBrowseExtrasVisible(tab, !fetchPage);
  if (!fetchPage) {
    gridState.delete(resultsId);
    el.innerHTML = '';
    return;
  }
  gridState.set(resultsId, { items: [], page: 0, hasMore: false, onSelect: tab.onSelect, fetchPage });
  try {
    el.innerHTML = skeletonGrid(10);
    await fetchAndRenderPage(resultsId, 1);
  } catch (e) {
    renderError(el, `Error: ${e}`, retry);
  }
}

function searchMedia(tab) {
  const query = document.getElementById(`${tab.prefix}-search-input`).value;
  const fetchPage = (page) =>
    api.searchMovies(query, getTmdbKey(), page).then((r) => ({ results: r.results.filter((m) => m.media_type === tab.mediaType), has_more: r.has_more }));
  runGridQuery(tab, query.trim() && fetchPage, () => searchMedia(tab));
}

function populateYearSelect(selectId) {
  const select = document.getElementById(selectId);
  const currentYear = new Date().getFullYear();
  select.innerHTML =
    '<option value="">All years</option>' +
    Array.from({ length: currentYear - 1949 }, (_, i) => currentYear - i)
      .map((y) => `<option value="${y}">${y}</option>`)
      .join('');
}

function loadDiscoverResults(tab) {
  const genreId = document.getElementById(`${tab.prefix}-genre-filter`).value || undefined;
  const year = document.getElementById(`${tab.prefix}-year-filter`).value || undefined;
  const fetchPage = (page) => api.discoverMedia(tab.mediaType, genreId, year, getTmdbKey(), page);
  runGridQuery(tab, (genreId || year) && fetchPage, () => loadDiscoverResults(tab));
}

// Genre options come from TMDB's own /genre list (movie and tv catalogs
// differ) rather than a hardcoded set, so they can't drift out of sync with
// what TMDB actually supports filtering by.
async function populateGenreSelect(tab) {
  const select = document.getElementById(`${tab.prefix}-genre-filter`);
  try {
    const genres = await api.getGenres(tab.mediaType, getTmdbKey());
    select.innerHTML = '<option value="">All genres</option>' + genres.map((g) => `<option value="${g.id}">${escapeAttr(g.name)}</option>`).join('');
  } catch (e) {
    console.error('get_genres error', e);
  }
}

function initMediaTab(tab) {
  const p = tab.prefix;
  slideshows[`${p}-trending`] = createSlideshow(document.getElementById(`${p}-trending-track`), { onSelect: tab.onSelect });
  wireSearchInput(`${p}-search-btn`, `${p}-search-input`, () => searchMedia(tab));
  populateYearSelect(`${p}-year-filter`);
  populateGenreSelect(tab);
  const reload = () => {
    document.getElementById(`${p}-search-input`).value = '';
    loadDiscoverResults(tab);
  };
  document.getElementById(`${p}-genre-filter`).addEventListener('change', reload);
  document.getElementById(`${p}-year-filter`).addEventListener('change', reload);
}

async function loadTrending(tab) {
  const key = `${tab.prefix}-trending`;
  slideshows[key].loading();
  try {
    const items = (await api.getTrendingMoviesTv(getTmdbKey())).filter((m) => m.media_type === tab.mediaType);
    slideshows[key].setItems(items, movieCardHtml);
  } catch (e) {
    renderError(document.getElementById(`${key}-track`), `Error loading trending: ${e}`, () => loadTrending(tab));
  }
}

function seeAllCardHtml(genreName) {
  return `<div class="see-all-card"><span>See all<br>${escapeAttr(genreName)}</span><span class="see-all-arrow">&rarr;</span></div>`;
}

function genreRowCardHtml(item) {
  return item.__seeAll ? seeAllCardHtml(item.genreName) : movieCardHtml(item);
}

// Jumps to the same filtered grid the Genre dropdown itself drives — a genre
// row's "See all" card isn't a separate browse surface, just a shortcut into it.
function goToGenreResults(tab, genreId) {
  document.getElementById(`${tab.prefix}-genre-filter`).value = String(genreId);
  loadDiscoverResults(tab);
  document.getElementById(`${tab.prefix}-search-results`).scrollIntoView({ behavior: 'smooth' });
}

// A handful of well-known genres get their own "Top X" row beneath
// Trending, each ending in a "See all" card — the genres themselves still
// come from TMDB's live list (populateGenreSelect), this just picks which
// few are worth a dedicated row instead of showing all ~19.
const FEATURED_GENRE_NAMES = ['Action', 'Comedy', 'Horror', 'Animation', 'Drama'];

// TMDB's tv genre list has no "Action" or "Horror" entry — tv's closest is
// "Action & Adventure", and it has nothing for Horror at all — so an exact
// name match against FEATURED_GENRE_NAMES silently drops those rows for tv.
function matchesFeaturedGenre(name, g) {
  return g.name === name || (name === 'Action' && g.name === 'Action & Adventure');
}

async function loadGenreRows(tab) {
  const { mediaType } = tab;
  const container = document.getElementById(`${tab.prefix}-genre-rows`);
  let genres;
  try {
    genres = await api.getGenres(mediaType, getTmdbKey());
  } catch (e) {
    return; // no TMDB key yet, or a transient error — Trending above already covers that message
  }
  const featured = FEATURED_GENRE_NAMES.map((name) => genres.find((g) => matchesFeaturedGenre(name, g))).filter(Boolean);

  // Movie and tv genre ids overlap (Comedy is 35 in both) — mediaType has to
  // be part of the key, or the second tab visited this session steals the
  // first tab's slideshow instance and DOM node.
  const keyFor = (g) => `genre-${mediaType}-${g.id}`;
  container.innerHTML = featured
    .map(
      (g) => `
      <div class="section-row">
        <h3 class="sidebar-heading">Top ${escapeAttr(g.name)}</h3>
        <div class="slide-nav-group">
          <button class="slide-nav" data-target="${keyFor(g)}" data-dir="-1" aria-label="Previous">&#8249;</button>
          <button class="slide-nav" data-target="${keyFor(g)}" data-dir="1" aria-label="Next">&#8250;</button>
        </div>
      </div>
      <div class="slide-viewport"><div id="${keyFor(g)}-track" class="slide-track"></div></div>
    `
    )
    .join('');

  // Each row's data is independent, so fetch all of them in parallel instead
  // of stacking N sequential round trips.
  await Promise.all(
    featured.map(async (g) => {
      const key = keyFor(g);
      slideshows[key] = createSlideshow(document.getElementById(`${key}-track`), {
        onSelect: (item) => (item.__seeAll ? goToGenreResults(tab, g.id) : tab.onSelect(item)),
      });
      slideshows[key].loading();
      try {
        const page = await api.discoverMedia(mediaType, g.id, undefined, getTmdbKey(), 1);
        slideshows[key].setItems([...page.results, { __seeAll: true, genreName: g.name }], genreRowCardHtml);
      } catch (e) {
        renderError(document.getElementById(`${key}-track`), `Error loading ${g.name}: ${e}`, () => {});
      }
    })
  );
}

function loadMediaTab(tab) {
  if (loadedMediaTabs.has(tab)) return;
  loadedMediaTabs.add(tab);
  loadTrending(tab);
  loadMediaSpotlight(tab);
  loadGenreRows(tab);
}

function mediaDetailsHtml(item, subParts, overview) {
  const genres = (item.genres || []).map((g) => `<span class="tag tag-outline">${escapeAttr(g)}</span>`).join('');
  return `
    <div class="media-details">
      ${item.image_url ? `<img src="${item.image_url}" alt="${escapeAttr(item.title)}" />` : ''}
      <div class="media-details-info">
        <h3>${item.title}</h3>
        <p class="poster-sub">${subParts.join(' · ')}</p>
        ${countdownLineHtml(item)}
        ${genres ? `<div class="genre-chips">${genres}</div>` : ''}
        <p class="media-details-overview">${overview || ''}</p>
      </div>
    </div>
  `;
}

// The part of the Movie/Series Details pages they have in common.
function showMediaDetails(tab, item) {
  const p = tab.prefix;
  showView(`${p}-details`);
  setDetailsBackdrop(`${p}-details-backdrop`, item.image_url);
  document.getElementById(`${p}-details-container`).innerHTML = mediaDetailsHtml(item, movieSubParts(item), item.overview);
  const id = `${p}:${item.title}`;
  wireWishlistButton(`${p}-wishlist-btn`, {
    id,
    kind: p,
    title: item.title,
    year: item.year,
    image_url: item.image_url,
    tmdb_id: item.tmdb_id,
    release_date: item.release_date,
  });
  wireWatchedButton(`${p}-watched-btn`, { id, kind: p, title: item.title });
  // Movies saved to Continue Watching before tmdb_id was stored there have
  // nothing to look recommendations up by.
  loadRecommendations(`${p}Recs`, `${p}-recs-track`, tab.onSelect, movieCardHtml,
    item.tmdb_id && (() => api.getRecommendations(tab.mediaType, item.tmdb_id, getTmdbKey())));
}

function selectMovie(movie) {
  showMediaDetails(MEDIA_TABS.movie, movie);
  document.getElementById('movie-watch-btn').onclick = () => selectMovieToWatch(movie);
}

async function selectSeries(series) {
  showMediaDetails(MEDIA_TABS.tv, series);

  const seasonsEl = document.getElementById('series-season-buttons');
  const episodesEl = document.getElementById('series-episodes-list');
  seasonsEl.innerHTML = '<p class="muted-center">Loading seasons...</p>';
  episodesEl.innerHTML = '';

  try {
    const seasons = await api.getTvSeasons(series.tmdb_id, getTmdbKey());
    if (!seasons.length) {
      seasonsEl.innerHTML = '<p class="muted-center">No season data found</p>';
      return;
    }
    seasonsEl.innerHTML = seasons
      .map((s, i) => `<button class="season-btn${i === 0 ? ' active' : ''}" data-season="${s.season_number}">${s.name || `Season ${s.season_number}`}</button>`)
      .join('');
    seasonsEl.querySelectorAll('.season-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        seasonsEl.querySelectorAll('.season-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        loadSeriesEpisodes(series, Number(btn.dataset.season));
      });
    });
    loadSeriesEpisodes(series, seasons[0].season_number);
  } catch (e) {
    renderError(seasonsEl, `Error loading seasons: ${e}`, () => selectSeries(series));
  }
}

async function loadSeriesEpisodes(series, seasonNumber) {
  const episodesEl = document.getElementById('series-episodes-list');
  episodesEl.innerHTML = '<p class="muted-center">Loading episodes...</p>';
  try {
    const episodes = await api.getSeasonEpisodes(series.tmdb_id, seasonNumber, getTmdbKey());
    const numbers = episodes.filter((ep) => !isEpisodeUnaired(ep)).map((ep) => ep.episode_number);
    episodesEl.innerHTML = episodes
      .map((ep) =>
        isEpisodeUnaired(ep)
          ? episodeButtonHtml(ep.episode_number, true)
          : `<button class="episode-btn" data-episode="${ep.episode_number}" title="${escapeAttr(ep.name)}">${ep.episode_number}</button>`
      )
      .join('') || '<p class="muted-center">No episodes found</p>';

    episodesEl.querySelectorAll('.episode-btn:not([disabled])').forEach((btn) => {
      btn.addEventListener('click', function () {
        episodesEl.querySelectorAll('.episode-btn').forEach((b) => b.classList.remove('active'));
        this.classList.add('active');
        selectSeriesEpisodeToWatch(series, seasonNumber, Number(this.dataset.episode), numbers);
      });
    });
  } catch (e) {
    renderError(episodesEl, `Error loading episodes: ${e}`, () => loadSeriesEpisodes(series, seasonNumber));
  }
}

// ---------- Watching ----------

const QUALITY_LABELS = { best: 'Best quality', '1080': '1080p', '720': '720p', '480': '480p', '360': '360p', worst: 'Worst quality' };

// Single place the player-panel status line is written from, so the accent
// dot next to it (see .watch-status-line in styles.css) always matches the
// text's error/normal state instead of only the text itself turning red.
function setPlayerStatus(text, { error = false, html = false } = {}) {
  const el = document.getElementById('player-status');
  if (html) el.innerHTML = text;
  else el.textContent = text;
  document.getElementById('watch-status-line').classList.toggle('is-error', error);
}

function getSelectedQuality() {
  return document.querySelector('input[name="quality"]:checked')?.value || 'best';
}

function setSelectedQuality(quality) {
  const el = document.querySelector(`input[name="quality"][value="${quality}"]`);
  if (el) el.checked = true;
}

function getLastQuality() {
  return localStorage.getItem('trela_last_quality') || '';
}

function setQualitySelectorVisible(visible) {
  document.getElementById('quality-select-wrap').style.display = visible ? '' : 'none';
}

// Movies/series don't get a generic best/1080/720/... picker — MovieBox's
// available resources vary per title (sometimes several encodes at the same
// resolution), so the Watching page fetches and lists the real options.
let currentStreamOptions = [];
// Bumped on every loadStreamOptions call so a slow/stale request (user backed
// out or hit Next Episode while it was in flight) can detect it's no longer
// the latest and bail instead of overwriting currentStreamOptions with the
// wrong title's sources.
let streamOptionsRequestId = 0;

function setStreamOptionsVisible(visible) {
  document.getElementById('stream-options-wrap').classList.toggle('hidden', !visible);
}

function getSelectedStreamOption() {
  const idx = document.getElementById('stream-options-seg').value;
  return currentStreamOptions[idx !== '' ? Number(idx) : 0];
}

// Download-and-play is MovieBox-only — used to be decided once from the
// global source toggle, but with both sources merged into one list it has to
// track whichever option is currently selected instead (see
// initStreamOptionsSeg's change listener).
function updateDownloadEligibility() {
  const option = getSelectedStreamOption();
  document.getElementById('download-btn').disabled = !option || !isDownloadable(option);
}

// The downloader fetches one plain file: a 4KHDHub mirror page or a MovieBox
// adaptive (DASH) manifest, which needs headers, isn't one.
function isDownloadable(option) {
  return !option.fourk_release && !(option.headers && option.headers.length);
}

// MovieBox and 4KHDHub options are merged into one flat list (see
// loadStreamOptions) — each StreamOption already self-tags which source it
// came from via fourk_release, so grouping/labeling just reads that instead
// of trusting a single global "active source" the way it used to.
function sourceLabel(option) {
  return option.fourk_release ? '4KHDHub' : 'MovieBox';
}

// mirrors is 0 for MovieBox (no such concept there — see StreamOption in
// models.rs), so this only ever renders for 4KHDHub options, matching
// moviebox-tui's own "N mirrors" per-encode display.
function mirrorText(option) {
  return option.mirrors ? `${option.mirrors} mirror${option.mirrors === 1 ? '' : 's'}` : '';
}

// 4KHDHub's uploader is that release's full filename (see extract_stream_options
// in movplayer.rs), e.g. "Supernatural S04E06 1080p BluRay REMUX AVC
// (EPSiLON-4kHdHub.com).mkv" — title/resolution are already implied by
// context and codec's already shown separately, so the only part worth
// surfacing inline is the release-group tag in the trailing parens (the
// actual reason fileName was preferred over uploadBy in the first place: it's
// what distinguishes two same-resolution/codec releases). MovieBox's uploader
// has no parens and is returned as-is; the full string is still in the row's
// title tooltip either way.
function shortUploader(option) {
  const match = option.uploader.match(/\(([^)]+)\)[^()]*$/);
  return match ? match[1].replace(/[-.]?4khdhub\.com$/i, '') : option.uploader;
}

// A native <select>, same as the Language/Subtitle rows right next to it —
// <optgroup> gives the resolution grouping for free (no custom popover/caret
// to maintain, no manual width-vs-overflow fight: the OS renders the open
// list, so a long label just fits the way every other select's does).
// Options come back sorted by resolution (desc), so a group is opened each
// time it changes rather than needing a separate grouping pass.
function streamOptionsHtml(options) {
  let lastResolution = null;
  let html = '';
  options.forEach((o, i) => {
    if (o.resolution !== lastResolution) {
      if (lastResolution !== null) html += '</optgroup>';
      html += `<optgroup label="${o.resolution}p">`;
      lastResolution = o.resolution;
    }
    const label = [sourceLabel(o), o.codec, o.size, mirrorText(o), shortUploader(o)].filter(Boolean).join(' · ');
    html += `<option value="${i}">${escapeAttr(label)}</option>`;
  });
  if (lastResolution !== null) html += '</optgroup>';
  return html;
}

// Wired once via delegation on #stream-options-seg (see initStreamOptionsSeg)
// since this innerHTML gets replaced on every episode/movie change.
async function loadStreamOptions(title, season, episode, subjectId, year) {
  const requestId = ++streamOptionsRequestId;
  const seg = document.getElementById('stream-options-seg');
  const playBtn = document.getElementById('play-btn');
  const downloadBtn = document.getElementById('download-btn');
  currentStreamOptions = [];
  seg.innerHTML = '';
  playBtn.disabled = true;
  downloadBtn.disabled = true;
  setPlayerStatus('Loading sources...');

  // Both sources are fetched together and merged (Promise.allSettled, not
  // Promise.all) so one being down — e.g. MovieBox flaky — doesn't hide
  // options the other source still has.
  //
  // subjectId === null means prepareMovieboxSubject's own MovieBox search
  // already just failed for this exact title — calling getStreamOptions
  // anyway would only re-run that identical search a second time (it does
  // its own subject lookup whenever subject_id is missing), paying a real
  // multi-second failure cost twice for no chance of a different outcome.
  const [moviebox, fourk] = await Promise.allSettled([
    subjectId === null ? Promise.reject(new Error('MovieBox search failed — see above.')) : api.getStreamOptions(title, season, episode, subjectId, year),
    api.getFourkStreamOptions(title, season, episode, year),
  ]);
  if (requestId !== streamOptionsRequestId) return; // superseded by a newer call while these were in flight

  // Each source's own list is already resolution-sorted, but concatenating
  // them isn't — without re-sorting, the first (pre-selected) group is
  // whichever source happens to come first in the array, not the actual
  // best resolution across both (e.g. MovieBox topping out at 720p would
  // still win the default over a 1080p 4KHDHub option).
  currentStreamOptions = [
    ...(moviebox.status === 'fulfilled' ? moviebox.value : []),
    ...(fourk.status === 'fulfilled' ? fourk.value : []),
  ].sort((a, b) => b.resolution - a.resolution);

  if (!currentStreamOptions.length) {
    const firstError = moviebox.status === 'rejected' ? moviebox.reason : fourk.reason;
    setPlayerStatus(`Error: ${firstError}`, { error: true });
    return;
  }

  seg.innerHTML = streamOptionsHtml(currentStreamOptions);
  playBtn.disabled = false;
  updateDownloadEligibility();
  const selected = currentStreamOptions[0];
  setPlayerStatus(`${currentStreamOptions.length} source${currentStreamOptions.length === 1 ? '' : 's'} found · ${sourceLabel(selected)} ${selected.resolution}p selected`);
  updateWatchSummary();
  maybeAutoplay();
}

// Bound once — loadStreamOptions only ever replaces the select's innerHTML
// (its options), never the select element itself, so this keeps working
// across every episode/movie change with no per-render rewiring needed.
function initStreamOptionsSeg() {
  const seg = document.getElementById('stream-options-seg');
  seg.addEventListener('change', () => {
    updateDownloadEligibility();
    updateWatchSummary();
  });
}

// Quality/language/source/subtitle live inline under the player now, collapsed
// by default — open/closed state persists for the session (not per title), and
// the header always shows a summary of the current selection so collapsing is
// safe (see styles.css .watch-settings-*).
function setSettingsOpen(open, persist = true) {
  document.getElementById('watch-settings-body').classList.toggle('hidden', !open);
  document.getElementById('watch-settings-header').setAttribute('aria-expanded', open ? 'true' : 'false');
  document.getElementById('watch-settings-chevron').textContent = open ? 'Hide ⌃' : 'Change ⌄';
  if (persist) sessionStorage.setItem('trela_watch_settings_open', open ? '1' : '0');
}

function applySettingsOpenState() {
  setSettingsOpen(sessionStorage.getItem('trela_watch_settings_open') === '1', false);
}

function initWatchSettingsToggle() {
  const header = document.getElementById('watch-settings-header');
  const toggle = () => setSettingsOpen(document.getElementById('watch-settings-body').classList.contains('hidden'));
  header.addEventListener('click', toggle);
  header.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggle();
    }
  });
}

// Recomputed on entry and whenever a setting changes, never left as static
// copy (see README "Watch Episode page redesign"):
// - the player panel's meta row states what Play will actually launch with;
// - the settings header's summary is what makes collapsing the panel safe.
function updateWatchSummary() {
  if (!pendingPlay) return;
  const summary = document.getElementById('watch-settings-summary');
  if (pendingPlay.kind === 'anime') {
    const quality = QUALITY_LABELS[getSelectedQuality()] || 'Best quality';
    renderMetaParts('watch-player-meta', [quality, 'ani-cli']);
    summary.textContent = quality;
    return;
  }
  const option = getSelectedStreamOption();
  renderMetaParts('watch-player-meta', option ? [`${option.resolution}p`, sourceLabel(option), option.codec, option.size, mirrorText(option)] : []);
  const parts = option ? [`${option.resolution}p`, sourceLabel(option)] : [];
  const langText = document.getElementById('watch-language-select').selectedOptions[0]?.textContent;
  if (langText && langText !== 'Default') parts.push(langText);
  summary.textContent = parts.join(' · ');
}

// ---------- Movies/series: language picker + download fallback ----------

// Caches the MovieBox subject (and its dub/language alternates) per title so
// stepping between episodes of the same series doesn't re-resolve it, but a
// different title always does.
let currentWatchSubject = null; // { title, subject_id, languages }
let selectedLanguageSubjectId = null; // user's pick for the current title, or null = default

function populateLanguageSelect(languages, selectedId) {
  const wrap = document.getElementById('watch-language-wrap');
  const select = document.getElementById('watch-language-select');
  if (!languages.length) {
    wrap.classList.add('hidden');
    select.innerHTML = '';
    return;
  }
  wrap.classList.remove('hidden');
  select.innerHTML =
    '<option value="">Default</option>' + languages.map((l) => `<option value="${escapeAttr(l.subject_id)}">${escapeAttr(l.name)}</option>`).join('');
  select.value = selectedId || '';
}

// Resolves (or reuses) the MovieBox subject for `title` — only to list its
// dub/language alternates, not to pin which subject get_stream_options uses.
// A title can be indexed multiple times on MovieBox (e.g. an exact-title
// listing that only has Season 1 alongside a separate "S1-S3" listing that
// actually has season 3), so unless the user explicitly picked a language,
// this returns undefined and lets get_stream_options run its own
// season/episode-aware search instead of pinning the (possibly wrong) exact-
// title match get_movie_subject found.
async function prepareMovieboxSubject(title, year) {
  if (!currentWatchSubject || currentWatchSubject.title !== title) {
    const info = await api.getMovieSubject(title, year);
    currentWatchSubject = { title, subject_id: info.subject_id, languages: info.languages };
    selectedLanguageSubjectId = null;
  }
  populateLanguageSelect(currentWatchSubject.languages, selectedLanguageSubjectId);
  return selectedLanguageSubjectId || undefined;
}

function initWatchLanguageSelect() {
  document.getElementById('watch-language-select').addEventListener('change', (e) => {
    if (!pendingPlay || !currentWatchSubject) return;
    selectedLanguageSubjectId = e.target.value || null;
    const { season, episode } = mediaPlayDetails(pendingPlay);
    loadStreamOptions(pendingPlay.title, season, episode, selectedLanguageSubjectId || undefined, pendingPlay.year);
  });
}

function initPlaybackMemory() {
  document.querySelectorAll('input[name="quality"]').forEach((el) => {
    el.addEventListener('change', (e) => {
      localStorage.setItem('trela_last_quality', e.target.value);
      updateWatchSummary();
    });
  });
}

function setDownloadUiVisible(visible) {
  document.getElementById('download-wrap').classList.toggle('hidden', !visible);
}

function setDownloadProgress(percent, statusText) {
  document.getElementById('download-progress-wrap').classList.toggle('hidden', percent === null);
  if (percent !== null) document.getElementById('download-progress-fill').style.width = `${Math.min(100, Math.max(0, percent))}%`;
  document.getElementById('download-progress-status').textContent = statusText || '';
}

// Everything Play and Download-and-play derive from a movie/series
// pendingPlay. The id is kind-prefixed (unlike the bare-title anime id) so a
// movie and an anime that happen to share a title don't overwrite each
// other, and doubles as mpv's watch_id so the eventual playback-progress
// event (see initPlaybackProgressEvents) can be matched back to this exact
// entry even after the user has navigated elsewhere. start_download in
// movplayer.rs builds the same id.
function mediaPlayDetails(play) {
  const isSeries = play.kind === 'series';
  const id = `${play.kind}:${play.title}`;
  return {
    watchId: id,
    windowTitle: isSeries ? `${play.title} S${play.season}E${play.episode}` : play.title,
    season: isSeries ? play.season : 0,
    episode: isSeries ? play.episode : 0,
    entry: {
      id,
      kind: play.kind,
      title: play.title,
      year: play.year,
      ...(isSeries ? { season: play.season, episode: play.episode } : {}),
      tmdb_id: play.tmdb_id,
      image_url: play.image_url,
    },
  };
}

function formatBytes(bytes) {
  if (!bytes) return '0 MB';
  const mb = bytes / 1024 / 1024;
  return mb > 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(0)} MB`;
}

// Some MovieBox links stream poorly (no Range support, throttled, etc.) —
// downloading the whole file first and playing the local copy is the
// resilient fallback. The download itself (and the auto-play once it
// finishes) happens server-side; see initDownloadEvents for progress.
async function startDownloadAndPlay() {
  if (!pendingPlay || (pendingPlay.kind !== 'movie' && pendingPlay.kind !== 'series')) return;
  const option = getSelectedStreamOption();
  if (!option || !isDownloadable(option)) return;

  const downloadBtn = document.getElementById('download-btn');
  const { windowTitle, season, episode, entry } = mediaPlayDetails(pendingPlay);

  downloadBtn.disabled = true;
  setDownloadProgress(0, 'Starting download...');
  try {
    // Every subtitle comes along; pick one from the player's CC menu.
    await api.startDownload(option.resource_link, pendingPlay.title, season, episode, windowTitle, option.subject_id, option.resource_id);
    // start_download spawns mpv (with the same watch_id) once the download
    // finishes, so this path needs to join Continue Watching too or its
    // progress-bar events never have an entry to update.
    saveContinueWatching(entry);
  } catch (e) {
    downloadBtn.disabled = false;
    setDownloadProgress(null, '');
    setPlayerStatus(`Error: ${e}`, { error: true });
  }
}

function initDownloadEvents() {
  onEvent('download-progress', (payload) => {
    const percent = payload.total ? (payload.downloaded / payload.total) * 100 : 0;
    const total = payload.total ? formatBytes(payload.total) : 'unknown size';
    setDownloadProgress(percent, `${formatBytes(payload.downloaded)} / ${total} · ${formatBytes(payload.bytes_per_second)}/s`);
  });
  onEvent('download-complete', (payload) => {
    setDownloadProgress(100, 'Download complete — playing...');
    updateDownloadEligibility();
    setPlayerStatus(`Downloaded to ${payload.path}`);
  });
  onEvent('download-error', (payload) => {
    setDownloadProgress(null, '');
    updateDownloadEligibility();
    setPlayerStatus(`Download error: ${payload.message}`, { error: true });
  });
}

// mpv reports position/duration once (see watch() in embed.rs) when it
// closes — keyed by watch_id, the same id saveContinueWatching already used
// for this entry, not by "whatever pendingPlay currently is" (mpv can still
// be open, and later closed, well after the user has navigated elsewhere in
// the app). "Watched it" is either playing to the end of the file, or
// stopping inside the tail, i.e. during the credits.
function isPlaybackFinished({ position_seconds: pos, duration_seconds: dur, finished }) {
  if (finished) return true;
  if (dur == null || pos == null || pos > dur) return false;
  return pos >= dur - resumeTailFor(dur);
}

// A finished item shouldn't sit in Continue Watching still pointing at the
// thing you just watched. A series rolls forward to the next episode; anything
// else just drops its progress so clicking it starts over instead of
// reopening at EOF.
//
// The roll-forward is optimistic — the same unbounded +1 that the Next Episode
// button already does (see sequentialNav) — because the only way to know a
// season's real length here is a TMDB lookup, and the API key it needs may not
// be set. So finishing a season finale can leave a card pointing one episode
// past the end.
function finishContinueWatching(watchId) {
  const entry = getContinueWatching().find((e) => e.id === watchId);
  if (!entry) return;
  const { positionSeconds, durationSeconds, ...rest } = entry;
  const episodeNumber = Number(entry.episode);
  if (entry.kind === 'series' && Number.isFinite(episodeNumber)) {
    saveContinueWatching({ ...rest, episode: episodeNumber + 1 });
  } else {
    saveContinueWatching(rest);
  }
}

function initPlaybackProgressEvents() {
  onEvent('playback-progress', (payload) => {
    if (payload.duration_seconds == null) return;
    if (isPlaybackFinished(payload)) {
      finishContinueWatching(payload.watch_id);
    } else {
      if (payload.position_seconds == null) return;
      if (payload.position_seconds > payload.duration_seconds) return;
      updateContinueWatchingProgress(payload.watch_id, payload.position_seconds, payload.duration_seconds);
    }
    renderContinueWatching();
  });
}

// ---------- Embedded player ----------

// mpv renders into a native window layered on top of the page (embed.rs);
// this keeps that window lined up with #watch-video. A native window paints
// over all HTML, so the video is hidden whenever an overlay (palette,
// notifications) is open, and clipped below the sticky header so scrolling
// never slides it over the nav.
let playerActive = false;
let lastBoundsKey = '';
let boundsFrame = 0;

function isFullscreenPlayer() {
  return document.body.classList.contains('player-fullscreen');
}

function computePlayerBounds() {
  if (!playerActive || document.getElementById('view-watching').classList.contains('hidden')) return null;
  if (document.querySelector('.dialog-backdrop:not(.hidden), .stream-dropdown:not(.hidden)')) return null;
  const slot = document.getElementById('watch-video').getBoundingClientRect();
  const fullscreen = isFullscreenPlayer();
  const top = fullscreen ? 0 : Math.max(0, document.querySelector('header.nav').getBoundingClientRect().bottom);
  // Fullscreen video covers the whole screen; while the controls are up, the
  // strip they sit in is cut out of it so they show through at the bottom.
  const controlsHeight = fullscreen && !document.body.classList.contains('pc-idle')
    ? document.getElementById('player-controls').getBoundingClientRect().height
    : 0;
  const clip = { left: 0, top, width: window.innerWidth, height: window.innerHeight - top - controlsHeight };
  const radius = fullscreen ? 0 : parseFloat(getComputedStyle(document.getElementById('watch-player')).borderTopLeftRadius) || 0;
  const px = (v) => Math.round(v * (window.devicePixelRatio || 1));
  return {
    x: px(slot.left), y: px(slot.top), width: px(slot.width), height: px(slot.height),
    clipX: px(clip.left), clipY: px(clip.top), clipWidth: px(clip.width), clipHeight: px(clip.height),
    radius: px(radius),
    // Open control-bar menus pop up over the video: cut them out of it.
    holes: [...document.querySelectorAll('.pc-menu:not(.hidden)')].map((el) => {
      const r = el.getBoundingClientRect();
      return { x: px(r.left), y: px(r.top), width: px(r.width), height: px(r.height) };
    }),
  };
}

// Coalesced to one IPC call per frame, and only when something moved.
function schedulePlayerBounds() {
  if (boundsFrame) return;
  boundsFrame = requestAnimationFrame(() => {
    boundsFrame = 0;
    const bounds = computePlayerBounds();
    const key = JSON.stringify(bounds);
    if (key === lastBoundsKey) return;
    lastBoundsKey = key;
    api.playerSetBounds(bounds).catch(() => {});
  });
}

function setPlayerFullscreen(on) {
  on = on && playerActive;
  if (isFullscreenPlayer() === on) return;
  document.body.classList.toggle('player-fullscreen', on);
  document.getElementById('player-fullscreen-btn').innerHTML = on ? ICONS.fsExit : ICONS.fsEnter;
  api.playerSetFullscreen(on).catch(() => {});
  if (on) pokeControls();
  else {
    clearTimeout(controlsIdleTimer);
    setControlsIdle(false);
  }
  schedulePlayerBounds();
}

// Fullscreen only: the controls (and the cursor) hide after a few seconds
// without mouse/keyboard activity, unless the mouse is resting on them.
const CONTROLS_IDLE_MS = 3000;
let controlsIdleTimer = 0;

function setControlsIdle(idle) {
  if (document.body.classList.contains('pc-idle') === idle) return;
  document.body.classList.toggle('pc-idle', idle);
  api.playerSetCursorHidden(idle).catch(() => {});
  schedulePlayerBounds();
}

function pokeControls() {
  if (!isFullscreenPlayer()) return;
  setControlsIdle(false);
  clearTimeout(controlsIdleTimer);
  controlsIdleTimer = setTimeout(() => {
    if (document.getElementById('player-controls').matches(':hover') || openMenuId()) pokeControls();
    else setControlsIdle(true);
  }, CONTROLS_IDLE_MS);
}

function setPlayerActive(active) {
  playerActive = active;
  document.getElementById('watch-player').classList.toggle('is-playing', active);
  if (!active) setPlayerFullscreen(false);
  schedulePlayerBounds();
}

// ---------- Embedded player: control bar ----------

// mpv's own on-screen controls are off (--osc=no); this bar, fed by mpv's
// property-change events (embed.rs forwards them as 'player-state'), is the
// player UI. Every control sends a plain mpv IPC command.
const svg = (body, extra = '') =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"${extra}>${body}</svg>`;
const ICONS = {
  play: svg('<path d="M7 4.6v14.8c0 .8.9 1.3 1.6.9l11.3-7.4a1 1 0 0 0 0-1.8L8.6 3.7c-.7-.4-1.6.1-1.6.9z"/>'),
  pause: svg('<rect x="6" y="4.5" width="4" height="15" rx="1.2"/><rect x="14" y="4.5" width="4" height="15" rx="1.2"/>'),
  volume: svg('<path d="M11 5 6.5 9H3.5v6h3L11 19z"/><path d="M15.5 9a4 4 0 0 1 0 6"/><path d="M18.5 6.5a8 8 0 0 1 0 11"/>'),
  muted: svg('<path d="M11 5 6.5 9H3.5v6h3L11 19z"/><path d="m22 9.5-5 5M17 9.5l5 5"/>'),
  fsEnter: svg('<path d="M4 9V6a2 2 0 0 1 2-2h3M20 9V6a2 2 0 0 0-2-2h-3M4 15v3a2 2 0 0 0 2 2h3M20 15v3a2 2 0 0 1-2 2h-3"/>'),
  fsExit: svg('<path d="M9 4v3a2 2 0 0 1-2 2H4M15 4v3a2 2 0 0 0 2 2h3M9 20v-3a2 2 0 0 0-2-2H4M15 20v-3a2 2 0 0 1 2-2h3"/>'),
  check: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
};

const SEEK_STEP = 10;
const VOLUME_STEP = 5;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const mpv = (...args) => api.playerCommand(...args).catch(() => {});

let ps = null; // latest mpv state for the playing session
let seekDragging = false;

function freshPlayerState() {
  return {
    pause: false, duration: 0, timePos: 0, cacheTime: 0, buffering: false, seeking: false,
    volume: 100, mute: false, speed: 1, tracks: [], chapters: [], subChoiceMade: false,
  };
}

function formatClock(seconds) {
  const t = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${String(m).padStart(2, '0')}:${sec}`;
}

function renderSeek(position = ps.timePos) {
  const seek = document.getElementById('pc-seek');
  const dur = ps.duration || 0;
  seek.max = String(dur);
  seek.disabled = !dur;
  if (!seekDragging) seek.value = String(position);
  const pct = (v) => (dur ? `${Math.min(100, Math.max(0, (v / dur) * 100))}%` : '0%');
  document.getElementById('pc-played').style.width = pct(position);
  document.getElementById('pc-buffered').style.width = pct(Math.max(position, ps.cacheTime || 0));
  document.getElementById('pc-time-cur').textContent = formatClock(position);
  document.getElementById('pc-time-dur').textContent = dur ? formatClock(dur) : '--:--';
}

// Chapter starts (intro/OP/ED/...) split the track into segments, drawn as gaps.
function renderChapters() {
  const dur = ps.duration || 0;
  const starts = dur ? ps.chapters.map((c) => c.time).filter((t) => t > 0.5 && t < dur - 0.5) : [];
  document.getElementById('pc-chapters').innerHTML = starts
    .map((t) => `<span class="pc-chapter-gap" style="left:${(t / dur) * 100}%"></span>`)
    .join('');
}

function renderPlayButton() {
  const btn = document.getElementById('pc-play');
  btn.innerHTML = ps.pause ? ICONS.play : ICONS.pause;
  btn.title = ps.pause ? 'Play (Space)' : 'Pause (Space)';
  btn.setAttribute('aria-label', ps.pause ? 'Play' : 'Pause');
}

function renderVolume() {
  const silent = ps.mute || ps.volume === 0;
  const btn = document.getElementById('pc-mute');
  btn.innerHTML = silent ? ICONS.muted : ICONS.volume;
  btn.title = ps.mute ? 'Unmute (M)' : 'Mute (M)';
  const input = document.getElementById('pc-volume');
  input.value = String(Math.round(ps.volume));
  input.style.setProperty('--fill', `${ps.mute ? 0 : Math.min(100, ps.volume)}%`);
}

function trackLabel(t) {
  const lang = t.lang ? t.lang.toUpperCase() : '';
  if (t.title && lang && !t.title.toUpperCase().includes(lang)) return `${t.title} (${lang})`;
  return t.title || lang || `Track ${t.id}`;
}

// ----- pop-up menus (subtitles / audio / settings) -----

function openMenuId() {
  return document.querySelector('.pc-menu:not(.hidden)')?.id || null;
}

function closeMenus() {
  document.querySelectorAll('.pc-menu:not(.hidden)').forEach((m) => m.classList.add('hidden'));
  document.querySelectorAll('.pc-btn[data-menu]').forEach((b) => b.classList.remove('is-open'));
  schedulePlayerBounds();
}

function toggleMenu(id) {
  const wasOpen = openMenuId() === id;
  closeMenus();
  if (wasOpen) return;
  document.getElementById(id).classList.remove('hidden');
  document.querySelector(`.pc-btn[data-menu="${id}"]`).classList.add('is-open');
  schedulePlayerBounds();
}

// items: [{ value, label, selected }]
function renderMenu(id, heading, items) {
  document.getElementById(id).innerHTML =
    `<div class="pc-menu-heading">${escapeAttr(heading)}</div>` +
    (items.length
      ? items.map((it) => `<button type="button" class="pc-menu-item${it.selected ? ' is-selected' : ''}" role="menuitemradio" aria-checked="${it.selected}" data-value="${escapeAttr(String(it.value))}"><span class="pc-menu-check">${ICONS.check}</span><span class="pc-menu-label">${escapeAttr(it.label)}</span></button>`).join('')
      : '<div class="pc-menu-empty">None available</div>');
}

// The last subtitle picked (by label, since track ids differ per file) is
// picked again automatically when a new video offers the same one.
// Re-checked on every track-list update, not just the first: MovieBox's
// subtitles are added one sub-add at a time after playback starts, so the
// remembered one is often not in the first list that has any subtitles.
// Stops once it has applied, or once the user picked something themselves.
function applyRememberedSubtitle(subs) {
  if (ps.subChoiceMade || subs.some((t) => t.selected)) return;
  const remembered = localStorage.getItem('trela_sub_label');
  if (!remembered || remembered === 'no') return;
  const match = subs.find((t) => trackLabel(t) === remembered);
  if (!match) return;
  ps.subChoiceMade = true;
  mpv('set_property', 'sid', match.id);
}

function renderTracks() {
  const subs = ps.tracks.filter((t) => t.type === 'sub');
  const audio = ps.tracks.filter((t) => t.type === 'audio');
  renderMenu('pc-sub-menu', 'Subtitles', [
    { value: 'no', label: 'Off', selected: !subs.some((t) => t.selected) },
    ...subs.map((t) => ({ value: t.id, label: trackLabel(t), selected: !!t.selected })),
  ]);
  document.getElementById('pc-sub-btn').classList.toggle('is-active', subs.some((t) => t.selected));
  renderMenu('pc-audio-menu', 'Audio', audio.map((t) => ({ value: t.id, label: trackLabel(t), selected: !!t.selected })));
  document.getElementById('pc-audio-anchor').classList.toggle('hidden', audio.length < 2);
  applyRememberedSubtitle(subs);
}

function renderSpeedMenu() {
  renderMenu('pc-settings-menu', 'Playback speed', SPEEDS.map((v) => ({ value: v, label: v === 1 ? 'Normal' : `${v}×`, selected: v === ps.speed })));
}

function renderBuffering() {
  document.getElementById('pc-buffering').classList.toggle('hidden', !(ps.buffering || (ps.seeking && !ps.pause)));
}

function onPlayerState({ name, data }) {
  if (!ps) return;
  switch (name) {
    case 'pause': ps.pause = !!data; renderPlayButton(); renderBuffering(); break;
    case 'duration': ps.duration = data || 0; renderSeek(); renderChapters(); break;
    case 'time-pos': if (data != null) { ps.timePos = data; renderSeek(); } break;
    case 'demuxer-cache-time': ps.cacheTime = data || 0; renderSeek(); break;
    case 'paused-for-cache': ps.buffering = !!data; renderBuffering(); break;
    case 'seeking': ps.seeking = !!data; renderBuffering(); break;
    case 'volume': if (data != null) { ps.volume = data; renderVolume(); } break;
    case 'mute': ps.mute = !!data; renderVolume(); break;
    case 'speed': if (data != null) { ps.speed = data; renderSpeedMenu(); } break;
    case 'track-list': ps.tracks = Array.isArray(data) ? data : []; renderTracks(); break;
    case 'chapter-list': ps.chapters = Array.isArray(data) ? data : []; renderChapters(); break;
  }
}

// What's playing, shown in the bar: set by enterWatching for each title.
let nowPlayingInfo = { sub: '', main: '', chip: '' };

function renderNowPlaying() {
  document.getElementById('pc-title-sub').textContent = nowPlayingInfo.sub;
  document.getElementById('pc-title-main').textContent = nowPlayingInfo.main;
  const chip = document.getElementById('pc-ep-chip');
  chip.textContent = nowPlayingInfo.chip;
  chip.classList.toggle('hidden', !nowPlayingInfo.chip);
  document.getElementById('pc-next').classList.toggle('hidden', !currentEpisodeNav?.onNext);
}

function resetPlayerControls() {
  ps = freshPlayerState();
  seekDragging = false;
  closeMenus();
  renderSeek();
  renderChapters();
  renderPlayButton();
  renderVolume();
  renderTracks();
  renderSpeedMenu();
  renderBuffering();
  renderNowPlaying();
}

// +exact: a plain relative seek snaps to the nearest keyframe, which can be
// several seconds off in either direction.
function seekBy(seconds) {
  mpv('seek', seconds, 'relative+exact');
}

function setVolume(volume) {
  const v = Math.min(100, Math.max(0, Math.round(volume)));
  try { localStorage.setItem('trela_volume', String(v)); } catch { /* not essential */ }
  // Applied locally right away: holding ↓ fires faster than mpv echoes back.
  if (ps) {
    ps.volume = v;
    renderVolume();
  }
  mpv('set_property', 'volume', v);
  if (ps?.mute && v > 0) mpv('set_property', 'mute', false);
}

// Next episode from the bar keeps watching: it opens the next episode and
// presses Play as soon as that episode's sources are ready.
let autoplayPending = false;
function maybeAutoplay() {
  if (!autoplayPending || document.getElementById('play-btn').disabled) return;
  autoplayPending = false;
  startPlayback();
}

function initPlayerControls() {
  document.getElementById('pc-play').addEventListener('click', () => mpv('cycle', 'pause'));
  document.getElementById('pc-back').addEventListener('click', () => seekBy(-SEEK_STEP));
  document.getElementById('pc-fwd').addEventListener('click', () => seekBy(SEEK_STEP));
  document.getElementById('pc-mute').addEventListener('click', () => mpv('cycle', 'mute'));
  document.getElementById('pc-volume').addEventListener('input', (e) => setVolume(Number(e.target.value)));
  document.getElementById('pc-next').addEventListener('click', () => {
    if (!currentEpisodeNav?.onNext) return;
    autoplayPending = true;
    currentEpisodeNav.onNext();
    maybeAutoplay();
  });

  document.querySelectorAll('.pc-btn[data-menu]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMenu(btn.dataset.menu);
    })
  );
  const onPick = {
    'pc-sub-menu': (value, label) => {
      if (ps) ps.subChoiceMade = true;
      mpv('set_property', 'sid', value === 'no' ? 'no' : Number(value));
      try { localStorage.setItem('trela_sub_label', value === 'no' ? 'no' : label); } catch { /* not essential */ }
    },
    'pc-audio-menu': (value) => mpv('set_property', 'aid', Number(value)),
    'pc-settings-menu': (value) => mpv('set_property', 'speed', Number(value)),
  };
  Object.entries(onPick).forEach(([id, pick]) =>
    document.getElementById(id).addEventListener('click', (e) => {
      const item = e.target.closest('.pc-menu-item');
      if (!item) return;
      pick(item.dataset.value, item.querySelector('.pc-menu-label').textContent);
      closeMenus();
    })
  );
  document.addEventListener('click', (e) => {
    if (openMenuId() && !e.target.closest('.pc-menu-anchor')) closeMenus();
  });

  // Dragging only previews (time label + fill); the seek happens on release.
  const seek = document.getElementById('pc-seek');
  seek.addEventListener('input', () => {
    seekDragging = true;
    renderSeek(Number(seek.value));
  });
  seek.addEventListener('change', () => {
    seekDragging = false;
    mpv('seek', Number(seek.value), 'absolute');
  });

  // Hover tooltip with the time under the cursor.
  const wrap = document.getElementById('pc-seek-wrap');
  const tip = document.getElementById('pc-seek-tip');
  wrap.addEventListener('mousemove', (e) => {
    if (!ps?.duration) return;
    const rect = wrap.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    tip.textContent = formatClock(ratio * ps.duration);
    tip.style.left = `${ratio * 100}%`;
    tip.classList.remove('hidden');
  });
  wrap.addEventListener('mouseleave', () => tip.classList.add('hidden'));

  // Keyboard focus never moves into the video (embed.rs), so these work
  // whenever the Watching page is up and playing.
  document.addEventListener('keydown', (e) => {
    if (!playerActive || document.getElementById('view-watching').classList.contains('hidden')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const el = e.target instanceof Element ? e.target : null;
    if (el?.closest('input:not([type="range"]), select, textarea, [contenteditable="true"]')) return;
    if (el?.closest('button') && (e.key === ' ' || e.key === 'Enter')) return; // let buttons click
    const actions = {
      ' ': () => mpv('cycle', 'pause'),
      k: () => mpv('cycle', 'pause'),
      ArrowLeft: () => seekBy(-SEEK_STEP),
      ArrowRight: () => seekBy(SEEK_STEP),
      j: () => seekBy(-SEEK_STEP),
      l: () => seekBy(SEEK_STEP),
      ArrowUp: () => setVolume((ps?.volume ?? 100) + VOLUME_STEP),
      ArrowDown: () => setVolume((ps?.volume ?? 100) - VOLUME_STEP),
      m: () => mpv('cycle', 'mute'),
      f: () => setPlayerFullscreen(!isFullscreenPlayer()),
    };
    const action = actions[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!action) return;
    e.preventDefault();
    pokeControls();
    action();
  });

  document.getElementById('player-fullscreen-btn').innerHTML = ICONS.fsEnter;
  resetPlayerControls();
}

function initEmbeddedPlayer() {
  onEvent('player-started', () => {
    // Download & Play starts mpv whenever the download finishes, which can
    // be after the user wandered off the Watching page.
    if (document.getElementById('view-watching').classList.contains('hidden')) showView('watching');
    resetPlayerControls();
    const savedVolume = Number(localStorage.getItem('trela_volume'));
    if (localStorage.getItem('trela_volume') !== null && Number.isFinite(savedVolume)) mpv('set_property', 'volume', savedVolume);
    setPlayerActive(true);
  });
  onEvent('player-closed', () => {
    setPlayerActive(false);
    setPlayerStatus('Playback ended — press Play to watch again');
  });
  onEvent('player-state', onPlayerState);
  // Double-click on the video (embed.rs host_proc; a single click pauses there).
  onEvent('player-fullscreen', (mode) => setPlayerFullscreen(mode === 'toggle' ? !isFullscreenPlayer() : mode === 'on'));
  // Mouse moved over / clicked the video. A click also releases focus from
  // whatever control was last used (e.g. the CC menu), so Space and the
  // arrow keys go back to controlling playback.
  onEvent('player-activity', (kind) => {
    if (kind === 'click') {
      closeMenus();
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    }
    pokeControls();
  });
  document.getElementById('player-controls').addEventListener('mousemove', pokeControls);

  document.getElementById('player-stop-btn').addEventListener('click', () => api.playerStop().catch(() => {}));
  document.getElementById('player-fullscreen-btn').addEventListener('click', () => setPlayerFullscreen(!isFullscreenPlayer()));
  // Esc closes an open menu first, then leaves fullscreen.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (openMenuId()) closeMenus();
    else setPlayerFullscreen(false);
  });
  initPlayerControls();

  new ResizeObserver(schedulePlayerBounds).observe(document.getElementById('watch-video'));
  window.addEventListener('scroll', schedulePlayerBounds, { passive: true });
  window.addEventListener('resize', schedulePlayerBounds);
  // Views, overlays and the playing state are all class toggles.
  new MutationObserver(schedulePlayerBounds).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
}

// target: a view name to show, or a function that opens the page itself (a
// resumed entry's Details page has to be built, not just shown).
let watchingBackAction = null;
function setWatchingBackTarget(target, crumbTitle) {
  const btn = document.getElementById('watching-back-btn');
  watchingBackAction = typeof target === 'function' ? target : null;
  btn.dataset.back = watchingBackAction ? '' : target;
  btn.innerHTML = crumbTitle ? `&larr; ${crumbTitle}` : '&larr; Back';
}

// Navigates to the Watching page for the chosen episode but does not start
// playback yet — the user picks a quality and clicks Play, so the
// resolution choice stays a real GUI control instead of a terminal menu.
let currentEpisodeNav = null;
function setEpisodeNav(nav) {
  currentEpisodeNav = nav;
  const wrap = document.getElementById('episode-nav');
  const prevBtn = document.getElementById('episode-prev-btn');
  const nextBtn = document.getElementById('episode-next-btn');
  wrap.classList.toggle('hidden', !nav);
  if (!nav) return;
  prevBtn.disabled = !nav.onPrev;
  nextBtn.disabled = !nav.onNext;
  prevBtn.onclick = nav.onPrev;
  nextBtn.onclick = nav.onNext;
}

// Builds Prev/Next handlers from the full episode-number list a page already
// fetched, so the Watching page can step between episodes without a round
// trip back to Details.
function buildEpisodeNav(numbers, current, onGo) {
  const i = numbers.indexOf(current);
  if (i === -1) return null;
  return {
    onPrev: i > 0 ? () => onGo(numbers[i - 1]) : null,
    onNext: i < numbers.length - 1 ? () => onGo(numbers[i + 1]) : null,
  };
}

// Fallback for when the full episode-number list isn't known (Continue
// Watching / hero resume skip Details, so they never fetch one) — just
// steps +/-1. An invalid episode already surfaces a clear error from
// watchEpisode/get_stream_options, so Next has no need to know the real
// upper bound. Preserves `current`'s type (anime episode numbers are
// strings, series episode numbers are plain numbers).
function sequentialNav(current, onGo) {
  const n = Number(current);
  if (!Number.isFinite(n)) return null;
  const cast = (v) => (typeof current === 'string' ? String(v) : v);
  return { onPrev: n > 1 ? () => onGo(cast(n - 1)) : null, onNext: () => onGo(cast(n + 1)) };
}

function nowPlayingFor(play, title) {
  if (play.kind === 'anime') {
    const total = play.anime.episodes;
    return { sub: title, main: `Episode ${play.episodeNum}`, chip: `EP ${play.episodeNum}${total ? ` / ${total}` : ''}` };
  }
  if (play.kind === 'series') return { sub: title, main: `Season ${play.season}, Episode ${play.episode}`, chip: `S${play.season} · E${play.episode}` };
  return { sub: [play.year, 'Movie'].filter(Boolean).join(' · '), main: title, chip: '' };
}

function enterWatching(play, { showQuality = false, backTarget, crumbTitle, kicker, title, quality, nav }) {
  // A different title/episode: stop whatever is still playing for the last one.
  api.playerStop().catch(() => {});
  pendingPlay = play;
  setQualitySelectorVisible(showQuality);
  setStreamOptionsVisible(!showQuality);
  setDownloadUiVisible(!showQuality);
  document.getElementById('watch-language-wrap').classList.add('hidden');
  // Movie/series playability isn't known yet — resolving the MovieBox
  // subject/stream options is async, so Play/Download start disabled and
  // loadStreamOptions re-enables them once real data has loaded for this
  // title (otherwise a click during that gap could act on the previous
  // title's stale stream options).
  document.getElementById('download-btn').disabled = true;
  setDownloadProgress(null, '');
  setWatchingBackTarget(backTarget, crumbTitle);
  showView('watching');

  document.getElementById('watch-kicker-row').classList.toggle('hidden', !kicker);
  document.getElementById('watch-kicker-text').textContent = kicker || '';
  document.getElementById('watch-title').textContent = title;
  if (showQuality) setSelectedQuality(quality || getLastQuality() || 'best');

  document.getElementById('play-btn').disabled = !showQuality;
  setPlayerStatus(showQuality ? 'Ready to play' : 'Loading sources...');
  setEpisodeNav(nav || null);
  nowPlayingInfo = nowPlayingFor(play, title);
  renderNowPlaying();
  applySettingsOpenState();
  updateWatchSummary();
}

// backOverride: { target, label } — see selectSeriesEpisodeToWatch's comment,
// same reasoning applies here for a resumed anime's Next/Prev Episode clicks.
// ---------- Watching: episode strip + sidebar (poster card, recommendations) ----------

// url('...') inside a double-quoted attribute: escapeAttr covers & " < >, but
// not the apostrophe that would close the CSS string early.
const cssUrl = (url) => `url('${escapeAttr(String(url).replace(/'/g, '%27'))}')`;

// Renders a horizontal, scroll-snapped strip of episode cards from a list of
// { episode_number, still_url?, is_fallback?, runtime? } — shared by anime
// (AniList per-episode art when it's trustworthy, else the show's cover under
// a dark overlay: is_fallback) and series (real TMDB stills/runtime, never a
// fallback). `current` marks the one whose page is open right now; there's no
// per-episode watched history stored anywhere in the app, so every other
// card is left unlabeled rather than guessing at past viewing.
function renderEpisodeTrack(episodes, current, { ariaLabel, sub, onSelect }) {
  const track = document.getElementById('watch-episode-track');
  track.innerHTML = episodes
    .map((ep) => {
      const isCurrent = ep.episode_number === current;
      const style = ep.still_url ? ` style="background-image:${cssUrl(ep.still_url)}"` : '';
      const unaired = ep.is_unaired && !isCurrent;
      return `
        <div class="watch-ep-card${isCurrent ? ' is-current' : ''}${unaired ? ' is-unaired' : ''}" data-episode="${ep.episode_number}" role="button" tabindex="${unaired ? -1 : 0}"${unaired ? ' aria-disabled="true"' : ''} aria-current="${isCurrent ? 'true' : 'false'}" aria-label="${escapeAttr(ariaLabel(ep, isCurrent))}">
          <div class="watch-ep-thumb${ep.is_fallback ? ' is-fallback' : ''}"${style}>
            <span class="watch-ep-badge watch-ep-num">${ep.episode_number}</span>
            ${isCurrent ? '<span class="watch-ep-badge watch-ep-state">Playing</span>' : ''}
            <div class="watch-ep-progress-track"><div class="watch-ep-progress-fill" style="width:${isCurrent ? 100 : 0}%"></div></div>
          </div>
          <div class="watch-ep-meta">
            <div class="watch-ep-title">Episode ${ep.episode_number}</div>
            <div class="watch-ep-sub">${escapeAttr(sub(ep, isCurrent))}</div>
          </div>
        </div>`;
    })
    .join('');
  track.querySelectorAll('.watch-ep-card:not(.is-unaired)').forEach((card) => {
    card.addEventListener('click', () => onSelect(card.dataset.episode));
  });
  // scrollLeft, never scrollIntoView — the latter can drag ancestor scroll
  // containers (the page itself) along with it.
  const currentCard = track.querySelector('.watch-ep-card.is-current');
  if (currentCard) track.scrollLeft = Math.max(0, currentCard.offsetLeft - (track.clientWidth - currentCard.clientWidth) / 2);
}

const animeStillsCache = new Map(); // anilist id -> string[] ([] = nothing trustworthy)
async function getCachedAnimeStills(id) {
  if (!animeStillsCache.has(id)) {
    try {
      animeStillsCache.set(id, await api.getAnimeEpisodeStills(id));
    } catch (e) {
      // Never fatal: without stills the strip just renders cover-art cards.
      // Uncached, so a transient failure doesn't degrade the title all session.
      return [];
    }
  }
  return animeStillsCache.get(id);
}

let animeStillsRequestId = 0;

// AniList only has per-episode art when its franchise-level episode list
// matches this entry exactly (see stills_if_complete in anilist.rs); every
// other case falls back to the show's own cover under a dark overlay, so the
// track is built once, after the lookup, rather than flashing bare cards
// first. Hidden entirely without an episode count (shallow Continue
// Watching/Recent Episodes entries never carry one).
async function renderAnimeEpisodeStrip(anime, episodeNum, goTo) {
  const section = document.getElementById('watch-episodes');
  const { total, released } = animeEpisodeCounts(anime);
  if (!total) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  document.getElementById('watch-episodes-season-pills').innerHTML = '';
  const countEl = document.getElementById('watch-episodes-count');
  countEl.textContent = released < total
    ? `${released} of ${total} episodes out`
    : `${total} episode${total === 1 ? '' : 's'}`;
  countEl.classList.remove('hidden');
  // Synchronously, before the await: nothing else clears the track, so the
  // previous title's cards would otherwise sit there — "Playing" badge on the
  // wrong episode — for the whole round trip.
  document.getElementById('watch-episode-track').innerHTML = '';
  // Callers don't await this render (see selectEpisode), so two episode
  // clicks race; last one wins, same as streamOptionsRequestId above.
  const requestId = ++animeStillsRequestId;
  const fetched = anime.id ? await getCachedAnimeStills(anime.id) : [];
  if (requestId !== animeStillsRequestId) return;
  // The backend counted episodes from its own read of AniList; if that count
  // disagrees with this one, a per-card `stills[i] ||` would mix real stills
  // and fallbacks — the exact state the all-or-nothing rule exists to avoid.
  const stills = fetched.length === total ? fetched : [];
  const episodes = Array.from({ length: total }, (_, i) => ({
    episode_number: String(i + 1),
    still_url: stills[i] || anime.image_url,
    is_fallback: !stills[i],
    is_unaired: i >= released,
  }));
  renderEpisodeTrack(episodes, String(episodeNum), {
    ariaLabel: (ep, isCurrent) => `Episode ${ep.episode_number}${isCurrent ? ' — Now playing' : ep.is_unaired ? ' — Not released yet' : ''}`,
    sub: (ep, isCurrent) => (isCurrent ? 'Now playing' : ep.is_unaired ? 'Not released yet' : ''),
    onSelect: goTo,
  });
}

const seasonsCache = new Map(); // tmdb_id -> TvSeason[]
async function getCachedSeasons(tmdbId, apiKey) {
  if (!seasonsCache.has(tmdbId)) seasonsCache.set(tmdbId, await api.getTvSeasons(tmdbId, apiKey));
  return seasonsCache.get(tmdbId);
}

// jumpTo(seasonNumber, episodeNumber) performs a real navigation (same as
// clicking an episode on the Details page); season pills only change which
// season's episodes the strip is *browsing* and don't navigate by themselves.
async function renderSeriesEpisodeStrip(series, season, episode, jumpTo) {
  const section = document.getElementById('watch-episodes');
  section.classList.remove('hidden');
  document.getElementById('watch-episodes-count').classList.add('hidden');
  const pillsEl = document.getElementById('watch-episodes-season-pills');
  const track = document.getElementById('watch-episode-track');

  const showSeason = async (browsedSeason) => {
    try {
      const episodes = (await api.getSeasonEpisodes(series.tmdb_id, browsedSeason, getTmdbKey()))
        .map((ep) => ({ ...ep, is_unaired: isEpisodeUnaired(ep) }));
      track.scrollLeft = 0;
      // "Airs Oct 15" when TMDB has a date, so the greyed card says when.
      const unairedLabel = (ep) => (ep.air_date
        ? `Airs ${new Date(`${ep.air_date}T00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`
        : 'Not released yet');
      renderEpisodeTrack(episodes, browsedSeason === season ? episode : -1, {
        ariaLabel: (ep, isCurrent) =>
          `Season ${browsedSeason}, episode ${ep.episode_number}${isCurrent ? ' — Now playing' : ep.is_unaired ? ` — ${unairedLabel(ep)}` : ep.runtime ? ` — Not watched · ${ep.runtime} min` : ' — Not watched'}`,
        sub: (ep, isCurrent) => (isCurrent ? 'Now playing' : ep.is_unaired ? unairedLabel(ep) : ep.runtime ? `${ep.runtime} min` : ''),
        onSelect: (num) => jumpTo(browsedSeason, Number(num)),
      });
    } catch (e) {
      section.classList.add('hidden');
    }
  };

  try {
    const seasons = await getCachedSeasons(series.tmdb_id, getTmdbKey());
    pillsEl.innerHTML = seasons
      .map(
        (s) =>
          `<span role="button" tabindex="0" class="watch-season-pill${s.season_number === season ? ' active' : ''}" data-season="${s.season_number}">${escapeAttr(s.name || 'Season ' + s.season_number)}</span>`
      )
      .join('');
    pillsEl.querySelectorAll('.watch-season-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        pillsEl.querySelectorAll('.watch-season-pill').forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        showSeason(Number(pill.dataset.season));
      });
    });
    // The pill row scrolls sideways, so season 29 of 29 would start out of
    // view. Centre it by hand: scrollIntoView would also scroll the page.
    const active = pillsEl.querySelector('.watch-season-pill.active');
    if (active) {
      const offset = active.getBoundingClientRect().left - pillsEl.getBoundingClientRect().left;
      pillsEl.scrollLeft += offset - (pillsEl.clientWidth - active.offsetWidth) / 2;
    }
  } catch (e) {
    pillsEl.innerHTML = '';
  }
  showSeason(season);
}

function renderWatchPosterCard({ title, imageUrl, rating, metaLine, genres }) {
  document.getElementById('watch-poster-img').style.backgroundImage = imageUrl ? `url('${imageUrl}')` : '';
  const ratingEl = document.getElementById('watch-rating-chip');
  ratingEl.textContent = rating || '';
  ratingEl.classList.toggle('hidden', !rating);
  document.getElementById('watch-side-title').textContent = title;
  document.getElementById('watch-side-meta').textContent = metaLine;
  document.getElementById('watch-side-tags').innerHTML = (genres || [])
    .slice(0, 3)
    .map((g) => `<span class="tag tag-accent">${escapeAttr(g)}</span>`)
    .join('');
}

function watchRecRowHtml(item, metaText) {
  return `
    <div class="watch-rec-row" role="button" tabindex="0" aria-label="${escapeAttr(item.title)}">
      <div class="watch-rec-thumb" style="${item.image_url ? `background-image:url('${item.image_url}')` : ''}"></div>
      <div class="watch-rec-info">
        <div class="watch-rec-title">${escapeAttr(item.title)}</div>
        <div class="watch-rec-meta">${escapeAttr(metaText)}</div>
      </div>
    </div>`;
}

// Hidden entirely below 2 results rather than padding the list out with
// nothing to show.
function renderWatchRecs(items, metaFor, onSelect) {
  const section = document.getElementById('watch-recs-section');
  const list = document.getElementById('watch-recs-list');
  if (!items || items.length < 2) {
    section.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  section.classList.remove('hidden');
  const shown = items.slice(0, 4);
  list.innerHTML = shown.map((item) => watchRecRowHtml(item, metaFor(item))).join('');
  list.querySelectorAll('.watch-rec-row').forEach((row, i) => {
    row.addEventListener('click', () => onSelect(shown[i]));
  });
}

async function loadWatchAnimeRecs(id) {
  try {
    const items = await api.getAnimeRecommendations(id);
    renderWatchRecs(items, (item) => animeSubParts(item, 'eps').join(' · '), selectAnime);
  } catch (e) {
    renderWatchRecs([], null, null);
  }
}

async function loadWatchMediaRecs(mediaType, tmdbId, onSelect) {
  try {
    const items = await api.getRecommendations(mediaType, tmdbId, getTmdbKey());
    renderWatchRecs(items, (item) => movieSubParts(item).join(' · '), onSelect);
  } catch (e) {
    renderWatchRecs([], null, null);
  }
}

function selectEpisode(anime, episodeNum, quality, episodeNumbers, backOverride) {
  const goTo = (num) => selectEpisode(anime, num, undefined, episodeNumbers, backOverride);
  const nav = episodeNumbers ? buildEpisodeNav(episodeNumbers, episodeNum, goTo) : sequentialNav(episodeNum, goTo);
  enterWatching(
    { kind: 'anime', anime, episodeNum },
    {
      showQuality: true,
      backTarget: backOverride?.target || 'details',
      crumbTitle: backOverride?.label || anime.title,
      kicker: anime.episodes ? `Episode ${episodeNum} of ${anime.episodes}` : `Episode ${episodeNum}`,
      title: anime.title,
      quality,
      nav,
    }
  );
  renderAnimeEpisodeStrip(anime, episodeNum, goTo);
  renderWatchPosterCard({
    title: anime.title,
    imageUrl: anime.image_url,
    rating: anime.score,
    metaLine: [anime.episodes ? `${anime.episodes} eps` : capitalize(anime.status || ''), 'Anime'].filter(Boolean).join(' · '),
    genres: anime.genres,
  });
  if (anime.id) loadWatchAnimeRecs(anime.id);
  else renderWatchRecs([], null, null);
  if (!anime.image_url) fillMissingAnimeCover(anime);
}

// A Continue Watching entry saved before the cover was known has none, and
// every resume would save it back the same way. Look it up once: the poster
// card shows it now, and the entry stores it the next time playback starts.
async function fillMissingAnimeCover(anime) {
  const info = await cachedAnimeInfo(anime.title).catch(() => null);
  if (!info?.image_url || pendingPlay?.anime !== anime) return;
  anime.image_url = info.image_url;
  document.getElementById('watch-poster-img').style.backgroundImage = `url('${info.image_url}')`;
}

// backOverride: { target, label } — see selectSeriesEpisodeToWatch.
async function selectMovieToWatch(movie, resumeSeconds, backOverride) {
  enterWatching(
    { kind: 'movie', title: movie.title, year: movie.year, tmdb_id: movie.tmdb_id, image_url: movie.image_url, resumeSeconds },
    { backTarget: backOverride?.target || 'movie-details', crumbTitle: backOverride?.label || movie.title, title: movie.title }
  );
  document.getElementById('watch-episodes').classList.add('hidden');
  renderWatchPosterCard({
    title: movie.title,
    imageUrl: movie.image_url,
    rating: movie.rating ? movie.rating.toFixed(1) : '',
    metaLine: [movie.year, 'Movie'].filter(Boolean).join(' · '),
    genres: movie.genres,
  });
  if (movie.tmdb_id) loadWatchMediaRecs('movie', movie.tmdb_id, selectMovie);
  else renderWatchRecs([], null, null);
  // Dub/language picking is MovieBox-specific machinery, but MovieBox is
  // always one of the merged sources now, so this always runs. null (not
  // undefined) specifically means "MovieBox search just failed" — see
  // loadStreamOptions, which uses that to skip a second, identical,
  // guaranteed-to-fail MovieBox attempt instead of quietly re-running it.
  const subjectId = await prepareMovieboxSubject(movie.title, movie.year).catch(() => null);
  loadStreamOptions(movie.title, 0, 0, subjectId, movie.year);
}

// backOverride: { target, label } — resumeContinueWatching passes this to
// keep Back pointed at Home across every subsequent Next/Prev Episode click
// too, not just the episode it resumed. Without threading it through goTo,
// each Next Episode click rebuilds this page via a plain selectSeriesEpisodeToWatch
// call with no override, which used to silently reset Back to Series Details.
async function selectSeriesEpisodeToWatch(series, season, episode, episodeNumbers, backOverride, resumeSeconds) {
  const goTo = (num) => selectSeriesEpisodeToWatch(series, season, num, episodeNumbers, backOverride);
  const nav = episodeNumbers ? buildEpisodeNav(episodeNumbers, episode, goTo) : sequentialNav(episode, goTo);
  enterWatching(
    { kind: 'series', title: series.title, season, episode, year: series.year, tmdb_id: series.tmdb_id, image_url: series.image_url, resumeSeconds },
    {
      backTarget: backOverride?.target || 'series-details',
      crumbTitle: backOverride?.label || series.title,
      kicker: `Season ${season} · Episode ${episode}`,
      title: series.title,
      nav,
    }
  );
  const jumpTo = (seasonNum, num) => selectSeriesEpisodeToWatch(series, seasonNum, num, undefined, backOverride);
  if (series.tmdb_id) {
    renderSeriesEpisodeStrip(series, season, episode, jumpTo);
    loadWatchMediaRecs('tv', series.tmdb_id, selectSeries);
  } else {
    document.getElementById('watch-episodes').classList.add('hidden');
    renderWatchRecs([], null, null);
  }
  renderWatchPosterCard({
    title: series.title,
    imageUrl: series.image_url,
    rating: series.rating ? series.rating.toFixed(1) : '',
    metaLine: [series.year, 'Series'].filter(Boolean).join(' · '),
    genres: series.genres,
  });
  // null vs undefined: see selectMovieToWatch's identical line.
  const subjectId = await prepareMovieboxSubject(series.title, series.year).catch(() => null);
  loadStreamOptions(series.title, season, episode, subjectId, series.year);
}

// Caches which of ani-cli's own search results is actually the right one for
// a title (and its real episode numbering) so stepping between episodes of
// the same show doesn't re-resolve every time — a different title always does.
let currentAnimeResolution = null; // { title, query, index, episodes }

// A null result (provider reachable, genuinely no matching title) and a
// thrown error (provider unreachable/down/blocked — see curl_impersonate_get
// in anidb.rs) used to both collapse into the same generic "not found"
// message here, which misreports a site outage as "this title doesn't
// exist". Only null is handled here now; a real error is left to propagate
// to startPlayback's own catch, same as every other real failure in that
// function, so the actual reason reaches the user.
async function resolveAnimeForPlayback(title, expectedEpisodes, isReleasing) {
  if (currentAnimeResolution && currentAnimeResolution.title === title) return currentAnimeResolution;
  const resolved = await api.resolveAnime(title, expectedEpisodes, isReleasing);
  if (!resolved) return null;
  currentAnimeResolution = { title, ...resolved };
  return currentAnimeResolution;
}

async function startPlayback() {
  if (!pendingPlay) return;
  // play-btn is only disabled while sources are loading (see
  // loadStreamOptions) — reuse that same flag as a re-entrancy guard so a
  // fast double-click can't fire two watch_episode/play_stream calls (two
  // mpv sessions racing) while the first one is still awaiting.
  const playBtn = document.getElementById('play-btn');
  if (playBtn.disabled) return;
  playBtn.disabled = true;

  try {
    if (pendingPlay.kind === 'anime') {
      const { anime, episodeNum } = pendingPlay;
      const quality = getSelectedQuality();
      setPlayerStatus('Resolving...');
      const resolved = await resolveAnimeForPlayback(anime.title, anime.episodes, anime.status === 'Currently airing');
      if (!resolved) {
        setPlayerStatus(`Could not find "${anime.title}" — ani-cli's source doesn't have a match.`, { error: true });
        return;
      }
      // A known AniList episode count means the button clicked was local
      // (1..count) and needs mapping to the real numbering resolveAnime
      // found for the matching entry (which can be global across seasons —
      // season 6 episode 1 is really "episode 111" for some shows). Without
      // a known count (Continue Watching resume, Recent Episodes) episodeNum
      // is already whatever real number was used last time.
      let realEpisode = episodeNum;
      if (anime.episodes && resolved.episodes.length) {
        const real = resolved.episodes[Number(episodeNum) - 1];
        if (real) realEpisode = real.number;
      }
      setPlayerStatus(`Loading Episode ${episodeNum}...`);
      const result = await api.watchEpisode(resolved.query, resolved.index, realEpisode, quality);
      setPlayerStatus(`<strong>Episode ${episodeNum}</strong><br/>${result}`, { html: true });
      // Store the real (already-resolved) number so a future resume plays
      // the same episode directly without needing to re-map anything.
      saveContinueWatching({ id: anime.title, kind: 'anime', title: anime.title, episode: realEpisode, quality, status: anime.status, image_url: anime.image_url });
    } else if (pendingPlay.kind === 'movie' || pendingPlay.kind === 'series') {
      const option = getSelectedStreamOption();
      if (!option) {
        setPlayerStatus('No source selected');
        return;
      }
      const { windowTitle, watchId, entry } = mediaPlayDetails(pendingPlay);
      setPlayerStatus('Starting playback...');
      // 4KHDHub's resource_link is a mirror page, not a direct video URL —
      // play_fourk_stream resolves the real link (and any headers it needs)
      // first. Its mirrors are third-party hosts that go down independently
      // per quality/codec option, so the chosen one is sent first followed by
      // the other options as fallback instead of just the one pick.
      const playViaOption = (opt) =>
        opt.fourk_release
          ? api.playFourkStream(
              [opt.fourk_release, ...currentStreamOptions.filter((o) => o !== opt && o.fourk_release).map((o) => o.fourk_release)],
              windowTitle,
              pendingPlay.resumeSeconds,
              watchId
            )
          : api.playStream(opt.resource_link, windowTitle, opt.subject_id, opt.resource_id, opt.headers, pendingPlay.resumeSeconds, watchId);

      try {
        setPlayerStatus(await playViaOption(option));
      } catch (primaryError) {
        // The chosen option's own mirrors are exhausted — that's usually a
        // provider-wide issue (a scraper heuristic broken by a site change,
        // not one dead mirror), so retrying more of the *same* provider
        // rarely helps. The whole point of merging MovieBox + 4KHDHub into
        // one Source list was so a dead provider doesn't have to be a dead
        // end — fall back to the other one before giving up.
        const fallbackOption = currentStreamOptions.find((o) => Boolean(o.fourk_release) !== Boolean(option.fourk_release));
        if (!fallbackOption) throw primaryError;
        setPlayerStatus(`${sourceLabel(option)} failed, trying ${sourceLabel(fallbackOption)}...`);
        setPlayerStatus(await playViaOption(fallbackOption));
      }
      // saveContinueWatching replaces the whole entry, so without this a
      // fresh entry built here would wipe out any position/duration a prior
      // session already saved — and if mpv is later killed abruptly (or the
      // user navigates away before it exits cleanly) that wipe is never
      // overwritten with real data, permanently losing the progress bar. A
      // movie has no episode to mismatch, so its progress is always carried
      // forward; a series' watch_id has no season/episode in it, so its
      // progress is only carried forward when it's still describing the same
      // episode that's about to be saved.
      const prevEntry = getContinueWatching().find((e) => e.id === watchId);
      const keepProgress = prevEntry && (pendingPlay.kind === 'movie'
        || (prevEntry.season === pendingPlay.season && prevEntry.episode === pendingPlay.episode));
      const progress = keepProgress
        ? { positionSeconds: prevEntry.positionSeconds, durationSeconds: prevEntry.durationSeconds }
        : {};
      saveContinueWatching({ ...entry, ...progress });
    }
  } catch (e) {
    setPlayerStatus(`Error: ${e}`, { error: true });
  } finally {
    playBtn.disabled = false;
  }
}

// ---------- Command palette ----------

// One search across all three catalogs, grouped by kind: anime from AniList
// (played through ani-cli), movies and series from TMDB (played through
// MovieBox/4KHDHub). Page navigation is the navbar's job, not the palette's.
const PALETTE_SECTION_LIMIT = 6;
let paletteOpeners = []; // index -> opens that result's Details page
let paletteActive = -1; // keyboard-highlighted result
let paletteRequestId = 0;

function paletteItemHtml(item, index, tag, sub) {
  const thumb = item.image_url
    ? `<img class="dialog-item-thumb" src="${escapeAttr(item.image_url)}" alt="" loading="lazy" />`
    : '<span class="dialog-item-thumb"></span>';
  return `<div class="dialog-item" data-index="${index}">${thumb}<span class="dialog-item-title">${escapeAttr(item.title)}${sub ? `<span class="dialog-item-sub">${escapeAttr(sub)}</span>` : ''}</span><span class="tag tag-outline">${tag}</span></div>`;
}

function openPaletteResult(index) {
  const open = paletteOpeners[index];
  if (!open) return;
  closePalette();
  detailsOrigin = 'home';
  open();
}

function setPaletteActive(index) {
  const items = document.querySelectorAll('#palette-results .dialog-item');
  if (!items.length) return;
  paletteActive = (index + items.length) % items.length;
  items.forEach((el, i) => el.classList.toggle('is-active', i === paletteActive));
  items[paletteActive].scrollIntoView({ block: 'nearest' });
}

async function renderPaletteResults(query) {
  const el = document.getElementById('palette-results');
  const requestId = ++paletteRequestId;
  paletteOpeners = [];
  paletteActive = -1;
  if (!query.trim()) {
    el.innerHTML = '<div class="dialog-empty">Search anime, movies and series</div>';
    return;
  }

  const tmdbKey = getTmdbKey();
  // A failed source is kept as its error rather than an empty list: an
  // AniList outage used to look exactly like "no anime by that name".
  let animeError = null;
  let mediaError = null;
  const [anime, media] = await Promise.all([
    api.searchAnimeMeta(query).catch((e) => { animeError = e; return []; }),
    tmdbKey ? api.searchMovies(query, tmdbKey, 1).then((r) => r.results).catch((e) => { mediaError = e; return []; }) : [],
  ]);
  // A search fires on every typing pause; a slower earlier one must not
  // overwrite the results of a newer one.
  if (requestId !== paletteRequestId) return;

  const sections = [
    { label: 'Anime', tag: 'Anime', items: anime, open: selectAnime, sub: (a) => (a.episodes ? `${a.episodes} episodes` : a.status) },
    { label: 'Movies', tag: 'Movie', items: media.filter((m) => m.media_type === 'movie'), open: selectMovie, sub: (m) => m.year },
    { label: 'Series', tag: 'Series', items: media.filter((m) => m.media_type === 'tv'), open: selectSeries, sub: (m) => m.year },
  ];
  let html = '';
  for (const section of sections) {
    const items = section.items.slice(0, PALETTE_SECTION_LIMIT);
    if (!items.length) continue;
    html += `<div class="dialog-section-label">${section.label}</div>`;
    for (const item of items) {
      html += paletteItemHtml(item, paletteOpeners.length, section.tag, section.sub(item));
      paletteOpeners.push(() => section.open(item));
    }
  }
  if (animeError) html += `<div class="dialog-empty">Anime search is unavailable right now — ${escapeAttr(String(animeError))}</div>`;
  if (mediaError) html += `<div class="dialog-empty">Movie &amp; series search is unavailable right now — ${escapeAttr(String(mediaError))}</div>`;
  if (!paletteOpeners.length && !animeError && !mediaError) html += `<div class="dialog-empty">No matches for "${escapeAttr(query.trim())}"</div>`;
  if (!tmdbKey) html += '<div class="dialog-empty">Add a free TMDB key on the About page to search movies &amp; series too.</div>';
  el.innerHTML = html;

  el.querySelectorAll('.dialog-item').forEach((item) => {
    item.addEventListener('click', () => openPaletteResult(Number(item.dataset.index)));
  });
}

function openPalette() {
  const input = document.getElementById('palette-input');
  document.getElementById('command-palette').classList.remove('hidden');
  input.value = '';
  renderPaletteResults('');
  input.focus();
}

function closePalette() {
  document.getElementById('command-palette').classList.add('hidden');
}

function initCommandPalette() {
  const overlay = document.getElementById('command-palette');
  const input = document.getElementById('palette-input');

  document.getElementById('header-search-trigger').addEventListener('click', openPalette);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closePalette();
  });
  input.addEventListener('input', debounce((e) => renderPaletteResults(e.target.value), 300));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      // Nothing highlighted yet: Down starts at the first result, Up at the last.
      setPaletteActive(paletteActive === -1 && e.key === 'ArrowUp' ? -1 : paletteActive + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      openPaletteResult(Math.max(paletteActive, 0));
    }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      overlay.classList.contains('hidden') ? openPalette() : closePalette();
    } else if (e.key === 'Escape' && !overlay.classList.contains('hidden')) {
      closePalette();
    }
  });
}

// ---------- Nav, slideshow controls, theme ----------

// Poster cards, trending rows, continue-watching items and notifications are
// plain divs (not <button>/<a>) so their click handlers are keyboard-dead by
// default. They all carry role="button" tabindex="0" in their templates —
// this one delegate makes Enter/Space activate whichever of them has focus,
// instead of adding a keydown listener at every render site.
function initKeyboardActivation() {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target.closest('div[role="button"][tabindex]');
    if (!el) return;
    e.preventDefault();
    el.click();
  });
}

function initNav() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  document.querySelectorAll('.back-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.id === 'watching-back-btn' && watchingBackAction) watchingBackAction();
      else showView(btn.dataset.back);
    });
  });
}

function wireSearchInput(btnId, inputId, onSearch) {
  const input = document.getElementById(inputId);
  document.getElementById(btnId).addEventListener('click', onSearch);
  input.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') onSearch();
  });
  input.addEventListener('input', debounce(onSearch, 400));
}

// Delegated (not bound per-button at startup) because the movie/series genre
// rows create their own .slide-nav buttons after startup, once their genre
// list has loaded.
function initSlideNav() {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.slide-nav');
    if (!btn) return;
    const slideshow = slideshows[btn.dataset.target];
    if (slideshow) slideshow.goToPage(Number(btn.dataset.dir));
  });
}

// Shared shape behind every Settings-page "click button, run an async
// backend action, show its result as status text" control (ani-cli update,
// moviebox-tui update, clear downloads) — was hand-copied at each call site.
function wireActionButton(btnId, statusId, loadingText, action, onSuccess) {
  const btn = document.getElementById(btnId);
  const status = document.getElementById(statusId);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    status.classList.remove('error');
    status.textContent = loadingText;
    try {
      status.textContent = await action();
      if (onSuccess) onSuccess();
    } catch (e) {
      status.classList.add('error');
      status.textContent = e;
    } finally {
      btn.disabled = false;
    }
  });
}

// ---------- App updates ----------

// Checked quietly a few seconds after launch (a failure — e.g. offline —
// just means no banner) and on demand from Settings. "Later" hides the
// banner for that version only. See updater.rs.
const UPDATE_DISMISSED_KEY = 'trela_update_dismissed';
let updateInstalling = false;

function setAppUpdateStatus(text, { error = false } = {}) {
  const status = document.getElementById('app-update-status');
  status.textContent = text;
  status.classList.toggle('error', error);
}

function offerUpdate(update) {
  setAppUpdateStatus(`Trela ${update.version} is available (you have ${update.current_version}).`);
  document.getElementById('install-update-btn').classList.remove('hidden');
}

async function installAppUpdate() {
  if (updateInstalling) return;
  updateInstalling = true;
  const buttons = ['install-update-btn', 'update-banner-install', 'update-banner-later', 'check-update-btn'].map((id) => document.getElementById(id));
  buttons.forEach((b) => { b.disabled = true; });
  setAppUpdateStatus('Downloading update...');
  document.getElementById('update-banner-message').textContent = 'Downloading...';
  try {
    await api.installUpdate(); // Trela closes and restarts from here on success
  } catch (e) {
    setAppUpdateStatus(String(e), { error: true });
    document.getElementById('update-banner-message').textContent = String(e);
    buttons.forEach((b) => { b.disabled = false; });
    updateInstalling = false;
  }
}

function initAppUpdates() {
  api.getAppVersion().then((v) => {
    document.getElementById('app-version').textContent = `v${v}`;
  }).catch(() => {});

  onEvent('update-progress', ({ downloaded, total }) => {
    const text = total
      ? `Downloading update... ${Math.floor((downloaded / total) * 100)}% (${formatBytes(downloaded)} of ${formatBytes(total)})`
      : `Downloading update... ${formatBytes(downloaded)}`;
    setAppUpdateStatus(text);
    document.getElementById('update-banner-message').textContent = text.replace('Downloading update... ', 'Downloading ');
  });

  document.getElementById('check-update-btn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    setAppUpdateStatus('Checking for updates...');
    try {
      const update = await api.checkForUpdate();
      if (update) offerUpdate(update);
      else setAppUpdateStatus("You're on the latest version.");
    } catch (err) {
      setAppUpdateStatus(String(err), { error: true });
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('install-update-btn').addEventListener('click', installAppUpdate);
  document.getElementById('update-banner-install').addEventListener('click', installAppUpdate);

  const banner = document.getElementById('update-banner');
  setTimeout(async () => {
    try {
      const update = await api.checkForUpdate();
      if (!update) return;
      offerUpdate(update);
      if (localStorage.getItem(UPDATE_DISMISSED_KEY) === update.version) return;
      document.getElementById('update-banner-message').textContent = `Trela ${update.version} is ready to install.`;
      banner.classList.remove('hidden');
      document.getElementById('update-banner-later').onclick = () => {
        try { localStorage.setItem(UPDATE_DISMISSED_KEY, update.version); } catch { /* not essential */ }
        banner.classList.add('hidden');
      };
    } catch {
      /* offline, or nothing published yet: nothing to offer */
    }
  }, 4000);
}

function initAniCliUpdate() {
  // Best-effort: ani-cli isn't found until it's actually installed, so a
  // lookup failure here just leaves the version tag blank rather than
  // surfacing as an error (the update button below already reports that).
  const showVersion = () => api.getAniCliVersion().then((v) => {
    document.getElementById('ani-cli-version').textContent = `v${v}`;
  }).catch(() => {});
  showVersion();

  wireActionButton('update-ani-cli-btn', 'update-ani-cli-status', 'Checking for update...', api.updateAniCli);

  // The setup script's lines stream in while it runs; its final result then
  // replaces them with the full log (see setup_anime_tools in player.rs).
  const setupStatus = document.getElementById('setup-anime-status');
  onEvent('anime-setup-log', (line) => { setupStatus.textContent += `\n${line}`; });
  wireActionButton('setup-anime-btn', 'setup-anime-status', 'Setting up anime playback...', api.setupAnimeTools, showVersion);
}

function initMovieboxTuiUpdate() {
  // Compiled into this binary at build time (see build.rs) — always
  // available, no network/PATH lookup involved, unlike ani-cli's version.
  api.getMovieboxTuiVersion().then((v) => {
    document.getElementById('moviebox-tui-version').textContent = `v${v}`;
  }).catch(() => {});
}

function initTmdbKey() {
  const input = document.getElementById('tmdb-key-input');
  const status = document.getElementById('tmdb-key-status');
  input.value = getTmdbKey();

  document.getElementById('tmdb-key-save-btn').addEventListener('click', () => {
    setTmdbKey(input.value);
    status.textContent = input.value.trim() ? 'Saved.' : 'Cleared.';
    // loadGenreRows has no retry button (unlike Trending/Spotlight) and its
    // only caller (loadMediaTab) runs once per session — so a key entered
    // after visiting Movies/Series would otherwise leave those genre rows
    // permanently empty for the rest of the session. Re-running it here is
    // idempotent (rebuilds its container from scratch either way).
    if (input.value.trim()) Object.values(MEDIA_TABS).forEach(loadGenreRows);
  });
}

function formatDownloadsInfo(info) {
  if (!info.file_count) return 'No downloaded files yet.';
  return `${info.file_count} file${info.file_count === 1 ? '' : 's'} · ${formatBytes(info.total_bytes)}`;
}

async function refreshDownloadsInfo() {
  const el = document.getElementById('downloads-info');
  try {
    el.textContent = formatDownloadsInfo(await api.getDownloadsInfo());
  } catch (e) {
    el.textContent = '';
  }
}

function initDownloadsSettings() {
  refreshDownloadsInfo();
  wireActionButton('clear-downloads-btn', 'clear-downloads-status', 'Clearing...', api.clearDownloads, refreshDownloadsInfo);
}

// Wishlist, continue-watching, and preferences — deliberately not the TMDB
// key (a personal API key, costs nothing to re-paste, and shouldn't end up
// sitting in a JSON file someone might share) or notifications (tied to
// what's airing *now*, meaningless to restore later).
const BACKUP_KEYS = ['trela_wishlist', 'trela_continue_watching', 'trela_watched', 'theme', 'trela_theme'];

function exportBackup() {
  const data = { version: 1, exportedAt: new Date().toISOString() };
  BACKUP_KEYS.forEach((key) => {
    data[key] = localStorage.getItem(key);
  });
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `trela-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

// Reloads afterward rather than trying to live-patch every module's cached
// state (theme, wishlist/continue-watching grids) — this only runs on a
// deliberate, rare user action, so simplicity wins.
async function importBackup(file) {
  const status = document.getElementById('backup-status');
  status.classList.remove('error');
  try {
    const data = JSON.parse(await file.text());
    BACKUP_KEYS.forEach((key) => {
      if (typeof data[key] === 'string') localStorage.setItem(key, data[key]);
    });
    status.textContent = 'Backup restored — reloading...';
    setTimeout(() => window.location.reload(), 800);
  } catch (e) {
    status.classList.add('error');
    status.textContent = `Could not restore backup: ${e}`;
  }
}

function initBackup() {
  document.getElementById('export-backup-btn').addEventListener('click', exportBackup);
  const fileInput = document.getElementById('import-backup-input');
  document.getElementById('import-backup-btn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (file) importBackup(file);
    fileInput.value = '';
  });
}

const SUN_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
const MOON_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
const CHECK_ICON_SVG =
  '<svg class="theme-option-check" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';

// ---------- Theme families ----------
// A family is a whole design system, not a palette: styles.css gives each one
// its own type, shape and shadow language. Nocturne is the original (the
// :root / :root.light blocks) and is the only family with a light/dark pair,
// so the nav's sun/moon toggle retires while a light-only family is active.
// `swatch` is the inline style the About-page picker paints its preview tile
// with — it has to be data rather than CSS because a tile previews a theme that
// isn't on. --sw-bg-image is optional; the stylesheet defaults it to none.
const THEME_FAMILIES = {
  nocturne: {
    label: 'Nocturne',
    desc: 'The default. Deep blue-violet, soft shadows.',
    lightDark: true,
    swatch: '--sw-bg:#161826;--sw-surface:#232532;--sw-line:rgba(233,233,237,0.22);--sw-chip:#9184d9;--sw-chip-2:#a7a1db',
  },
  y2k: {
    label: 'Y2K Midnight',
    desc: 'Early-2000s desktop after dark. Pixel type, hard shadows.',
    lightDark: false,
    swatch: '--sw-bg:#16122b;--sw-surface:#241c3f;--sw-line:#efe6ff;--sw-chip:#b3357f;--sw-chip-2:#ffd84d;'
      + '--sw-bg-image:linear-gradient(rgba(150,120,255,0.4) 1px, transparent 1px),'
      + 'linear-gradient(90deg, rgba(150,120,255,0.4) 1px, transparent 1px)',
  },
  terminal: {
    label: 'Terminal',
    desc: 'Phosphor console. Monospace, scanlines, glow.',
    lightDark: false,
    swatch: '--sw-bg:#0a0e0a;--sw-surface:#0f150f;--sw-line:rgba(57,255,20,0.45);--sw-chip:#39ff14;--sw-chip-2:#7fa87c;'
      + '--sw-bg-image:repeating-linear-gradient(rgba(57,255,20,0.22) 0 1px, transparent 1px 4px)',
  },
  vintage: {
    label: 'Vintage',
    desc: 'Faded film stock. Serif display, grain, polaroid frames.',
    lightDark: false,
    swatch: '--sw-bg:#f5e6c8;--sw-surface:#fffaf0;--sw-line:rgba(58,46,33,0.3);--sw-chip:#4a7b7c;--sw-chip-2:#e8b4b8;'
      + '--sw-bg-image:radial-gradient(60% 60% at 100% 0%, rgba(232,180,184,0.55), transparent 70%)',
  },
  neubrutalist: {
    label: 'Neubrutalist',
    desc: 'Black rules, primary blocks, oversized grotesque.',
    lightDark: false,
    swatch: '--sw-bg:#f6f4ec;--sw-surface:#ffffff;--sw-line:#000000;--sw-chip:#ffeb3b;--sw-chip-2:#ff5252',
  },
  cyberpunk: {
    label: 'Cyberpunk',
    desc: 'Neon yellow on black. Notched corners, condensed type.',
    lightDark: false,
    swatch: '--sw-bg:#050608;--sw-surface:#13161c;--sw-line:rgba(174,211,224,0.3);--sw-chip:#fcee0a;--sw-chip-2:#22d8e2',
  },
};
const DEFAULT_THEME_FAMILY = 'nocturne';

function currentThemeFamily() {
  return document.documentElement.dataset.theme || DEFAULT_THEME_FAMILY;
}

function applyThemeFamily(name) {
  const family = THEME_FAMILIES[name] ? name : DEFAULT_THEME_FAMILY;
  const root = document.documentElement;
  // Nocturne is the unstyled base, so it's the absence of the attribute rather
  // than a value of it — that keeps its selectors at their original specificity.
  if (family === DEFAULT_THEME_FAMILY) delete root.dataset.theme;
  else root.dataset.theme = family;
  // The light/dark class stays on <html> either way: it's what Nocturne reads
  // when you switch back, and a light-only family simply ignores it.
  // .hidden (not the hidden attribute) because .btn sets display: inline-flex,
  // which outranks the attribute's UA display: none.
  document.getElementById('theme-toggle')
    .classList.toggle('hidden', !THEME_FAMILIES[family].lightDark);
}

function applyTheme(theme) {
  const root = document.documentElement;
  root.classList.remove('dark', 'light');
  root.classList.add(theme);
  document.getElementById('theme-toggle').innerHTML = theme === 'dark' ? SUN_ICON_SVG : MOON_ICON_SVG;
}

function renderThemePicker() {
  const active = currentThemeFamily();
  document.getElementById('theme-picker').innerHTML = Object.entries(THEME_FAMILIES)
    .map(([id, family]) => {
      return `<button type="button" class="theme-option" data-theme-id="${id}" aria-pressed="${id === active}">
          <span class="theme-swatch" style="${family.swatch}">
            <span class="theme-swatch-bar"></span>
            <span class="theme-swatch-chips"><i></i><i></i></span>
          </span>
          <span class="theme-option-meta">
            <span class="theme-option-name">${family.label}${CHECK_ICON_SVG}</span>
            <span class="theme-option-desc">${family.desc}</span>
          </span>
        </button>`;
    })
    .join('');
}

function initThemePicker() {
  const picker = document.getElementById('theme-picker');
  renderThemePicker();
  picker.addEventListener('click', (e) => {
    const btn = e.target.closest('.theme-option');
    if (!btn || btn.dataset.themeId === currentThemeFamily()) return;
    applyThemeFamily(btn.dataset.themeId);
    localStorage.setItem('trela_theme', btn.dataset.themeId);
    renderThemePicker();
  });
}

function initThemeToggle() {
  const root = document.documentElement;
  const toggle = document.getElementById('theme-toggle');
  // Family first: it decides whether the light/dark toggle is even shown.
  applyThemeFamily(localStorage.getItem('trela_theme'));
  const saved = localStorage.getItem('theme');
  const initial = saved === 'dark' || saved === 'light'
    ? saved
    : (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(initial);

  toggle.addEventListener('click', () => {
    const isDark = root.classList.contains('dark');
    const next = isDark ? 'light' : 'dark';
    applyTheme(next);
    localStorage.setItem('theme', next);
  });
}

window.addEventListener('DOMContentLoaded', () => {
  slideshows.seasonal = createSlideshow(document.getElementById('seasonal-track'), {
    onSelect: (item) => {
      detailsOrigin = 'browse';
      selectAnime(item);
    },
  });
  slideshows.recent = createSlideshow(document.getElementById('recent-track'), {
    onSelect: (item) => {
      detailsOrigin = 'browse';
      selectAnime({ title: item.title });
    },
  });
  Object.values(MEDIA_TABS).forEach(initMediaTab);

  document.getElementById('play-btn').addEventListener('click', startPlayback);
  document.getElementById('download-btn').addEventListener('click', startDownloadAndPlay);
  document.getElementById('nav-brand-btn').addEventListener('click', () => switchView('home'));
  document.getElementById('home-browse-all-btn').addEventListener('click', () => switchView('browse'));

  initNav();
  initKeyboardActivation();
  initSlideNav();
  initAppUpdates();
  initAniCliUpdate();
  initMovieboxTuiUpdate();
  initTmdbKey();
  initThemeToggle();
  initThemePicker();
  initCommandPalette();
  initBrowseLayoutToggle();
  initAnimeGenreFilter();
  initStreamOptionsSeg();
  initWatchSettingsToggle();
  initWatchLanguageSelect();
  initPlaybackMemory();
  initDownloadEvents();
  initPlaybackProgressEvents();
  initEmbeddedPlayer();
  initDownloadsSettings();
  initBackup();
  initNotifications();
  startCountdownTicker();
  showView('home');
  renderNotifBadge();
  checkNotifications();
  setInterval(checkNotifications, 30 * 60 * 1000);
});
