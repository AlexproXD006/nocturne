//! What the page can ask for. Each one is an entry of `NocturneBridge` in `src/shared/ipc.ts`.

use crate::{Services, VERSION, system, window};
use nocturne_core::{links, policy::Budget, secrets::valid_key, store::Stored, update, window::Backdrop};
use percent_encoding::percent_decode_str;
use serde::Serialize;
use serde_json::Value;
use std::{path::PathBuf, sync::Mutex, time::Duration};
use tauri::{
    AppHandle, Manager, State, WebviewWindow, Wry,
    ipc::{Invoke, InvokeBody, Request},
};

type Result<T, E = String> = std::result::Result<T, E>;

const IMAGE_MAX: usize = 32 * 1024 * 1024;
/// The group of the notifications of messages; each one is tagged with whose it is.
const CHAT: &str = "chat";

pub fn all() -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        secure_get,
        secure_set,
        secure_delete,
        window_minimize,
        window_toggle_maximize,
        window_close,
        window_set_fullscreen,
        window_set_backdrop,
        app_info,
        open_external,
        notify_update,
        notify_message,
        clear_message,
        link_take,
        offline_list,
        offline_store,
        offline_abort,
        offline_set_pinned,
        offline_touch,
        offline_remove,
        offline_clear,
        offline_configure,
        update_supported,
        update_download,
        update_install,
        image_save,
        image_copy
    ]
}

fn text(e: impl ToString) -> String {
    e.to_string()
}

#[tauri::command(async)]
fn secure_get(key: &str, s: State<Services>) -> Result<Option<String>> {
    if valid_key(key) { Ok(s.secrets.get(key)) } else { Err("Invalid secure-store key".into()) }
}

#[tauri::command(async)]
fn secure_set(key: &str, value: &str, s: State<Services>) -> Result<()> {
    s.secrets.set(key, value).map_err(text)
}

#[tauri::command(async)]
fn secure_delete(key: &str, s: State<Services>) -> Result<()> {
    s.secrets.delete(key).map_err(text)
}

#[tauri::command]
fn window_minimize(window: WebviewWindow) -> Result<()> {
    window.minimize().map_err(text)
}

#[tauri::command]
fn window_toggle_maximize(window: WebviewWindow) -> Result<()> {
    if window.is_maximized().map_err(text)? { window.unmaximize() } else { window.maximize() }.map_err(text)
}

#[tauri::command]
fn window_close(window: WebviewWindow) -> Result<()> {
    window.close().map_err(text)
}

#[tauri::command]
fn window_set_fullscreen(on: bool, window: WebviewWindow) -> Result<()> {
    window.set_fullscreen(on).map_err(text)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackdropResult {
    material: &'static str,
    needs_restart: bool,
}

#[tauri::command]
fn window_set_backdrop(request: Value, window: WebviewWindow, s: State<Services>) -> BackdropResult {
    let backdrop = Backdrop::from_json(&request);
    backdrop.save(&s.places.data.join(window::BACKDROP_FILE));
    BackdropResult { material: window::set_backdrop(&window, backdrop), needs_restart: false }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: &'static str,
    platform: &'static str,
    secure_storage: bool,
}

#[tauri::command]
fn app_info(s: State<Services>) -> AppInfo {
    AppInfo { version: VERSION, platform: system::PLATFORM, secure_storage: s.secrets.protected() }
}

#[tauri::command(async)]
fn open_external(url: &str) -> Result<()> {
    let url = links::external(url).ok_or("Refusing to open non-web URL")?;
    system::open_link(&url).map_err(text)
}

/// "Nocturne X available": a click brings the app to the front and opens the page to download it.
#[tauri::command(async)]
fn notify_update(info: Value, app: AppHandle) -> bool {
    let version = info["version"]
        .as_str()
        .map(str::trim)
        .filter(|v| (1..=64).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b)));
    let (Some(version), Some(url)) = (version, info["url"].as_str().and_then(links::external)) else {
        return false;
    };
    let spanish = info["locale"].as_str().is_some_and(|l| l.to_lowercase().starts_with("es"));
    let (title, body) = if spanish {
        (format!("Nocturne {version} disponible"), "Haz clic para descargar la actualización")
    } else {
        (format!("Nocturne {version} available"), "Click to download the update")
    };
    system::notify("app", "update", &title, body, move || {
        window::bring_to_front(&app);
        let _ = system::open_link(&url);
    })
}

/// The id of the account that wrote a message, short enough to tag a notification with.
fn sender(raw: &str) -> Option<&str> {
    ((1..=64).contains(&raw.len()) && raw.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))).then_some(raw)
}

/// Somebody else's words, for a notification: one line, at most `max` characters, and nothing that XML does not take.
fn plain(raw: &str, max: usize) -> String {
    let clean: String = raw
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|&c| !c.is_control() && !matches!(c, '\u{fffe}' | '\u{ffff}'))
        .collect();
    clean.trim().chars().take(max).collect::<String>().trim_end().to_owned()
}

/// A message of a friend, with the app open behind other windows: a click brings it to the front and says whose it was.
#[tauri::command(async)]
fn notify_message(info: Value, app: AppHandle) -> bool {
    let words = |name: &str, max| info[name].as_str().map(|s| plain(s, max)).filter(|s| !s.is_empty());
    let (Some(from), Some(title), Some(body)) = (info["from"].as_str().and_then(sender), words("title", 64), words("body", 200)) else {
        return false;
    };
    let tapped = from.to_owned();
    system::notify(CHAT, from, &title, &body, move || {
        window::bring_to_front(&app);
        window::tell(&app, "message-tapped", &tapped);
    })
}

/// That conversation has been opened.
#[tauri::command(async)]
fn clear_message(from: &str) {
    if let Some(from) = sender(from) {
        system::clear_notification(CHAT, from);
    }
}

#[tauri::command]
fn link_take(link: State<window::PendingLink>) -> Option<String> {
    link.take()
}

#[tauri::command(async)]
fn offline_list(s: State<Services>) -> Vec<Stored> {
    s.audio.store().list()
}

#[tauri::command]
async fn offline_store(id: String, url: String, pinned: bool, s: State<'_, Services>) -> Result<u64> {
    s.audio.download(&id, &url, pinned).await
}

#[tauri::command]
fn offline_abort(id: &str, s: State<Services>) {
    s.audio.abort(id);
}

#[tauri::command(async)]
fn offline_set_pinned(id: &str, pinned: bool, s: State<Services>) {
    s.audio.store().set_pinned(id, pinned, &s.audio.arriving());
}

#[tauri::command(async)]
fn offline_touch(id: &str, s: State<Services>) {
    s.audio.store().touch(id);
}

#[tauri::command(async)]
fn offline_remove(ids: Vec<String>, s: State<Services>) {
    s.audio.remove(&ids);
}

#[tauri::command(async)]
fn offline_clear(s: State<Services>) -> Vec<String> {
    s.audio.store().clear_auto()
}

#[tauri::command(async)]
fn offline_configure(settings: Value, s: State<Services>) -> Vec<String> {
    s.audio.store().configure(Budget::from_json(&settings), &s.audio.arriving())
}

/// The installer that has been downloaded and checked. Held while another one is on its way.
#[derive(Default)]
struct Ready(tokio::sync::Mutex<Option<PathBuf>>);

#[tauri::command]
fn update_supported() -> bool {
    system::installed()
}

#[tauri::command]
async fn update_download(request: update::Request, app: AppHandle, s: State<'_, Services>) -> Result<()> {
    if !system::installed() {
        return Err("Unsupported".into());
    }
    app.manage(Ready::default());
    let ready = app.state::<Ready>();
    let mut ready = ready.0.try_lock().map_err(|_| "Busy")?;
    let progress = |received: u64, total: u64| window::tell(&app, "update", &serde_json::json!({ "received": received, "total": total }));
    *ready = Some(s.updater.download(&request, VERSION, progress).await?);
    Ok(())
}

#[tauri::command]
async fn update_install(app: AppHandle) -> Result<()> {
    let file = match app.try_state::<Ready>() {
        Some(ready) => ready.0.lock().await.clone(),
        None => None,
    };
    system::run_installer(&file.ok_or("Nothing downloaded")?).map_err(text)?;
    // It waits for this to close and then starts the new one.
    tokio::time::sleep(Duration::from_millis(400)).await;
    app.exit(0);
    Ok(())
}

fn image_of<'a>(request: &'a Request) -> Result<&'a [u8]> {
    match request.body() {
        InvokeBody::Raw(bytes) if !bytes.is_empty() && bytes.len() <= IMAGE_MAX => Ok(bytes),
        _ => Err("Invalid image".into()),
    }
}

/// A plain file name ending in `.png`, whatever was asked for.
fn image_name(raw: &str) -> String {
    let name: String = raw.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '-' }).take(100).collect();
    if name.to_lowercase().ends_with(".png") { name } else { "nocturne.png".into() }
}

#[tauri::command]
async fn image_save(request: Request<'_>, window: WebviewWindow) -> Result<bool> {
    let bytes = image_of(&request)?;
    let name = request.headers().get("x-name").and_then(|v| v.to_str().ok()).unwrap_or("");
    let name = image_name(&percent_decode_str(name).decode_utf8_lossy());
    let mut dialog = rfd::AsyncFileDialog::new().set_parent(&window).set_file_name(name).add_filter("PNG", &["png"]);
    if let Ok(pictures) = window.path().picture_dir() {
        dialog = dialog.set_directory(pictures);
    }
    match dialog.save_file().await {
        Some(file) => file.write(bytes).await.map(|()| true).map_err(text),
        None => Ok(false),
    }
}

#[tauri::command]
async fn image_copy(request: Request<'_>) -> Result<bool> {
    /// Kept for good: on Linux the picture is gone with the clipboard that offered it.
    static CLIPBOARD: Mutex<Option<arboard::Clipboard>> = Mutex::new(None);
    let mut reader = png::Decoder::new(std::io::Cursor::new(image_of(&request)?));
    reader.set_transformations(png::Transformations::normalize_to_color8() | png::Transformations::ALPHA);
    let mut reader = reader.read_info().map_err(|_| "Invalid image")?;
    let mut pixels = vec![0; reader.output_buffer_size().ok_or("Invalid image")?];
    let info = reader.next_frame(&mut pixels).map_err(|_| "Invalid image")?;
    if info.color_type != png::ColorType::Rgba {
        return Err("Invalid image".into());
    }
    pixels.truncate(info.buffer_size());
    let mut clipboard = CLIPBOARD.lock().map_err(text)?;
    if clipboard.is_none() {
        *clipboard = Some(arboard::Clipboard::new().map_err(text)?);
    }
    let image = arboard::ImageData { width: info.width as usize, height: info.height as usize, bytes: pixels.into() };
    clipboard.as_mut().ok_or("No clipboard")?.set_image(image).map(|()| true).map_err(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_picture_has_a_plain_name() {
        assert_eq!(image_name("nocturne-song.png"), "nocturne-song.png");
        assert_eq!(image_name("..\\..\\a b.PNG"), "..-..-a-b.PNG");
        assert_eq!(image_name("evil.exe"), "nocturne.png");
        assert_eq!(image_name(""), "nocturne.png");
    }

    #[test]
    fn only_an_account_id_is_a_sender() {
        assert_eq!(sender("a1_B-2"), Some("a1_B-2"));
        assert_eq!(sender(&"a".repeat(64)).map(str::len), Some(64));
        assert_eq!(sender(&"a".repeat(65)), None);
        for bad in ["", "a b", "a')", "ñ"] {
            assert_eq!(sender(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_words_of_a_notification_are_plain_and_short() {
        assert_eq!(plain("  Ana \n", 64), "Ana");
        assert_eq!(plain("one\ntwo\tthree", 200), "one two three");
        assert_eq!(plain("a\u{0}b\u{1b}c\u{fffe}", 200), "abc");
        assert_eq!(plain("🎵🎵🎵", 2), "🎵🎵");
        assert_eq!(plain("ab cd", 3), "ab");
        assert_eq!(plain(" \n\u{7} ", 200), "");
    }
}
