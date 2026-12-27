//! The songs on disk: files under `audio/` and an index, in the same places and the same format as the Electron app
//! left them, so that nobody has to download anything again.

use crate::{now_ms, policy, policy::Budget, write_atomic};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Song {
    bytes: u64,
    #[serde(default)]
    pinned: bool,
    #[serde(default)]
    last_played: u64,
    #[serde(default = "mp3")]
    mime: String,
}

fn mp3() -> String {
    "audio/mpeg".into()
}

/// A stored song as the page knows it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stored {
    pub id: String,
    pub bytes: u64,
    pub pinned: bool,
    pub last_played: u64,
}

#[derive(Default)]
struct State {
    songs: BTreeMap<String, Song>,
    budget: Budget,
    /// Changes that can wait for the next `flush` (when a song was last played).
    dirty: bool,
}

pub struct Store {
    dir: PathBuf,
    state: Mutex<State>,
}

impl Store {
    pub fn open(dir: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(dir.join("audio"))?;
        let raw: BTreeMap<String, serde_json::Value> =
            fs::read(dir.join("index.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let store = Self { dir, state: Mutex::default() };
        // A song whose file is gone or has another size (cut half way) is not there.
        let whole = |id: &str, s: &Song| fs::metadata(store.path_of(id)).is_ok_and(|m| m.len() == s.bytes);
        let songs = raw
            .into_iter()
            .filter_map(|(id, v)| Some((id, serde_json::from_value::<Song>(v).ok()?)))
            .filter(|(id, s)| whole(id, s))
            .collect();
        store.lock().songs = songs;
        Ok(store)
    }

    pub fn path_of(&self, id: &str) -> PathBuf {
        self.dir.join("audio").join(&hex::encode(Sha256::digest(id))[..40])
    }

    pub fn part_of(&self, id: &str) -> PathBuf {
        self.path_of(id).with_extension("part")
    }

    pub fn list(&self) -> Vec<Stored> {
        self.lock()
            .songs
            .iter()
            .map(|(id, s)| Stored { id: id.clone(), bytes: s.bytes, pinned: s.pinned, last_played: s.last_played })
            .collect()
    }

    /// Size and type of a stored song.
    pub fn get(&self, id: &str) -> Option<(u64, String)> {
        self.lock().songs.get(id).map(|s| (s.bytes, s.mime.clone()))
    }

    pub fn touch(&self, id: &str) {
        let mut st = self.lock();
        if let Some(s) = st.songs.get_mut(id) {
            s.last_played = now_ms();
            st.dirty = true;
        }
    }

    pub fn set_pinned(&self, id: &str, pinned: bool, protect: &HashSet<String>) {
        let mut st = self.lock();
        if let Some(s) = st.songs.get_mut(id) {
            s.pinned = pinned;
        }
        self.evict(&mut st, protect);
        self.save(&mut st);
    }

    pub fn remove(&self, ids: &[String]) {
        let mut st = self.lock();
        for id in ids {
            st.songs.remove(id);
            let _ = fs::remove_file(self.path_of(id));
        }
        self.save(&mut st);
    }

    /// Everything the automatic cache kept, never a download. Says what went.
    pub fn clear_auto(&self) -> Vec<String> {
        let ids: Vec<String> = self.lock().songs.iter().filter(|(_, s)| !s.pinned).map(|(id, _)| id.clone()).collect();
        self.remove(&ids);
        ids
    }

    pub fn configure(&self, budget: Budget, protect: &HashSet<String>) -> Vec<String> {
        let mut st = self.lock();
        st.budget = budget;
        let gone = self.evict(&mut st, protect);
        self.save(&mut st);
        gone
    }

    /// A finished download takes its place.
    pub fn adopt(&self, id: &str, part: &Path, mime: String, pinned: bool, protect: &HashSet<String>) -> io::Result<u64> {
        let bytes = fs::metadata(part)?.len();
        fs::rename(part, self.path_of(id))?;
        let mut st = self.lock();
        let pinned = pinned || st.songs.get(id).is_some_and(|s| s.pinned);
        st.songs.insert(id.to_owned(), Song { bytes, pinned, last_played: now_ms(), mime });
        self.evict(&mut st, protect);
        self.save(&mut st);
        Ok(bytes)
    }

    /// Writes what was left for later.
    pub fn flush(&self) {
        let mut st = self.lock();
        if st.dirty {
            self.save(&mut st);
        }
    }

    fn evict(&self, st: &mut State, protect: &HashSet<String>) -> Vec<String> {
        let entries: Vec<policy::Entry> = st
            .songs
            .iter()
            .map(|(id, s)| policy::Entry { id: id.clone(), bytes: s.bytes, last_played: s.last_played, pinned: s.pinned })
            .collect();
        let gone = policy::plan_eviction(&entries, st.budget, protect);
        for id in &gone {
            st.songs.remove(id);
            let _ = fs::remove_file(self.path_of(id));
        }
        gone
    }

    /// A lost index only means downloading again, so failing to write it stops nothing.
    fn save(&self, st: &mut State) {
        if let Ok(json) = serde_json::to_vec(&st.songs) {
            st.dirty = write_atomic(&self.dir.join("index.json"), &json).is_err();
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn add(store: &Store, id: &str, bytes: usize, pinned: bool) {
        fs::write(store.part_of(id), vec![7; bytes]).unwrap();
        store.adopt(id, &store.part_of(id), mp3(), pinned, &HashSet::from([id.to_owned()])).unwrap();
    }

    #[test]
    fn opens_what_the_electron_app_left() {
        let dir = tempfile::tempdir().unwrap();
        let audio = dir.path().join("audio");
        fs::create_dir_all(&audio).unwrap();
        // sha256("t1") as `fileNameFor` in the old offline.ts
        let name = &hex::encode(Sha256::digest("t1"))[..40];
        fs::write(audio.join(name), [1, 2, 3]).unwrap();
        let index = r#"{"t1":{"bytes":3,"pinned":true,"lastPlayed":1790000000000,"mime":"audio/flac"},"gone":{"bytes":9},"junk":7}"#;
        fs::write(dir.path().join("index.json"), index).unwrap();
        let store = Store::open(dir.path().into()).unwrap();
        assert_eq!(store.list(), [Stored { id: "t1".into(), bytes: 3, pinned: true, last_played: 1_790_000_000_000 }]);
        assert_eq!(store.get("t1"), Some((3, "audio/flac".into())));
    }

    #[test]
    fn a_file_cut_half_way_does_not_count() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().into()).unwrap();
        add(&store, "a", 100, false);
        fs::write(store.path_of("a"), [0; 50]).unwrap();
        assert!(Store::open(dir.path().into()).unwrap().list().is_empty());
    }

    #[test]
    fn keeps_downloads_and_forgets_the_rest_on_request() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().into()).unwrap();
        add(&store, "auto", 10, false);
        add(&store, "down", 10, true);
        assert_eq!(store.clear_auto(), ["auto"]);
        assert!(!store.path_of("auto").exists() && store.path_of("down").exists());
        let again = Store::open(dir.path().into()).unwrap();
        assert_eq!(again.list().len(), 1);
        again.remove(&["down".into()]);
        assert!(!again.path_of("down").exists() && again.list().is_empty());
    }

    #[test]
    fn makes_room_when_a_download_becomes_automatic() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().into()).unwrap();
        for i in 0..31 {
            add(&store, &format!("t{i}"), 1, true);
            store.lock().songs.get_mut(&format!("t{i}")).unwrap().last_played = i;
        }
        for i in 0..31 {
            store.set_pinned(&format!("t{i}"), false, &HashSet::new());
        }
        assert_eq!(store.list().len(), 30);
        assert_eq!(store.get("t0"), None);
    }

    #[test]
    fn when_it_was_played_reaches_the_disk_with_flush() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().into()).unwrap();
        add(&store, "a", 1, false);
        store.lock().songs.get_mut("a").unwrap().last_played = 5;
        store.touch("a");
        store.flush();
        assert!(Store::open(dir.path().into()).unwrap().list()[0].last_played > 5);
    }
}
