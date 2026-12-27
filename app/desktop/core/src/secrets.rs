//! The session, encrypted by the system for this user (DPAPI on Windows).

use crate::write_atomic;
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, io, path::PathBuf, sync::Mutex};

pub const VALUE_MAX: usize = 64 * 1024;

/// What seals a secret so that only this user of this computer can open it.
pub trait Vault: Send + Sync {
    /// False when the system has nothing to offer and `seal` leaves it as it is.
    fn protects(&self) -> bool;
    fn seal(&self, plain: &[u8]) -> io::Result<Vec<u8>>;
    fn open(&self, sealed: &[u8]) -> io::Result<Vec<u8>>;
}

/// No protection at all: the file is only as private as the user's folder.
pub struct Plain;

impl Vault for Plain {
    fn protects(&self) -> bool {
        false
    }
    fn seal(&self, plain: &[u8]) -> io::Result<Vec<u8>> {
        Ok(plain.to_vec())
    }
    fn open(&self, sealed: &[u8]) -> io::Result<Vec<u8>> {
        Ok(sealed.to_vec())
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct File {
    encrypted: bool,
    entries: BTreeMap<String, String>,
}

pub struct Secrets {
    path: PathBuf,
    vault: Box<dyn Vault>,
    file: Mutex<File>,
}

/// Lowercase, short and nothing that could be a path.
pub fn valid_key(key: &str) -> bool {
    let ok = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    key.len() <= 64 && key.starts_with(ok) && key.chars().all(|c| ok(c) || "._-".contains(c))
}

impl Secrets {
    pub fn load(path: PathBuf, vault: Box<dyn Vault>) -> Self {
        let encrypted = vault.protects();
        let read = |p: &PathBuf| fs::read(p).ok().and_then(|b| serde_json::from_slice::<File>(&b).ok());
        let file = read(&path).filter(|f| f.encrypted == encrypted).unwrap_or(File { encrypted, ..File::default() });
        Self { path, vault, file: Mutex::new(file) }
    }

    pub fn protected(&self) -> bool {
        self.vault.protects()
    }

    pub fn get(&self, key: &str) -> Option<String> {
        let sealed = BASE64.decode(self.lock().entries.get(key)?).ok()?;
        // What cannot be opened now may be another day: it is left alone.
        String::from_utf8(self.vault.open(&sealed).ok()?).ok()
    }

    pub fn set(&self, key: &str, value: &str) -> io::Result<()> {
        if !valid_key(key) || value.len() > VALUE_MAX {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let sealed = BASE64.encode(self.vault.seal(value.as_bytes())?);
        self.change(|entries| _ = entries.insert(key.to_owned(), sealed))
    }

    pub fn delete(&self, key: &str) -> io::Result<()> {
        self.change(|entries| _ = entries.remove(key))
    }

    /// On disk first, so that memory never says something that would not be there after a restart.
    fn change(&self, edit: impl FnOnce(&mut BTreeMap<String, String>)) -> io::Result<()> {
        let mut file = self.lock();
        let mut next = file.clone();
        edit(&mut next.entries);
        write_atomic(&self.path, &serde_json::to_vec(&next)?)?;
        *file = next;
        Ok(())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, File> {
        self.file.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Good enough to see that what is written is not what was given.
    struct Rot;
    impl Vault for Rot {
        fn protects(&self) -> bool {
            true
        }
        fn seal(&self, plain: &[u8]) -> io::Result<Vec<u8>> {
            Ok([b"R", &plain.iter().map(|b| b ^ 0x5a).collect::<Vec<_>>()[..]].concat())
        }
        fn open(&self, sealed: &[u8]) -> io::Result<Vec<u8>> {
            match sealed {
                [b'R', rest @ ..] => Ok(rest.iter().map(|b| b ^ 0x5a).collect()),
                _ => Err(io::ErrorKind::InvalidData.into()),
            }
        }
    }

    #[test]
    fn keeps_a_secret_between_runs_and_never_in_the_clear() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        let s = Secrets::load(path.clone(), Box::new(Rot));
        assert_eq!(s.get("refresh"), None);
        s.set("refresh", "tóken-secreto").unwrap();
        let on_disk = fs::read_to_string(&path).unwrap();
        assert!(!on_disk.contains("secreto") && !on_disk.contains(&BASE64.encode("tóken-secreto")));
        let again = Secrets::load(path.clone(), Box::new(Rot));
        assert_eq!(again.get("refresh").as_deref(), Some("tóken-secreto"));
        again.delete("refresh").unwrap();
        assert_eq!(Secrets::load(path, Box::new(Rot)).get("refresh"), None);
    }

    #[test]
    fn does_not_read_as_plain_what_was_sealed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        Secrets::load(path.clone(), Box::new(Rot)).set("a", "b").unwrap();
        assert_eq!(Secrets::load(path, Box::new(Plain)).get("a"), None);
    }

    #[test]
    fn refuses_odd_keys_and_huge_values() {
        let dir = tempfile::tempdir().unwrap();
        let s = Secrets::load(dir.path().join("s.json"), Box::new(Plain));
        for bad in ["", "../x", "A", "-a", "a b", &"a".repeat(65)] {
            assert!(s.set(bad, "v").is_err(), "{bad}");
        }
        assert!(s.set("ok", &"x".repeat(VALUE_MAX + 1)).is_err());
        assert!(s.set("account.token-1", "v").is_ok());
    }
}
