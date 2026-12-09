mod anidb;
mod embed;
mod anilist;
mod fourkhdhub;
mod kitsu;
mod models;
mod movplayer;
mod mpv_progress;
mod player;
mod procutil;
mod tmdb;
mod updater;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            // Playback still works without it, just not embedded — log, don't abort.
            if let Err(e) = embed::init(app.handle()) {
                eprintln!("embedded player unavailable: {e}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            anidb::resolve_anime,
            anilist::search_anime,
            anilist::get_seasonal_anime,
            anilist::get_seasonal_anime_by,
            anilist::get_trending_anime,
            anilist::get_recent_episodes,
            anilist::get_anime_info,
            anilist::get_random_anime,
            anilist::get_anime_genres,
            anilist::get_anime_recommendations,
            anilist::get_anime_episode_stills,
            player::watch_episode,
            player::update_ani_cli,
            player::get_ani_cli_version,
            player::setup_anime_tools,
            player::update_moviebox_tui,
            player::get_moviebox_tui_version,
            tmdb::search_movies,
            tmdb::get_genres,
            tmdb::get_trending_movies_tv,
            tmdb::get_tv_seasons,
            tmdb::get_season_episodes,
            tmdb::discover_media,
            tmdb::get_random_media,
            tmdb::get_recommendations,
            movplayer::get_stream_options,
            movplayer::play_stream,
            movplayer::get_movie_subject,
            movplayer::start_download,
            movplayer::get_downloads_info,
            movplayer::clear_downloads,
            fourkhdhub::get_fourk_stream_options,
            fourkhdhub::play_fourk_stream,
            embed::player_set_bounds,
            embed::player_command,
            embed::player_stop,
            embed::player_set_cursor_hidden,
            embed::player_set_fullscreen,
            updater::get_app_version,
            updater::check_for_update,
            updater::install_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
