//! Nocturne for Windows. The interface is the same web page as in the browser, shown by WebView2; this is all there is
//! around it. What can be done without a window is in `nocturne-core`.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod media;
mod system;
mod window;

use nocturne_core::{audio::Audio, legacy, secrets::Secrets, store::Store, update::Updater};
use std::{fs, io, path::PathBuf, sync::Arc, time::Duration};
use tauri::{App, Manager, RunEvent};

/// The version of the app, which is the one in `package.json` (see build.rs).
pub const VERSION: &str = env!("NOCTURNE_VERSION");

/// Where things are kept.
pub struct Places {
    /// `%APPDATA%\Nocturne`, the folder that the Electron app used.
    pub data: PathBuf,
    /// `%LOCALAPPDATA%\Nocturne`: the web view's own files.
    pub web: PathBuf,
    /// Downloaded updates.
    pub updates: PathBuf,
}

pub struct Services {
    pub places: Places,
    pub secrets: Secrets,
    pub audio: Arc<Audio>,
    pub updater: Updater,
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // The installer asks for this, and for nothing else.
    if let Some(("--tag-shortcuts", links)) = args.split_first().map(|(a, rest)| (a.as_str(), rest)) {
        links.iter().for_each(|link| system::tag_shortcut(link));
        return;
    }
    system::prepare();
    let app = tauri::Builder::default()
        .manage(window::PendingLink::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            window::receive_link(app, &args);
            window::bring_to_front(app);
        }))
        .register_asynchronous_uri_scheme_protocol("nocturne-offline", media::offline)
        .register_asynchronous_uri_scheme_protocol("nocturne-stream", media::stream)
        .invoke_handler(commands::all())
        .setup(move |app| {
            window::receive_link(app.handle(), &args);
            // Tauri would end the program without a word.
            if let Err(e) = set_up(app) {
                system::cannot_start(&e.to_string());
            }
            Ok(())
        })
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<Services>().audio.store().flush();
            }
        }),
        Err(e) => system::cannot_start(&e.to_string()),
    }
}

fn set_up(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    let places = Places {
        data: app.path().config_dir()?.join("Nocturne"),
        web: app.path().local_data_dir()?.join("Nocturne").join("Web"),
        updates: app.path().temp_dir()?.join("nocturne-update"),
    };
    fs::create_dir_all(&places.data)?;
    let http = reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).read_timeout(Duration::from_secs(60)).build()?;
    let secrets = open_secrets(&places)?;
    let store = Arc::new(Store::open(places.data.join("offline"))?);
    let handle = app.handle().clone();
    let audio = Audio::new(store.clone(), http.clone(), move |p| window::tell(&handle, "offline", &p));
    let updater = Updater::new(http, places.updates.clone());
    app.manage(Services { places, secrets, audio, updater });
    // When each song was last played is written now and then, not each time.
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            store.flush();
        }
    });
    window::open(app)?;
    system::register_links();
    Ok(())
}

/// The session. The first time, the one that the Electron app had, which is then removed from where it was: its token
/// is renewed with each use, and an old copy used by mistake would close the session everywhere.
fn open_secrets(places: &Places) -> io::Result<Secrets> {
    let file = places.data.join("session.json");
    let first = !file.exists();
    let secrets = Secrets::load(file, system::vault());
    if first {
        let old = legacy::secrets(&places.data, &*system::vault());
        for (key, value) in &old {
            secrets.set(key, value)?;
        }
        if !old.is_empty() {
            for name in ["secure-store.json", "secure-store.json.bak"] {
                let _ = fs::remove_file(places.data.join(name));
            }
        }
    }
    Ok(secrets)
}
