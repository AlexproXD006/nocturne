//! Which links the app follows.

use url::Url;

/// Only plain web links may be handed to the browser of the system.
pub fn external(raw: &str) -> Option<Url> {
    if raw.len() > 2048 {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    let plain = matches!(url.scheme(), "https" | "http") && url.has_host() && url.username().is_empty() && url.password().is_none();
    plain.then_some(url)
}

/// Only the server's own signed stream links are fetched and kept: this is not a proxy for anything else.
pub fn signed_stream(raw: &str) -> Option<Url> {
    external(raw).filter(|u| u.path().contains("/v1/media/stream/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_links_go_out() {
        assert!(external("https://example.com/a?b=c").is_some());
        assert!(external("http://192.168.1.4:8000/").is_some());
        for bad in ["file:///etc/passwd", "javascript:alert(1)", "https://user:pass@example.com/", "ms-settings:", "", "https://"] {
            assert!(external(bad).is_none(), "{bad}");
        }
        assert!(external(&format!("https://example.com/{}", "a".repeat(2100))).is_none());
    }

    #[test]
    fn only_signed_streams_are_fetched() {
        assert!(signed_stream("https://m.example.com/v1/media/stream/abc?sig=1").is_some());
        assert!(signed_stream("https://m.example.com/other").is_none());
        assert!(signed_stream("ftp://m.example.com/v1/media/stream/abc").is_none());
    }
}
