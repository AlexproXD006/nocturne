use nocturne_core::secrets::{Plain, Vault};
use std::{io, path::Path, process::Command};
use tauri::WebviewWindow;

pub const PLATFORM: &str = std::env::consts::OS;

pub fn prepare() {}

pub fn register_links() {}

pub fn tag_shortcut(_link: &str) {}

pub fn cannot_start(why: &str) {
    eprintln!("Nocturne cannot start: {why}");
    std::process::exit(1);
}

pub fn vault() -> Box<dyn Vault> {
    Box::new(Plain)
}

pub fn open(link: &str) -> io::Result<()> {
    Command::new("xdg-open").arg(link).spawn().map(drop)
}

pub fn notify(_group: &str, _tag: &str, _title: &str, _body: &str, _on_click: impl Fn() + Send + 'static) -> bool {
    false
}

pub fn clear_notification(_group: &str, _tag: &str) {}

pub fn installed() -> bool {
    false
}

pub fn run_installer(_file: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

pub fn add_glass(_window: &WebviewWindow) -> Option<&'static str> {
    None
}
