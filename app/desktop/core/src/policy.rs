//! Which songs the automatic cache keeps. The same rules as `src/shared/offlinePolicy.ts` (web, iOS) and
//! `CachePolicy.java` (Android): keep the three in step.

use serde_json::Value;
use std::collections::HashSet;

const GB: u64 = 1024 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Budget {
    /// The N songs played last.
    Tracks(usize),
    /// As many of them as fit.
    Bytes(u64),
}

impl Default for Budget {
    fn default() -> Self {
        Self::Tracks(30)
    }
}

impl Budget {
    /// From what the page sends: `{ mode, tracks, gb }`, with the default for whatever is not one of the choices.
    pub fn from_json(raw: &Value) -> Self {
        let choice = |key: &str, choices: &[u64], default: u64| raw[key].as_u64().filter(|n| choices.contains(n)).unwrap_or(default);
        if raw["mode"] == "bytes" {
            Self::Bytes(choice("gb", &[1, 2, 5], 1) * GB)
        } else {
            Self::Tracks(choice("tracks", &[30, 50, 100, 200], 30) as usize)
        }
    }
}

#[derive(Clone, Debug)]
pub struct Entry {
    pub id: String,
    pub bytes: u64,
    pub last_played: u64,
    pub pinned: bool,
}

/// What has to go, most recent first. Never a pinned (downloaded) song nor a protected one (being played or written).
pub fn plan_eviction(entries: &[Entry], budget: Budget, protect: &HashSet<String>) -> Vec<String> {
    let mut auto: Vec<&Entry> = entries.iter().filter(|e| !e.pinned).collect();
    auto.sort_by(|a, b| b.last_played.cmp(&a.last_played).then_with(|| a.id.cmp(&b.id)));
    let safe = auto.iter().filter(|e| protect.contains(&e.id));
    let (mut kept, mut used) = safe.fold((0, 0), |(n, bytes), e| (n + 1, bytes + e.bytes));
    let mut out = vec![];
    for e in auto.iter().filter(|e| !protect.contains(&e.id)) {
        let keep = match budget {
            // The last one played stays even when it alone does not fit.
            Budget::Bytes(max) => kept == 0 || used + e.bytes <= max,
            Budget::Tracks(max) => kept < max,
        };
        if keep {
            kept += 1;
            used += e.bytes;
        } else {
            out.push(e.id.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(id: &str, bytes: u64, last_played: u64, pinned: bool) -> Entry {
        Entry { id: id.into(), bytes, last_played, pinned }
    }

    #[test]
    fn reads_only_the_offered_choices() {
        assert_eq!(Budget::from_json(&json!({"mode": "tracks", "tracks": 100})), Budget::Tracks(100));
        assert_eq!(Budget::from_json(&json!({"mode": "bytes", "gb": 5})), Budget::Bytes(5 * GB));
        for junk in [json!(null), json!({"tracks": 7}), json!({"mode": 3, "tracks": "50"}), json!([])] {
            assert_eq!(Budget::from_json(&junk), Budget::default());
        }
    }

    #[test]
    fn drops_the_oldest_but_never_downloads_or_what_plays() {
        let all = [entry("a", 1, 1, false), entry("b", 1, 2, false), entry("c", 1, 3, false), entry("down", 1, 0, true)];
        assert_eq!(plan_eviction(&all, Budget::Tracks(2), &HashSet::new()), ["a"]);
        assert_eq!(plan_eviction(&all, Budget::Tracks(1), &HashSet::from(["a".to_owned()])), ["c", "b"]);
    }

    #[test]
    fn by_size_keeps_at_least_the_last_one() {
        let all = [entry("old", 10, 1, false), entry("huge", 500, 2, false)];
        assert_eq!(plan_eviction(&all, Budget::Bytes(100), &HashSet::new()), ["old"]);
        assert_eq!(plan_eviction(&all, Budget::Bytes(510), &HashSet::new()), [""; 0]);
    }
}
