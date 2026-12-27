//! Which links the app follows, and which ones open it.

use url::{Url, form_urlencoded};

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

/// The scheme that Windows opens the app for (`src/shared/appLinks.ts`; also in installer/nocturne.nsi).
pub const SCHEME: &str = "nocturne";

const KINDS: [&str; 3] = ["amigo", "lista", "juntos"];

/// `nocturne://open?amigo=<token>&server=<origin>`, written again from its checked parts. Any program or page can
/// start the app with whatever it likes, so nothing else of it goes on.
pub fn opens_app(raw: &str) -> Option<String> {
    if raw.len() > 2048 {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    let plain = url.username().is_empty() && url.password().is_none() && url.port().is_none() && url.fragment().is_none();
    if url.scheme() != SCHEME || url.host_str() != Some("open") || !matches!(url.path(), "" | "/") || !plain {
        return None;
    }
    let (mut thing, mut server) = (None, None);
    for (key, value) in url.query_pairs() {
        let known = KINDS.into_iter().find(|k| *k == key);
        let wrong = match known {
            Some(kind) if is_token(&value) => thing.replace((kind, value)).is_some(),
            Some(_) => true,
            None if key == "server" => server.replace(origin(&value)?).is_some(),
            None => false,
        };
        // Twice, or not well written.
        if wrong {
            return None;
        }
    }
    let ((kind, token), server) = (thing?, server?);
    let query = form_urlencoded::Serializer::new(String::new()).append_pair(kind, &token).append_pair("server", &server).finish();
    Some(format!("{SCHEME}://open?{query}"))
}

fn is_token(s: &str) -> bool {
    (8..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

/// The address of a server and nothing more: no path, no credentials.
fn origin(raw: &str) -> Option<String> {
    let url = external(raw)?;
    // The parser would mend what is written in other ways.
    let rest = raw.split_once("://")?.1;
    let bare = !rest.strip_suffix('/').unwrap_or(rest).contains(['/', '\\', '?', '#', '@']) && !rest.contains(char::is_whitespace);
    bare.then(|| url.origin().ascii_serialization())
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

    #[test]
    fn a_link_opens_the_app() {
        let token = "Ab3_-Ab3_-Ab3_-";
        for kind in KINDS {
            let link = format!("nocturne://open?{kind}={token}&server=https%3A%2F%2Fmusic.example.com");
            assert_eq!(opens_app(&link).as_deref(), Some(link.as_str()));
        }
        // As a browser or Windows may leave it.
        let same = "nocturne://open?juntos=abcd1234&server=http%3A%2F%2F192.168.1.4%3A8000";
        for other in [
            "NOCTURNE://open/?server=http://192.168.1.4:8000/&juntos=abcd1234",
            "nocturne://open?juntos=abcd1234&x=1&server=HTTP://192.168.1.4:8000",
        ] {
            assert_eq!(opens_app(other).as_deref(), Some(same), "{other}");
        }
    }

    #[test]
    fn nothing_else_opens_it() {
        let server = "server=https%3A%2F%2Fmusic.example.com";
        for bad in [
            String::new(),
            "--tag-shortcuts".into(),
            "https://music.example.com/app/?amigo=abcd12345".into(),
            format!("nocturne-offline://open?amigo=abcd12345&{server}"),
            format!("nocturne://close?amigo=abcd12345&{server}"),
            format!("nocturne://open/more?amigo=abcd12345&{server}"),
            format!("nocturne://me@open?amigo=abcd12345&{server}"),
            format!("nocturne://open:1?amigo=abcd12345&{server}"),
            format!("nocturne://open?amigo=abcd12345&{server}#x"),
            format!("nocturne://open?{server}"),
            format!("nocturne://open?admin=abcd12345&{server}"),
            "nocturne://open?amigo=abcd12345".into(),
            format!("nocturne://open?amigo=short&{server}"),
            format!("nocturne://open?amigo=abcd%22%29%3Balert&{server}"),
            format!("nocturne://open?amigo={}&{server}", "a".repeat(65)),
            format!("nocturne://open?amigo=abcd12345&lista=abcd12345&{server}"),
            format!("nocturne://open?amigo=abcd12345&amigo=abcd12345&{server}"),
            format!("nocturne://open?amigo=abcd12345&{server}&{server}"),
            format!("nocturne://open?amigo=abcd12345&{server}&x={}", "a".repeat(2100)),
        ] {
            assert!(opens_app(&bad).is_none(), "{bad}");
        }
        for bad in [
            "ftp://a.example",
            "https://a.example/path",
            "https://a.example/?q",
            "https://a.example#x",
            "https://u:p@a.example",
            "https://a.example\\b",
            "a.example",
            "javascript:alert(1)",
            "https://",
            "",
        ] {
            let link = form_urlencoded::Serializer::new("nocturne://open?amigo=abcd12345".to_owned()).append_pair("server", bad).finish();
            assert!(opens_app(&link).is_none(), "{bad}");
        }
    }
}
