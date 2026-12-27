//! The only window.

use crate::{Places, Services, system};
use nocturne_core::{
    legacy, links,
    window::{Area, Backdrop, Bounds, MIN_SIZE, Scheme},
};
use serde::Serialize;
use std::{collections::BTreeMap, fs, sync::Mutex};
use tauri::{
    App, AppHandle, LogicalPosition, LogicalSize, Manager, Theme, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
    webview::{Color, NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse},
};

const LABEL: &str = "main";
const BOUNDS_FILE: &str = "window-state.json";
pub const BACKDROP_FILE: &str = "window-backdrop.json";
/// There once what the Electron app kept in its pages has been taken over.
const IMPORTED_FILE: &str = "imported.json";
/// What the Electron app left behind and nobody needs, not even to go back to it.
const OLD_CACHES: [&str; 6] = ["Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "blob_storage"];
/// Behind the page when the window is not see-through: the app's darkest blue.
const SOLID: Color = Color(7, 10, 18, 255);
const CLEAR: Color = Color(0, 0, 0, 0);

/// Calls the listeners the page has for `event` (see bridge.js).
pub fn tell(app: &AppHandle, event: &str, data: &impl Serialize) {
    if let (Some(window), Ok(json)) = (app.get_webview_window(LABEL), serde_json::to_string(data)) {
        let _ = window.eval(format!("window.__nocturneTell?.('{event}',{json})"));
    }
}

/// The link that the app was opened with, until the page takes it: when it arrives there may be no page yet.
#[derive(Default)]
pub struct PendingLink(Mutex<Option<String>>);

impl PendingLink {
    /// Keeps the first of `args` that is one of ours. False when there is none.
    fn keep(&self, args: &[String]) -> bool {
        let link = args.iter().find_map(|arg| links::opens_app(arg));
        let found = link.is_some();
        if found {
            *self.0.lock().unwrap_or_else(|e| e.into_inner()) = link;
        }
        found
    }

    pub fn take(&self) -> Option<String> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take()
    }
}

/// Looks for a link in what the program was started with, this time or while it was already open. The page is only told
/// that there is one: it asks for it (`link_take`).
pub fn receive_link(app: &AppHandle, args: &[String]) {
    if app.state::<PendingLink>().keep(args) {
        tell(app, "link", &());
    }
}

pub fn bring_to_front(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn open(app: &App) -> tauri::Result<()> {
    let services = app.state::<Services>();
    let places = &services.places;
    let old = import(places);
    let script = include_str!("bridge.js")
        .replace("__PLATFORM__", &serde_json::to_string(system::PLATFORM)?)
        .replace("__IMPORT__", &serde_json::to_string(&old)?);
    let bounds_file = places.data.join(BOUNDS_FILE);
    let bounds = Bounds::load(&bounds_file);
    let backdrop = Backdrop::load(&places.data.join(BACKDROP_FILE));

    let shown = Mutex::new(false);
    let marker = places.data.join(IMPORTED_FILE);
    let data = places.data.clone();
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title("Nocturne")
        .inner_size(bounds.width, bounds.height)
        .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
        .decorations(false)
        .shadow(true)
        .transparent(true)
        .background_color(if backdrop.enabled { CLEAR } else { SOLID })
        .visible(false)
        .data_directory(places.web.clone())
        // It would take over the page's own drag and drop, which the queue is sorted with.
        .disable_drag_drop_handler()
        // F5, Ctrl+P and the like belong to a browser; the page has its own keys.
        .browser_accelerator_keys(false)
        .general_autofill_enabled(false)
        .initialization_script(script)
        .on_navigation(is_ours)
        .on_new_window(|url, _| {
            if let Some(url) = links::external(url.as_str()) {
                let _ = system::open_link(&url);
            }
            NewWindowResponse::Deny
        })
        .on_permission_request(|_, kind| match kind {
            PermissionKind::Autoplay | PermissionKind::MediaKeySystemAccess | PermissionKind::PointerLock => PermissionResponse::Allow,
            _ => PermissionResponse::Deny,
        })
        .on_page_load(move |window, load| {
            let mut shown = shown.lock().unwrap_or_else(|e| e.into_inner());
            if load.event() == PageLoadEvent::Finished && !*shown {
                *shown = true;
                let _ = window.show();
                let _ = window.set_focus();
                if !marker.exists() {
                    let _ = fs::write(&marker, "{}");
                    for name in OLD_CACHES {
                        let _ = fs::remove_dir_all(data.join(name));
                    }
                }
            }
        })
        .build()?;

    let screens: Vec<Area> = window.available_monitors()?.iter().map(area).collect();
    if let Some((x, y)) = bounds.visible_corner(&screens) {
        window.set_position(LogicalPosition::new(x, y))?;
        // Again, because the scale of that screen may be another.
        window.set_size(LogicalSize::new(bounds.width, bounds.height))?;
    } else {
        window.center()?;
    }
    if bounds.maximized {
        window.maximize()?;
    }
    if backdrop.enabled {
        set_backdrop(&window, backdrop);
    }
    let (w, last) = (window.clone(), Mutex::new(bounds));
    window.on_window_event(move |event| {
        let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
        match event {
            WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                remember(&w, &mut last);
                send_state(&w);
            }
            WindowEvent::Focused(_) => send_state(&w),
            WindowEvent::CloseRequested { .. } => last.save(&bounds_file),
            _ => {}
        }
    });
    Ok(())
}

/// Only the app's own page is ever shown. Everything else goes to the browser.
fn is_ours(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

fn import(places: &Places) -> Option<BTreeMap<String, String>> {
    if places.data.join(IMPORTED_FILE).exists() {
        return None;
    }
    let found = legacy::local_storage(&places.data, legacy::ORIGIN, &places.updates.with_file_name("nocturne-import"), |key| {
        key.starts_with("nocturne.")
    });
    (!found.is_empty()).then_some(found)
}

fn area(m: &tauri::Monitor) -> Area {
    let (at, size) = (m.position().to_logical::<f64>(m.scale_factor()), m.size().to_logical::<f64>(m.scale_factor()));
    Area { x: at.x, y: at.y, width: size.width, height: size.height }
}

/// Where the window is when it is neither maximized nor full screen, which is where it goes back to.
fn remember(window: &WebviewWindow, last: &mut Bounds) {
    let is = |r: tauri::Result<bool>| r.unwrap_or(false);
    if is(window.is_minimized()) || is(window.is_fullscreen()) {
        return;
    }
    last.maximized = is(window.is_maximized());
    if last.maximized {
        return;
    }
    if let (Ok(scale), Ok(at), Ok(size)) = (window.scale_factor(), window.outer_position(), window.inner_size()) {
        let (at, size) = (at.to_logical::<f64>(scale), size.to_logical::<f64>(scale));
        *last = Bounds { x: Some(at.x), y: Some(at.y), width: size.width, height: size.height, maximized: false };
    }
}

#[derive(Serialize)]
struct State {
    maximized: bool,
    fullscreen: bool,
    focused: bool,
}

fn send_state(window: &WebviewWindow) {
    let is = |r: tauri::Result<bool>| r.unwrap_or(false);
    let state = State { maximized: is(window.is_maximized()), fullscreen: is(window.is_fullscreen()), focused: is(window.is_focused()) };
    tell(window.app_handle(), "state", &state);
}

/// Lets the desktop through the window, blurred by the system, where the system can. Says with what.
pub fn set_backdrop(window: &WebviewWindow, backdrop: Backdrop) -> &'static str {
    // The system's glass is light or dark with the window's theme.
    let _ = window.set_theme(match backdrop.scheme {
        _ if !backdrop.enabled => None,
        Scheme::System => None,
        Scheme::Light => Some(Theme::Light),
        Scheme::Dark => Some(Theme::Dark),
    });
    let material = if backdrop.enabled { system::add_glass(window) } else { None };
    if material.is_none() {
        let _ = window.set_effects(None);
    }
    let _ = window.set_background_color(Some(if material.is_some() { CLEAR } else { SOLID }));
    material.unwrap_or("none")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_its_own_page_is_shown() {
        for ours in ["http://tauri.localhost/index.html", "tauri://localhost/"] {
            assert!(is_ours(&ours.parse().unwrap()), "{ours}");
        }
        for other in
            ["https://example.com/", "http://tauri.localhost.example.com/", "file:///C:/x.html", "data:text/html,hi", "http://localhost/"]
        {
            assert!(!is_ours(&other.parse().unwrap()), "{other}");
        }
    }

    #[test]
    fn a_link_waits_for_the_page_and_is_given_once() {
        let pending = PendingLink::default();
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(!pending.keep(&args(&["Nocturne.exe", "https://example.com/"])));
        assert_eq!(pending.take(), None);
        let link = "nocturne://open?amigo=abcd12345&server=https%3A%2F%2Fmusic.example.com";
        assert!(pending.keep(&args(&["Nocturne.exe", link])));
        assert!(!pending.keep(&args(&["Nocturne.exe"])));
        assert_eq!(pending.take().as_deref(), Some(link));
        assert_eq!(pending.take(), None);
    }
}
