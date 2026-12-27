//! What depends on the operating system. The app is for Windows; on Linux it runs well enough to test the rest.

#[cfg(windows)]
#[path = "system/windows.rs"]
mod os;
#[cfg(not(windows))]
#[path = "system/other.rs"]
mod os;

pub use os::*;

/// Hands a link to the browser. The caller has checked that it is one (`links::external`).
pub fn open_link(url: &url::Url) -> std::io::Result<()> {
    os::open(url.as_str())
}
