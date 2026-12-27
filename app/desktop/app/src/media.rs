//! `nocturne-offline` and `nocturne-stream`: the two addresses the player takes its audio from.

use crate::Services;
use nocturne_core::audio::Reply;
use percent_encoding::percent_decode_str;
use tauri::{
    Manager, Runtime, UriSchemeContext, UriSchemeResponder,
    http::{Request, Response},
};
use url::form_urlencoded;

/// `nocturne-offline/<id>`: a song that is on the disk.
pub fn offline<R: Runtime>(ctx: UriSchemeContext<'_, R>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let audio = ctx.app_handle().state::<Services>().audio.clone();
    tauri::async_runtime::spawn(async move {
        let id = percent_decode_str(request.uri().path().trim_start_matches('/')).decode_utf8_lossy();
        answer(responder, audio.offline(&id, range_of(&request)).await);
    });
}

/// `nocturne-stream/?id=<id>&u=<signed address>`: a song from the server, which stays on the disk.
pub fn stream<R: Runtime>(ctx: UriSchemeContext<'_, R>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let audio = ctx.app_handle().state::<Services>().audio.clone();
    tauri::async_runtime::spawn(async move {
        let query = request.uri().query().unwrap_or("").as_bytes();
        let value = |name: &str| form_urlencoded::parse(query).find(|(k, _)| k == name).map(|(_, v)| v.into_owned()).unwrap_or_default();
        answer(responder, audio.stream(&value("id"), &value("u"), range_of(&request)).await);
    });
}

fn range_of(request: &Request<Vec<u8>>) -> Option<&str> {
    request.headers().get("range")?.to_str().ok()
}

fn answer(responder: UriSchemeResponder, reply: Reply) {
    let mut res = Response::builder()
        .status(reply.status)
        // The player passes the sound through Web Audio, which asks for this.
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")
        .header("Cache-Control", "no-store")
        .header("Content-Length", reply.body.len());
    for (name, value) in reply.headers {
        res = res.header(name, value);
    }
    responder.respond(res.body(reply.body).unwrap_or_default());
}
