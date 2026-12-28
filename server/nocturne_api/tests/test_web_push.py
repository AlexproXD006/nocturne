"""Web Push by itself: the example of the standard, who may be called, and the keys of the server."""
from __future__ import annotations

import multiprocessing
import os
import stat

import jwt
import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from nocturne_api import web_push
from nocturne_api.web_push import Identity, b64, carrier, seal, unb64

# RFC 8291, section 5 and appendix A.
DEVICE = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
DEVICE_KEY = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"
AUTH = "BTBZMqHH6r4Tts7J_aSIgg"
SERVER_KEY = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"
SALT = "DGv6ra1nlYgDCS1FRnbzlw"
SEALED = ("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6"
          "cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")


def private(text: str) -> ec.EllipticCurvePrivateKey:
    return ec.derive_private_key(int.from_bytes(unb64(text), "big"), web_push.CURVE)


def opened(body: bytes, key: ec.EllipticCurvePrivateKey, auth: bytes) -> bytes:
    """What the device does with it."""
    ours = key.public_key().public_bytes(web_push.serialization.Encoding.X962, web_push.serialization.PublicFormat.UncompressedPoint)
    salt, size, theirs = body[:16], int.from_bytes(body[16:20], "big"), body[21:21 + body[20]]
    assert size == 4096 and len(body) <= 4096

    def derive(s, secret, info, n):
        return HKDF(algorithm=hashes.SHA256(), length=n, salt=s, info=info).derive(secret)
    shared = key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(web_push.CURVE, theirs))
    ikm = derive(auth, shared, b"WebPush: info\0" + ours + theirs, 32)
    plain = AESGCM(derive(salt, ikm, b"Content-Encoding: aes128gcm\0", 16)).decrypt(derive(salt, ikm, b"Content-Encoding: nonce\0", 12), body[21 + body[20]:], None)
    assert plain[-1:] == b"\x02"
    return plain[:-1]


def test_the_example_of_the_standard():
    text = b"When I grow up, I want to be a watermelon"
    assert b64(seal(text, unb64(DEVICE), unb64(AUTH), key=private(SERVER_KEY), salt=unb64(SALT))) == SEALED
    assert opened(unb64(SEALED), private(DEVICE_KEY), unb64(AUTH)) == text


def test_each_one_is_closed_differently_and_only_so_long():
    one, two = (seal(b"hola", unb64(DEVICE), unb64(AUTH)) for _ in range(2))
    assert one[:86] != two[:86] and opened(one, private(DEVICE_KEY), unb64(AUTH)) == opened(two, private(DEVICE_KEY), unb64(AUTH)) == b"hola"
    assert len(opened(seal(b"x" * web_push.PLAIN_MAX, unb64(DEVICE), unb64(AUTH)), private(DEVICE_KEY), unb64(AUTH))) == web_push.PLAIN_MAX
    with pytest.raises(ValueError):
        seal(b"x" * (web_push.PLAIN_MAX + 1), unb64(DEVICE), unb64(AUTH))


@pytest.mark.parametrize("endpoint, origin", [
    ("https://fcm.googleapis.com/fcm/send/abc:DEF-_1", "https://fcm.googleapis.com"),
    ("https://FCM.GoogleApis.com:443/wp/x", "https://fcm.googleapis.com"),
    ("https://updates.push.services.mozilla.com/wpush/v2/g", "https://updates.push.services.mozilla.com"),
    ("https://web.push.apple.com/QM", "https://web.push.apple.com"),
    ("https://db5p.notify.windows.com/w/?token=BQ%3d", "https://db5p.notify.windows.com"),
])
def test_known_services(endpoint, origin):
    assert carrier(endpoint) == origin


@pytest.mark.parametrize("endpoint", [
    "", "x", "http://fcm.googleapis.com/x", "ftp://fcm.googleapis.com/x", "//fcm.googleapis.com/x",
    "https://fcm.googleapis.com", "https://fcm.googleapis.com/", "https://fcm.googleapis.com./x", "https://fcm.googleapis.com:8443/x",
    "https://fcm.googleapis.com:80/x", "https://fcm.googleapis.com:x/x", "https://me@fcm.googleapis.com/x", "https://@fcm.googleapis.com/x",
    "https://fcm.googleapis.com:443@10.0.0.1/x", "https://fcm.googleapis.com@10.0.0.1/x", "https://10.0.0.1#@fcm.googleapis.com/x",
    "https://10.0.0.1/?x=.push.apple.com", "https://10.0.0.1\\@fcm.googleapis.com/x", "https://10.0.0.1/x#.push.apple.com",
    "https://fcm.googleapis.com/x#y", "https://fcm.googleapis.com.evil.example/x", "https://xfcm.googleapis.com/x", "https://a.fcm.googleapis.com/x",
    "https://evilpush.apple.com/x", "https://push.apple.com/x", "https://.push.apple.com/x", "https://a..push.apple.com/x",
    "https://web.push.apple.com.evil.example/x", "https://notify.windows.com/x", "https://localhost/x", "https://127.0.0.1/x", "https://[::1]/x",
    "https://fcm.googleapis.com/a b", "https://fcm.googleapis.com/a\nb", "https://fcm.goog\tleapis.com/x", "\thttps://fcm.googleapis.com/x",
    "https://fcm%2egoogleapis.com/x", "https://a%00.push.apple.com/x", "https://a/.push.apple.com/x", "https://a_b.push.apple.com/x",
    "https://ﬀcm.googleapis.com/x", "https://fcm。googleapis.com/x", "https://fcm.googleapis.com/" + "x" * 2048,
])
def test_nobody_else_is_called(endpoint):
    assert carrier(endpoint) is None


@pytest.mark.parametrize("read, text", [
    (web_push.public_key, ""), (web_push.public_key, "x"), (web_push.public_key, b64(b"\x04" + b"\x01" * 64)), (web_push.public_key, b64(b"\x04" * 64)),
    (web_push.public_key, DEVICE[:-1] + "!"), (web_push.public_key, "ñ" + DEVICE[1:]), (web_push.secret, ""), (web_push.secret, b64(b"x" * 15)), (web_push.secret, "a b"),
])
def test_keys_that_are_not(read, text):
    with pytest.raises(ValueError):
        read(text)


def test_keys_that_are():
    assert b64(web_push.public_key(DEVICE + "=")) == DEVICE and b64(web_push.secret(AUTH + "==")) == AUTH


def _public(path, out):
    out.put(Identity.kept_in(path, "mailto:a@example.com").public)


def test_two_servers_starting_at_once_have_the_same_keys(tmp_path):
    path, ctx = tmp_path / "data" / "push-key.pem", multiprocessing.get_context("spawn")
    out = ctx.Queue()
    several = [ctx.Process(target=_public, args=(path, out)) for _ in range(4)]
    [p.start() for p in several]
    got = {out.get(timeout=60) for _ in several}
    [p.join() for p in several]
    assert len(got) == 1 and got == {Identity.kept_in(path, "mailto:a@example.com").public}
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600 and os.listdir(path.parent) == ["push-key.pem"]
    assert "PRIVATE" not in repr(Identity.kept_in(path, "x")) and len(unb64(got.pop())) == 65


def test_a_file_that_is_something_else_is_left_as_it_is(tmp_path):
    path = tmp_path / "push-key.pem"
    path.write_text("no")
    with pytest.raises(ValueError):
        Identity.kept_in(path, "mailto:a@example.com")
    assert path.read_text() == "no"


def test_the_signature_is_for_one_service_and_is_used_again(tmp_path):
    me = Identity.kept_in(tmp_path / "k.pem", "https://music.example")
    header = me.authorization("https://web.push.apple.com", now=1_000_000)
    token, key = header.removeprefix("vapid t=").split(", k=")
    public = ec.EllipticCurvePublicKey.from_encoded_point(web_push.CURVE, unb64(key))
    said = jwt.decode(token, public, algorithms=["ES256"], audience="https://web.push.apple.com", options={"verify_exp": False})
    assert said == {"aud": "https://web.push.apple.com", "exp": 1_000_000 + 12 * 3600, "sub": "https://music.example"} and key == me.public
    assert me.authorization("https://web.push.apple.com", now=1_000_000 + 5 * 3600) == header
    assert me.authorization("https://web.push.apple.com", now=1_000_000 + 7 * 3600) != header
    assert me.authorization("https://fcm.googleapis.com", now=1_000_000) != header
