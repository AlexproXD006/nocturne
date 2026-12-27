//! Everything Nocturne's desktop app does that is not a window. It knows nothing of Tauri or of Windows, so all of it
//! is tested on any computer (`cargo test -p nocturne-core`).

pub mod audio;
pub mod legacy;
pub mod links;
pub mod policy;
pub mod secrets;
pub mod store;
pub mod update;
pub mod version;
pub mod window;

use std::{fs, io, path::Path, time::SystemTime};

/// Milliseconds since 1970, as JavaScript counts them.
pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// Writes a small file so that a power cut leaves either the old one or the new one.
pub(crate) fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let file = fs::File::create(&tmp)?;
    io::Write::write_all(&mut &file, data)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&tmp, path)
}
