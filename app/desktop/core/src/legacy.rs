//! What the Electron app (Nocturne 1.x) kept, read once so that nobody has to sign in or set anything up again.

use crate::secrets::Vault;
use aes_gcm::{Aes256Gcm, KeyInit, aead::Aead};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use rusty_leveldb::{DB, LdbIterator, Options};
use std::{collections::BTreeMap, fs, path::Path};

/// Where its pages lived.
pub const ORIGIN: &str = "app://nocturne";

fn json(file: &Path) -> Option<serde_json::Value> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}

/// The secrets of `secure-store.json`. Electron sealed them with a key of its own, itself sealed by the system in
/// `Local State`. Whatever cannot be opened is left out: that account signs in again.
pub fn secrets(data: &Path, vault: &dyn Vault) -> BTreeMap<String, String> {
    let read = || {
        let store = json(&data.join("secure-store.json")).or_else(|| json(&data.join("secure-store.json.bak")))?;
        let sealed = store["encrypted"].as_bool()?;
        let key = if sealed { Some(electron_key(data, vault)?) } else { None };
        let open = |value: &serde_json::Value| {
            let raw = BASE64.decode(value.as_str()?).ok()?;
            String::from_utf8(match &key {
                Some(key) => unseal(&raw, key)?,
                None => raw,
            })
            .ok()
        };
        Some(store["entries"].as_object()?.iter().filter_map(|(k, v)| Some((k.clone(), open(v)?))).collect())
    };
    read().unwrap_or_default()
}

fn electron_key(data: &Path, vault: &dyn Vault) -> Option<Vec<u8>> {
    let state = json(&data.join("Local State"))?;
    let sealed = BASE64.decode(state["os_crypt"]["encrypted_key"].as_str()?).ok()?;
    vault.open(sealed.strip_prefix(b"DPAPI")?).ok()
}

/// Chromium's format: `v10`, 12 bytes of nonce, AES-256-GCM.
fn unseal(raw: &[u8], key: &[u8]) -> Option<Vec<u8>> {
    let (nonce, sealed) = raw.strip_prefix(b"v10")?.split_at_checked(12)?;
    Aes256Gcm::new_from_slice(key).ok()?.decrypt(nonce.into(), sealed).ok()
}

/// What a page of `origin` had in its localStorage. Read from a copy in `scratch`, because opening the database
/// changes it. `keep` picks the keys.
pub fn local_storage(data: &Path, origin: &str, scratch: &Path, keep: impl Fn(&str) -> bool) -> BTreeMap<String, String> {
    let copy = scratch.join("old-storage");
    let _ = fs::remove_dir_all(&copy);
    let found = copy_flat(&data.join("Local Storage").join("leveldb"), &copy).and_then(|()| read_storage(&copy, origin, keep));
    let _ = fs::remove_dir_all(&copy);
    found.unwrap_or_default()
}

fn copy_flat(from: &Path, to: &Path) -> Option<()> {
    let files = fs::read_dir(from).ok()?;
    fs::create_dir_all(to).ok()?;
    for file in files.flatten() {
        // Its lock can be held by an app that is still closing, and is not needed.
        if file.file_name() != "LOCK" && file.path().is_file() {
            fs::copy(file.path(), to.join(file.file_name())).ok()?;
        }
    }
    Some(())
}

fn read_storage(dir: &Path, origin: &str, keep: impl Fn(&str) -> bool) -> Option<BTreeMap<String, String>> {
    let mut db = DB::open(dir, Options { create_if_missing: false, ..Options::default() }).ok()?;
    let prefix = format!("_{origin}\0");
    let mut all = db.new_iter().ok()?;
    let mut out = BTreeMap::new();
    all.seek(prefix.as_bytes());
    let (mut key, mut value) = (vec![], vec![]);
    while all.current(&mut key, &mut value) {
        let Some(name) = key.strip_prefix(prefix.as_bytes()) else { break };
        if let (Some(name), Some(value)) = (text(name), text(&value))
            && keep(&name)
        {
            out.insert(name, value);
        }
        if !all.advance() {
            break;
        }
    }
    Some(out)
}

/// Chromium writes one byte for the encoding (0: UTF-16, 1: Latin-1) and then the text.
fn text(raw: &[u8]) -> Option<String> {
    match raw.split_first()? {
        (0, utf16) if utf16.len() % 2 == 0 => {
            let units: Vec<u16> = utf16.as_chunks().0.iter().map(|b| u16::from_le_bytes(*b)).collect();
            String::from_utf16(&units).ok()
        }
        (1, latin) => Some(latin.iter().map(|&b| char::from(b)).collect()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::Plain;
    use serde_json::json;

    #[test]
    fn reads_the_storage_a_real_chromium_wrote() {
        let data = tempfile::tempdir().unwrap();
        let db = data.path().join("Local Storage/leveldb");
        fs::create_dir_all(&db).unwrap();
        copy_flat(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/electron"), &db).unwrap();
        fs::write(db.join("LOCK"), "").unwrap();
        let before = fs::read_dir(&db).unwrap().count();
        let scratch = tempfile::tempdir().unwrap();
        let read = |origin| local_storage(data.path(), origin, scratch.path(), |k| k.starts_with("nocturne."));
        let got = read("http://127.0.0.1:4700");
        assert_eq!(got["nocturne.settings.v1"], r#"{"theme":"clear","volume":0.8}"#, "the last value, not an older one");
        assert_eq!(got["nocturne.unicode"], "canción ñ 夜 🌙");
        assert_eq!(got["nocturne.latin"], "canción");
        assert_eq!(got["nocturne.filler"], "short");
        assert!(got.contains_key("nocturne.theme-migrated.v200") && !got.contains_key("nocturne.gone"));
        assert_eq!(got.len(), 5, "neither what was deleted nor what is not ours: {:?}", got.keys());
        assert!(read(ORIGIN).is_empty());
        assert_eq!(fs::read_dir(&db).unwrap().count(), before, "the original is as it was");
        assert_eq!(fs::read_dir(scratch.path()).unwrap().count(), 0);
    }

    #[test]
    fn nothing_to_read_is_no_problem() {
        let dir = tempfile::tempdir().unwrap();
        assert!(local_storage(dir.path(), ORIGIN, dir.path(), |_| true).is_empty());
        assert!(secrets(dir.path(), &Plain).is_empty());
        fs::write(dir.path().join("secure-store.json"), "{").unwrap();
        assert!(secrets(dir.path(), &Plain).is_empty());
    }

    #[test]
    fn opens_the_session_electron_sealed() {
        let dir = tempfile::tempdir().unwrap();
        let key = [9u8; 32];
        let nonce = [3u8; 12];
        let seal = |s: &str| {
            BASE64.encode(
                [b"v10", &nonce[..], &Aes256Gcm::new_from_slice(&key).unwrap().encrypt(&nonce.into(), s.as_bytes()).unwrap()].concat(),
            )
        };
        let write = |name: &str, v: serde_json::Value| fs::write(dir.path().join(name), v.to_string()).unwrap();
        write("Local State", json!({"os_crypt": {"encrypted_key": BASE64.encode([b"DPAPI", &key[..]].concat())}}));
        write(
            "secure-store.json",
            json!({"v": 1, "encrypted": true, "entries": {"session": seal("tóken"), "odd": "AAAA", "old": BASE64.encode("v10tooshort")}}),
        );
        assert_eq!(secrets(dir.path(), &Plain), BTreeMap::from([("session".into(), "tóken".into())]));
        // Another key (another computer, another user): signs in again, and nothing breaks.
        write("Local State", json!({"os_crypt": {"encrypted_key": BASE64.encode([b"DPAPI", &[1u8; 32][..]].concat())}}));
        assert!(secrets(dir.path(), &Plain).is_empty());
        write("secure-store.json", json!({"v": 1, "encrypted": false, "entries": {"session": BASE64.encode("tóken")}}));
        assert_eq!(secrets(dir.path(), &Plain)["session"], "tóken");
    }
}
