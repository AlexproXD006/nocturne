//! Updates inside the app. The music server says which one there is and where; the signature says whether to trust it:
//! each installer is signed when it is released, with a key that is on no server, and the signature is published in
//! Nocturne's repository. So a server that has been broken into cannot make the app install something else.

use crate::version::is_newer;
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use ed25519_dalek::{Signature, VerifyingKey};
use futures_util::StreamExt;
use reqwest::Client;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::{fs, io::AsyncWriteExt};
use url::Url;

const PUBLIC_KEY: &str = "MCowBQYDK2VwAyEAqVJnddM0TZTCPr5bLEb6MB5CdCDJQExOSEFV//YBcMc=";
const SIGNATURES: &str = "https://raw.githubusercontent.com/AlexproXD006/nocturne/main/updates/windows";
const MAX_BYTES: u64 = 600 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize)]
pub struct Request {
    url: String,
    sha256: String,
    version: String,
}

impl Request {
    /// The page passes on what the server says, and neither is to be believed.
    fn checked(&self) -> Option<Self> {
        let (url, sha256, version) = (Url::parse(&self.url).ok()?, self.sha256.trim().to_lowercase(), self.version.trim());
        let hash = sha256.len() == 64 && sha256.bytes().all(|b| b.is_ascii_hexdigit());
        (url.scheme() == "https" && url.has_host() && hash && plain_version(version)).then(|| Self {
            url: url.into(),
            sha256,
            version: version.into(),
        })
    }
}

/// `1.2.3` or `1.2.3-beta.4`: it goes into a file name and into an address.
fn plain_version(v: &str) -> bool {
    let (core, pre) = v.split_once('-').map_or((v, None), |(c, p)| (c, Some(p)));
    let numbers: Vec<&str> = core.split('.').collect();
    let number = |n: &&str| (1..=4).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit());
    let label = |p: &str| (1..=32).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.') && !p.contains("..");
    numbers.len() == 3 && numbers.iter().all(number) && pre.is_none_or(label)
}

/// `release/sign_update.py` signs exactly this.
fn signed_text(version: &str, sha256: &str) -> String {
    format!("nocturne-update\nwindows\n{version}\n{sha256}\n")
}

fn is_signed(req: &Request, signature: &str, public_key: &str) -> bool {
    let check = || {
        let der = BASE64.decode(public_key).ok()?;
        // The key is the end of its DER wrapping.
        let key = VerifyingKey::from_bytes(der.last_chunk()?).ok()?;
        let signature = Signature::from_slice(&BASE64.decode(signature.trim()).ok()?).ok()?;
        key.verify_strict(signed_text(&req.version, &req.sha256).as_bytes(), &signature).ok()
    };
    check().is_some()
}

pub struct Updater {
    http: Client,
    signatures: String,
    public_key: String,
    dir: PathBuf,
}

impl Updater {
    pub fn new(http: Client, dir: PathBuf) -> Self {
        Self { http, signatures: SIGNATURES.into(), public_key: PUBLIC_KEY.into(), dir }
    }

    /// Checks that it is newer than what is installed (an old one, also signed, could be offered) and signed, downloads
    /// it and checks what has arrived. Gives the installer, ready to be run.
    pub async fn download(&self, req: &Request, installed: &str, progress: impl Fn(u64, u64)) -> Result<PathBuf, String> {
        let req = req.checked().ok_or("Invalid update")?;
        if !is_newer(&req.version, installed) {
            return Err("not newer".into());
        }
        let signature = self.http.get(format!("{}/{}.sig", self.signatures, req.version)).send().await.and_then(|r| r.error_for_status());
        let signature = signature.map_err(|e| format!("no signature: {e}"))?.text().await.map_err(|e| e.to_string())?;
        if !is_signed(&req, &signature, &self.public_key) {
            return Err("bad signature".into());
        }
        self.fetch(&req, progress).await
    }

    async fn fetch(&self, req: &Request, progress: impl Fn(u64, u64)) -> Result<PathBuf, String> {
        let io = |e: std::io::Error| e.to_string();
        let file = self.dir.join(format!("Nocturne-Setup-{}.exe", req.version));
        fs::create_dir_all(&self.dir).await.map_err(io)?;
        self.forget_others(&file).await;
        if hash_of(&file).await.as_ref() == Some(&req.sha256) {
            progress(1, 1);
            return Ok(file);
        }
        let res = self.http.get(&req.url).send().await.and_then(|r| r.error_for_status()).map_err(|e| e.to_string())?;
        if res.url().scheme() != "https" && !cfg!(test) {
            return Err("redirected off HTTPS".into());
        }
        let total = res.content_length().unwrap_or(0);
        let part = file.with_extension("part");
        let receive = async {
            let mut out = fs::File::create(&part).await.map_err(io)?;
            let (mut hash, mut bytes, mut reported) = (Sha256::new(), 0, Instant::now());
            let mut body = res.bytes_stream();
            while let Some(chunk) = body.next().await {
                let chunk = chunk.map_err(|e| e.to_string())?;
                bytes += chunk.len() as u64;
                if bytes.max(total) > MAX_BYTES {
                    return Err("update too large".to_owned());
                }
                hash.update(&chunk);
                out.write_all(&chunk).await.map_err(io)?;
                if reported.elapsed() >= Duration::from_millis(200) {
                    reported = Instant::now();
                    progress(bytes, total);
                }
            }
            out.sync_all().await.map_err(io)?;
            if hex::encode(hash.finalize()) != req.sha256 {
                return Err("checksum mismatch".to_owned());
            }
            progress(bytes, bytes);
            Ok(())
        };
        if let Err(e) = receive.await {
            let _ = fs::remove_file(&part).await;
            return Err(e);
        }
        fs::rename(&part, &file).await.map_err(io)?;
        Ok(file)
    }

    /// Installers of other versions, which nobody will need.
    async fn forget_others(&self, file: &Path) {
        let Ok(mut dir) = fs::read_dir(&self.dir).await else { return };
        while let Ok(Some(entry)) = dir.next_entry().await {
            if entry.path() != file {
                let _ = fs::remove_file(entry.path()).await;
            }
        }
    }
}

async fn hash_of(file: &Path) -> Option<String> {
    Some(hex::encode(Sha256::digest(fs::read(file).await.ok()?)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use std::{cell::Cell, collections::HashMap};
    use tokio::{io::AsyncReadExt, net::TcpListener};

    fn request(version: &str, sha256: &str) -> Request {
        Request { url: "https://music.example.com/descargar/windows".into(), sha256: sha256.into(), version: version.into() }
    }

    #[test]
    fn trusts_a_real_release_and_nothing_else() {
        let sha = "59cd35c837677fd4ad99ea56083dedc7149d3200c2a309bcbd92b393d7b6cacf";
        let sig = "zToL+pUBOgaVebEcN91YV5QnWsyVxY9zNmJ7kZZRhbg7U0qM1V8/0Kz90lYFiDtVH/oXNXbEV2AVHaQQjdAHDQ==";
        assert!(is_signed(&request("1.5.0", sha), &format!("{sig}\n"), PUBLIC_KEY), "updates/windows/1.5.0.sig");
        assert!(!is_signed(&request("1.5.1", sha), sig, PUBLIC_KEY));
        assert!(!is_signed(&request("1.5.0", &"a".repeat(64)), sig, PUBLIC_KEY));
        for junk in ["", "no", "<html>404</html>", &BASE64.encode([0; 64])] {
            assert!(!is_signed(&request("1.5.0", sha), junk, PUBLIC_KEY));
        }
    }

    #[test]
    fn refuses_odd_requests() {
        let sha = "A".repeat(64);
        assert_eq!(request(" 2.0.0 ", &sha).checked().unwrap().sha256, "a".repeat(64));
        assert!(request("2.0.0-beta.1", &sha).checked().is_some());
        for bad in ["2.0", "2.0.0/../../x", "2.0.0-a..b", "", "2.0.0-", "v2.0.0"] {
            assert!(request(bad, &sha).checked().is_none(), "{bad}");
        }
        assert!(request("2.0.0", "abc").checked().is_none());
        assert!(Request { url: "http://x.example/a".into(), ..request("2.0.0", &sha) }.checked().is_none());
    }

    /// Serves fixed answers over plain HTTP; a missing one is a 404.
    async fn serve(answers: HashMap<&'static str, Vec<u8>>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut req = vec![];
                while !req.ends_with(b"\r\n\r\n") {
                    req.push(socket.read_u8().await.unwrap());
                }
                let path = String::from_utf8(req).unwrap().split(' ').nth(1).unwrap().to_owned();
                let (status, body) = answers.get(path.as_str()).map_or(("404 No", &[][..]), |b| ("200 OK", b));
                socket
                    .write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes())
                    .await
                    .unwrap();
                socket.write_all(body).await.unwrap();
            }
        });
        address
    }

    #[tokio::test]
    async fn downloads_what_was_signed_and_only_once() {
        let installer = vec![42u8; 500_000];
        let good = hex::encode(Sha256::digest(&installer));
        let key = SigningKey::from_bytes(&[7; 32]);
        let sig = BASE64.encode(key.sign(signed_text("2.0.1", &good).as_bytes()).to_bytes());
        let address = serve(HashMap::from([("/2.0.1.sig", sig.into_bytes()), ("/setup", installer.clone()), ("/evil", vec![1; 10])])).await;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("Nocturne-Setup-1.9.9.exe"), "old").unwrap();
        let updater = Updater {
            http: Client::new(),
            signatures: address.clone(),
            public_key: BASE64.encode(key.verifying_key().to_bytes()),
            dir: dir.path().into(),
        };
        let seen = Cell::new(0);
        assert_eq!(updater.download(&request("2.0.1", &good), "2.0.1", |_, _| ()).await, Err("not newer".into()));
        assert_eq!(updater.download(&request("2.0.1", &"b".repeat(64)), "2.0.0", |_, _| ()).await, Err("bad signature".into()));
        assert!(updater.download(&request("2.0.2", &good), "2.0.0", |_, _| ()).await.unwrap_err().starts_with("no signature"));

        let from = |path: &str| Request { url: format!("{address}{path}"), ..request("2.0.1", &good) };
        assert_eq!(updater.fetch(&from("/evil"), |_, _| ()).await, Err("checksum mismatch".into()));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "neither the bad one nor the old one stay");
        let file = updater.fetch(&from("/setup"), |bytes, _| seen.set(bytes)).await.unwrap();
        assert_eq!((std::fs::read(&file).unwrap() == installer, seen.get()), (true, 500_000));
        // Already there and good: the server is not asked again.
        assert_eq!(updater.fetch(&from("/nowhere"), |_, _| ()).await, Ok(file));
    }
}
