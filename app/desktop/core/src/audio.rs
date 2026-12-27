//! Gives the player its audio: from the disk when the song is there, and otherwise from the server while it is being
//! written to the disk, so that what plays is kept without downloading it twice.
//!
//! The web view can only be answered with whole blocks of bytes, never with a stream, so every answer is a piece
//! (206) of at most `PIECE`; the player asks for the next one when it needs it.

use crate::{links, now_ms, store::Store};
use futures_util::StreamExt;
use reqwest::{Client, header};
use std::{
    collections::{HashMap, HashSet},
    io::{self, SeekFrom},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
    },
    time::{Duration, Instant},
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::watch,
};
use url::Url;

const PIECE: u64 = 1024 * 1024;
/// What is waited for before answering while the song is still coming: some seconds of sound.
const ENOUGH: u64 = 96 * 1024;
/// A jump further than this ahead of what has arrived asks the server for that part instead of waiting.
const JUMP: u64 = 512 * 1024;
/// A song nobody has listened to for this long is not downloaded to the end (it was skipped).
const FORGOTTEN: Duration = Duration::from_secs(45);
const REPORT_EVERY: Duration = Duration::from_millis(250);

#[derive(Clone, Debug, serde::Serialize)]
pub struct Progress {
    pub id: String,
    pub bytes: u64,
    pub total: u64,
    pub done: bool,
}

#[derive(Debug, Default)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    fn empty(status: u16) -> Self {
        Self { status, headers: vec![], body: vec![] }
    }
}

/// One song on its way.
struct Arrival {
    state: watch::Sender<Arrived>,
    stop: watch::Sender<bool>,
    pinned: AtomicBool,
    last_read: AtomicU64,
}

#[derive(Clone, Debug, Default)]
struct Arrived {
    /// The server has answered. The size is 0 when it did not say.
    head: Option<(u64, String)>,
    bytes: u64,
    /// How it ended: well, or with the status to give.
    end: Option<Result<u64, u16>>,
}

pub struct Audio {
    store: Arc<Store>,
    http: Client,
    arrivals: Mutex<HashMap<String, Arc<Arrival>>>,
    report: Box<dyn Fn(Progress) + Send + Sync>,
}

impl Audio {
    pub fn new(store: Arc<Store>, http: Client, report: impl Fn(Progress) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { store, http, arrivals: Mutex::default(), report: Box::new(report) })
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    /// Songs being written, which the cache must not touch.
    pub fn arriving(&self) -> HashSet<String> {
        self.lock().keys().cloned().collect()
    }

    /// A song from the disk only.
    pub async fn offline(&self, id: &str, range: Option<&str>) -> Reply {
        match self.store.get(id) {
            Some((size, mime)) => {
                self.store.touch(id);
                self.stored_piece(id, size, &mime, range).await
            }
            None => Reply::empty(404),
        }
    }

    /// A song that is playing from the server.
    pub async fn stream(self: &Arc<Self>, id: &str, url: &str, range: Option<&str>) -> Reply {
        let Some(url) = links::signed_stream(url).filter(|_| valid_id(id)) else {
            return Reply::empty(400);
        };
        if self.store.get(id).is_some() {
            return self.offline(id, range).await;
        }
        let from_start = range.is_none_or(|r| r.trim().starts_with("bytes=0-"));
        let known = self.lock().get(id).cloned();
        let arrival = match known {
            Some(a) => a,
            None if from_start => self.fetch(id, url.clone(), false),
            None => return self.direct(url, range).await,
        };
        arrival.last_read.store(now_ms(), Relaxed);
        let mut state = arrival.state.subscribe();
        let head = match state.wait_for(|s| s.head.is_some() || s.end.is_some()).await {
            Ok(s) => (s.head.clone(), s.end),
            Err(_) => return Reply::empty(502),
        };
        let (total, mime) = match head {
            (Some(h), _) => h,
            (None, end) => return Reply::empty(end.and_then(Result::err).unwrap_or(502)),
        };
        let wanted = match range {
            Some(r) if total > 0 => match parse_range(r, total) {
                Some(w) => w,
                None => return unsatisfiable(total),
            },
            // Without a size, or without a range, only the whole song will do.
            _ => return self.when_whole(id, state, range).await,
        };
        if wanted.0 > state.borrow().bytes + JUMP {
            return self.direct(url, range).await;
        }
        let enough = (wanted.0 + ENOUGH).min(wanted.1 + 1);
        let arrived = match state.wait_for(|s| s.bytes >= enough || s.end.is_some()).await {
            Ok(s) => s.clone(),
            Err(_) => return Reply::empty(502),
        };
        match arrived.end {
            Some(Ok(_)) => self.offline(id, range).await,
            Some(Err(_)) => self.direct(url, range).await,
            None => {
                let last = wanted.1.min(arrived.bytes - 1).min(wanted.0 + PIECE - 1);
                match read(&self.store.part_of(id), wanted.0, last).await {
                    Ok(body) => piece(body, wanted.0, total, &mime),
                    // It has just been finished and is no longer under that name.
                    Err(_) if self.store.get(id).is_some() => self.offline(id, range).await,
                    Err(_) => self.direct(url, range).await,
                }
            }
        }
    }

    /// Downloads a song and waits for it. One that is already coming, because it is playing, is not asked for again.
    pub async fn download(self: &Arc<Self>, id: &str, url: &str, pinned: bool) -> Result<u64, String> {
        let url = links::signed_stream(url).ok_or("Invalid stream URL")?;
        if !valid_id(id) {
            return Err("Invalid track id".into());
        }
        if let Some((bytes, _)) = self.store.get(id) {
            if pinned {
                self.store.set_pinned(id, true, &self.arriving());
            }
            return Ok(bytes);
        }
        let known = self.lock().get(id).cloned();
        let arrival = known.unwrap_or_else(|| self.fetch(id, url, true));
        if pinned {
            arrival.pinned.store(true, Relaxed);
        }
        // Wanted for itself now: it is not dropped because nobody listens.
        arrival.last_read.store(u64::MAX, Relaxed);
        let mut state = arrival.state.subscribe();
        let end = state.wait_for(|s| s.end.is_some()).await.ok().and_then(|s| s.end);
        match end {
            Some(Ok(bytes)) => {
                if pinned {
                    self.store.set_pinned(id, true, &self.arriving());
                }
                Ok(bytes)
            }
            Some(Err(status)) if status >= 400 => Err(format!("HTTP {status}")),
            _ => Err("aborted".into()),
        }
    }

    pub fn abort(&self, id: &str) {
        if let Some(a) = self.lock().get(id) {
            a.stop.send_replace(true);
        }
    }

    pub fn remove(&self, ids: &[String]) {
        for id in ids {
            self.abort(id);
        }
        self.store.remove(ids);
    }

    fn fetch(self: &Arc<Self>, id: &str, url: Url, wanted: bool) -> Arc<Arrival> {
        let mut arrivals = self.lock();
        if let Some(a) = arrivals.get(id) {
            return a.clone();
        }
        let arrival = Arc::new(Arrival {
            state: watch::Sender::default(),
            stop: watch::Sender::default(),
            pinned: AtomicBool::new(false),
            last_read: AtomicU64::new(if wanted { u64::MAX } else { now_ms() }),
        });
        arrivals.insert(id.to_owned(), arrival.clone());
        let (audio, a, id) = (self.clone(), arrival.clone(), id.to_owned());
        tokio::spawn(async move {
            let mut stop = a.stop.subscribe();
            let end = tokio::select! {
                end = audio.receive(&id, url, &a) => end,
                _ = stop.wait_for(|s| *s) => Err(0),
            };
            if end.is_err() {
                let _ = tokio::fs::remove_file(audio.store.part_of(&id)).await;
            }
            audio.lock().remove(&id);
            a.state.send_modify(|s| s.end = Some(end));
            if let Ok(bytes) = end {
                (audio.report)(Progress { id, bytes, total: bytes, done: true });
            }
        });
        arrival
    }

    async fn receive(&self, id: &str, url: Url, a: &Arrival) -> Result<u64, u16> {
        const BROKEN: u16 = 502;
        let res = self.http.get(url).send().await.map_err(|_| BROKEN)?;
        if res.status() != 200 {
            return Err(if res.status().is_success() { BROKEN } else { res.status().as_u16() });
        }
        let total = res.content_length().unwrap_or(0);
        let mime = text_of(&res, header::CONTENT_TYPE).unwrap_or_else(|| "audio/mpeg".into());
        let part = self.store.part_of(id);
        let mut file = File::create(&part).await.map_err(|_| BROKEN)?;
        a.state.send_modify(|s| s.head = Some((total, mime.clone())));
        let mut body = res.bytes_stream();
        let (mut bytes, mut reported) = (0, Instant::now());
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|_| BROKEN)?;
            file.write_all(&chunk).await.map_err(|_| BROKEN)?;
            // Otherwise it could still be on its way to the file when someone reads it.
            file.flush().await.map_err(|_| BROKEN)?;
            bytes += chunk.len() as u64;
            a.state.send_modify(|s| s.bytes = bytes);
            if reported.elapsed() >= REPORT_EVERY {
                reported = Instant::now();
                (self.report)(Progress { id: id.to_owned(), bytes, total, done: false });
            }
            if now_ms().saturating_sub(a.last_read.load(Relaxed)) > FORGOTTEN.as_millis() as u64 {
                return Err(0);
            }
        }
        drop(file);
        if bytes == 0 || (total > 0 && bytes != total) {
            return Err(BROKEN);
        }
        self.store.adopt(id, &part, mime, a.pinned.load(Relaxed), &self.arriving()).map_err(|_| BROKEN)
    }

    async fn when_whole(&self, id: &str, mut state: watch::Receiver<Arrived>, range: Option<&str>) -> Reply {
        let end = state.wait_for(|s| s.end.is_some()).await.ok().and_then(|s| s.end);
        match end {
            Some(Ok(_)) => self.offline(id, range).await,
            _ => Reply::empty(502),
        }
    }

    async fn stored_piece(&self, id: &str, size: u64, mime: &str, range: Option<&str>) -> Reply {
        let path = self.store.path_of(id);
        let Some(range) = range else {
            return match tokio::fs::read(&path).await {
                Ok(body) => {
                    Reply { status: 200, headers: vec![("Content-Type", mime.to_owned()), ("Accept-Ranges", "bytes".into())], body }
                }
                Err(_) => Reply::empty(404),
            };
        };
        let Some((start, end)) = parse_range(range, size) else {
            return unsatisfiable(size);
        };
        match read(&path, start, end.min(start + PIECE - 1)).await {
            Ok(body) => piece(body, start, size, mime),
            Err(_) => Reply::empty(404),
        }
    }

    /// A part that is not going to be kept.
    async fn direct(&self, url: Url, range: Option<&str>) -> Reply {
        let range = match range.and_then(open_start) {
            Some(start) => format!("bytes={start}-{}", start + PIECE - 1),
            None => range.unwrap_or("bytes=0-").to_owned(),
        };
        let Ok(res) = self.http.get(url).header(header::RANGE, range).send().await else {
            return Reply::empty(502);
        };
        let status = res.status().as_u16();
        let names =
            [("Content-Type", header::CONTENT_TYPE), ("Content-Range", header::CONTENT_RANGE), ("Accept-Ranges", header::ACCEPT_RANGES)];
        let headers = names.into_iter().filter_map(|(name, h)| Some((name, text_of(&res, h)?))).collect();
        match res.bytes().await {
            Ok(body) => Reply { status, headers, body: body.into() },
            Err(_) => Reply::empty(502),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Arc<Arrival>>> {
        self.arrivals.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256
}

fn text_of(res: &reqwest::Response, name: header::HeaderName) -> Option<String> {
    Some(res.headers().get(name)?.to_str().ok()?.to_owned())
}

async fn read(path: &std::path::Path, start: u64, end: u64) -> io::Result<Vec<u8>> {
    let mut file = File::open(path).await?;
    file.seek(SeekFrom::Start(start)).await?;
    let mut body = vec![0; (end - start + 1) as usize];
    file.read_exact(&mut body).await?;
    Ok(body)
}

fn piece(body: Vec<u8>, start: u64, total: u64, mime: &str) -> Reply {
    let end = start + body.len() as u64 - 1;
    let headers = vec![
        ("Content-Type", mime.to_owned()),
        ("Accept-Ranges", "bytes".into()),
        ("Content-Range", format!("bytes {start}-{end}/{total}")),
    ];
    Reply { status: 206, headers, body }
}

fn unsatisfiable(total: u64) -> Reply {
    Reply { status: 416, headers: vec![("Content-Range", format!("bytes */{total}"))], body: vec![] }
}

/// The start of a `bytes=N-` range.
fn open_start(range: &str) -> Option<u64> {
    range.trim().strip_prefix("bytes=")?.strip_suffix('-')?.parse().ok()
}

/// First and last byte of a single range, or nothing when it is not one or falls outside.
pub fn parse_range(range: &str, size: u64) -> Option<(u64, u64)> {
    let (a, b) = range.trim().strip_prefix("bytes=")?.split_once('-')?;
    let number = |s: &str| if s.bytes().all(|c| c.is_ascii_digit()) { s.parse::<u64>().ok() } else { None };
    let last = size.checked_sub(1)?;
    let (start, end) = match (a, b) {
        ("", n) => (size.saturating_sub(number(n).filter(|n| *n > 0)?), last),
        (a, "") => (number(a)?, last),
        (a, b) => (number(a)?, number(b)?.min(last)),
    };
    (start <= end && start < size).then_some((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tokio::net::TcpListener;

    /// A music server with one song, which sends it slowly and counts what it is asked for.
    struct Server {
        url: String,
        song: Arc<Vec<u8>>,
        whole: Arc<AtomicUsize>,
        parts: Arc<AtomicUsize>,
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Mode {
        Fast,
        Slow,
        CutShort,
        NoLength,
        Gone,
    }

    async fn serve(size: usize, mode: Mode) -> Server {
        let song: Arc<Vec<u8>> = Arc::new((0..size).map(|i| (i * 31 % 251) as u8).collect());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1/media/stream/s1?sig=x", listener.local_addr().unwrap());
        let (whole, parts) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let server = Server { url, song: song.clone(), whole: whole.clone(), parts: parts.clone() };
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (song, whole, parts) = (song.clone(), whole.clone(), parts.clone());
                tokio::spawn(async move {
                    let mut req = vec![];
                    while !req.ends_with(b"\r\n\r\n") {
                        req.push(socket.read_u8().await?);
                    }
                    let req = String::from_utf8_lossy(&req).to_lowercase();
                    let range = req.lines().find_map(|l| l.strip_prefix("range: ")).and_then(|r| parse_range(r, size as u64));
                    if mode == Mode::Gone {
                        return socket.write_all(b"HTTP/1.1 410 Gone\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    }
                    if let Some((a, b)) = range {
                        parts.fetch_add(1, Relaxed);
                        let head = format!(
                            "HTTP/1.1 206 P\r\nContent-Type: audio/mpeg\r\nContent-Length: {}\r\nContent-Range: bytes {a}-{b}/{size}\r\nConnection: close\r\n\r\n",
                            b - a + 1
                        );
                        socket.write_all(head.as_bytes()).await?;
                        return socket.write_all(&song[a as usize..=b as usize]).await;
                    }
                    whole.fetch_add(1, Relaxed);
                    let length = if mode == Mode::NoLength { String::new() } else { format!("Content-Length: {size}\r\n") };
                    socket
                        .write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: audio/flac\r\n{length}Connection: close\r\n\r\n").as_bytes())
                        .await?;
                    let end = if mode == Mode::CutShort { size / 2 } else { size };
                    for chunk in song[..end].chunks(64 * 1024) {
                        socket.write_all(chunk).await?;
                        if mode == Mode::Slow {
                            tokio::time::sleep(Duration::from_millis(15)).await;
                        }
                    }
                    io::Result::Ok(())
                });
            }
        });
        server
    }

    struct Bench {
        audio: Arc<Audio>,
        reports: Arc<Mutex<Vec<Progress>>>,
        dir: tempfile::TempDir,
    }

    fn bench() -> Bench {
        let dir = tempfile::tempdir().unwrap();
        let reports: Arc<Mutex<Vec<Progress>>> = Arc::default();
        let into = reports.clone();
        let store = Arc::new(Store::open(dir.path().into()).unwrap());
        Bench { audio: Audio::new(store, Client::new(), move |p| into.lock().unwrap().push(p)), reports, dir }
    }

    impl Bench {
        /// Asks as a player does: from the start, and then from where the last piece ended.
        async fn play(&self, url: &str) -> (Vec<u8>, usize) {
            let (mut got, mut pieces) = (vec![], 0);
            loop {
                let r = self.audio.stream("s1", url, Some(&format!("bytes={}-", got.len()))).await;
                assert_eq!(r.status, 206);
                assert!(r.body.len() as u64 <= PIECE && !r.body.is_empty());
                let range = r.headers.iter().find(|h| h.0 == "Content-Range").unwrap().1.clone();
                assert!(range.starts_with(&format!("bytes {}-{}/", got.len(), got.len() + r.body.len() - 1)), "{range}");
                got.extend(r.body);
                pieces += 1;
                if got.len() == range.rsplit('/').next().unwrap().parse::<usize>().unwrap() {
                    return (got, pieces);
                }
            }
        }

        async fn settle(&self) {
            for _ in 0..400 {
                if self.audio.arriving().is_empty() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("still arriving");
        }

        fn leftovers(&self) -> usize {
            std::fs::read_dir(self.dir.path().join("audio")).unwrap().count()
        }
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 10), Some((0, 9)));
        assert_eq!(parse_range("bytes=2-5", 10), Some((2, 5)));
        assert_eq!(parse_range("bytes=2-500", 10), Some((2, 9)));
        assert_eq!(parse_range("bytes=-3", 10), Some((7, 9)));
        assert_eq!(parse_range("bytes=-30", 10), Some((0, 9)));
        for bad in ["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=-", "bytes=a-b", "bytes=+1-2", "0-5", "bytes=0-1,4-5", ""] {
            assert_eq!(parse_range(bad, 10), None, "{bad}");
        }
        assert_eq!(parse_range("bytes=0-", 0), None);
    }

    #[tokio::test]
    async fn plays_while_it_downloads_once_and_then_it_is_offline() {
        let (s, b) = (serve(3_000_000, Mode::Slow).await, bench());
        let (got, pieces) = b.play(&s.url).await;
        assert!(got == *s.song);
        assert!(pieces > 3, "it did not wait for the whole song: {pieces}");
        b.settle().await;
        assert_eq!((s.whole.load(Relaxed), s.parts.load(Relaxed)), (1, 0));
        assert_eq!(b.audio.store().get("s1"), Some((3_000_000, "audio/flac".into())));
        assert!(b.reports.lock().unwrap().last().unwrap().done);
        let r = b.audio.offline("s1", Some("bytes=100-199")).await;
        assert!(r.status == 206 && r.body == s.song[100..200]);
        assert_eq!(b.audio.offline("s1", None).await.body.len(), 3_000_000);
        assert_eq!(b.audio.offline("s1", Some("bytes=3000000-")).await.status, 416);
    }

    #[tokio::test]
    async fn a_jump_ahead_does_not_wait_for_what_is_in_between() {
        let (s, b) = (serve(6_000_000, Mode::Slow).await, bench());
        b.audio.stream("s1", &s.url, Some("bytes=0-")).await;
        let at = 5_500_000;
        let r = b.audio.stream("s1", &s.url, Some(&format!("bytes={at}-"))).await;
        assert!(r.status == 206 && r.body == s.song[at..]);
        assert_eq!(s.parts.load(Relaxed), 1);
        b.settle().await;
        assert!(b.audio.store().get("s1").is_some(), "the download went on");
    }

    #[tokio::test]
    async fn two_requests_at_once_are_one_download() {
        let (s, b) = (serve(1_000_000, Mode::Slow).await, bench());
        let ask = || b.audio.stream("s1", &s.url, Some("bytes=0-"));
        let (x, y, bytes) = tokio::join!(ask(), ask(), b.audio.download("s1", &s.url, true));
        assert_eq!((x.status, y.status, bytes), (206, 206, Ok(1_000_000)));
        assert_eq!(s.whole.load(Relaxed), 1);
        assert!(b.audio.store().list()[0].pinned, "downloaded on purpose while it was playing");
    }

    #[tokio::test]
    async fn a_server_that_does_not_say_the_size() {
        let (s, b) = (serve(300_000, Mode::NoLength).await, bench());
        let r = b.audio.stream("s1", &s.url, Some("bytes=0-")).await;
        assert!(r.status == 206 && r.body == *s.song);
    }

    #[tokio::test]
    async fn a_cut_download_leaves_nothing_behind() {
        let (s, b) = (serve(1_000_000, Mode::CutShort).await, bench());
        assert!(b.audio.download("s1", &s.url, true).await.is_err());
        assert_eq!((b.leftovers(), b.audio.store().list().len()), (0, 0));
    }

    #[tokio::test]
    async fn says_what_the_server_said() {
        let (s, b) = (serve(1000, Mode::Gone).await, bench());
        assert_eq!(b.audio.stream("s1", &s.url, Some("bytes=0-")).await.status, 410);
        assert_eq!(b.audio.download("s1", &s.url, false).await, Err("HTTP 410".into()));
        assert_eq!(b.audio.stream("s1", "https://example.com/other", None).await.status, 400);
        assert_eq!(b.audio.offline("nope", None).await.status, 404);
    }

    #[tokio::test]
    async fn can_be_cancelled_and_started_again() {
        let (s, b) = (serve(6_000_000, Mode::Slow).await, bench());
        let stop = async {
            tokio::time::sleep(Duration::from_millis(60)).await;
            b.audio.abort("s1");
        };
        let (res, ()) = tokio::join!(b.audio.download("s1", &s.url, true), stop);
        assert_eq!(res, Err("aborted".into()));
        assert_eq!(b.leftovers(), 0);
        let fast = serve(500_000, Mode::Fast).await;
        assert_eq!(b.audio.download("s1", &fast.url, true).await, Ok(500_000));
    }
}
