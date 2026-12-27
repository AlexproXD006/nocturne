//! SemVer 2.0 precedence, the same as `src/shared/version.ts`.

use std::cmp::Ordering;

fn split(version: &str) -> (Vec<u64>, Vec<&str>) {
    let v = version.trim();
    let v = v.strip_prefix(['v', 'V']).unwrap_or(v);
    let v = v.split('+').next().unwrap_or("");
    let (core, pre) = v.split_once('-').unwrap_or((v, ""));
    let core = core.split('.').map(|n| n.parse().unwrap_or(0)).collect();
    (core, if pre.is_empty() { vec![] } else { pre.split('.').collect() })
}

pub fn compare(a: &str, b: &str) -> Ordering {
    let ((core_a, pre_a), (core_b, pre_b)) = (split(a), split(b));
    for i in 0..core_a.len().max(core_b.len()) {
        let by_number = core_a.get(i).unwrap_or(&0).cmp(core_b.get(i).unwrap_or(&0));
        if by_number.is_ne() {
            return by_number;
        }
    }
    // Same core: a release outranks any of its pre-releases.
    if pre_a.is_empty() || pre_b.is_empty() {
        return pre_b.len().cmp(&pre_a.len());
    }
    for (p, q) in pre_a.iter().zip(&pre_b) {
        let part = match (p.parse::<u64>(), q.parse::<u64>()) {
            (Ok(p), Ok(q)) => p.cmp(&q),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            (Err(_), Err(_)) => p.cmp(q),
        };
        if part.is_ne() {
            return part;
        }
    }
    pre_a.len().cmp(&pre_b.len())
}

pub fn is_newer(latest: &str, installed: &str) -> bool {
    compare(latest, installed).is_gt()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_like_semver() {
        let sorted = [
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta.2",
            "1.0.0-beta.11",
            "1.0.0-rc.1",
            "1.0.0",
            "1.0.1",
            "1.10.0",
            "2.0.0",
        ];
        for pair in sorted.windows(2) {
            assert!(is_newer(pair[1], pair[0]), "{} > {}", pair[1], pair[0]);
            assert!(!is_newer(pair[0], pair[1]));
        }
        assert!(compare("v1.2.0+build", "1.2").is_eq());
    }
}
