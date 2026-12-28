"""
Web Push, as the browsers and the phones understand it: who may carry a message (`carrier`), closing it so that only the
device can open it (`seal`, RFC 8291), and saying who sends it (`Identity`, RFC 8292). Nothing here is stored or sent.
"""
from __future__ import annotations

import base64
import os
import time
from pathlib import Path
from typing import Optional
from urllib.parse import urlsplit

import jwt
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CURVE = ec.SECP256R1()
RECORD = 4096
PLAIN_MAX = 3900        # with the header and the seal it stays under the 4096 bytes every service takes

# The only ones the server talks to: the address comes from the app, and anything else could be a way into this network.
_HOSTS = ("fcm.googleapis.com",)
_DOMAINS = (".push.services.mozilla.com", ".push.apple.com", ".notify.windows.com")
_ENDPOINT_MAX = 2048


def b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def unb64(text: str) -> bytes:
    """Raises ValueError for what is not base64url."""
    text = text.rstrip("=")
    if not text.isascii() or any(not (c.isalnum() or c in "-_") for c in text):
        raise ValueError("not base64url")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def carrier(endpoint: str) -> Optional[str]:
    """The origin of the service behind an address, or None when it is not one of the known ones, written as they write it."""
    if not 0 < len(endpoint) <= _ENDPOINT_MAX or not endpoint.isascii() or not endpoint.isprintable() or " " in endpoint or "\\" in endpoint:
        return None
    try:
        url = urlsplit(endpoint)
        port = url.port
    except ValueError:
        return None
    host = url.hostname or ""       # already in lower case
    if url.scheme != "https" or url.username is not None or url.password is not None or port not in (None, 443) or url.fragment:
        return None
    if not (host in _HOSTS or any(host.endswith(d) and all(host[:-len(d)].split(".")) for d in _DOMAINS)):
        return None
    if not all(c.isalnum() or c in "-." for c in host) or len(url.path) < 2:
        return None
    return f"https://{host}"


def public_key(text: str) -> bytes:
    """The key of a device: a point of the curve. Raises ValueError."""
    raw = unb64(text)
    if len(raw) != 65:
        raise ValueError("not a P-256 key")
    ec.EllipticCurvePublicKey.from_encoded_point(CURVE, raw)
    return raw


def secret(text: str) -> bytes:
    raw = unb64(text)
    if len(raw) != 16:
        raise ValueError("not a 16-byte secret")
    return raw


def _raw(key: ec.EllipticCurvePublicKey) -> bytes:
    return key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def _derive(salt: bytes, secret_: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(secret_)


def seal(plain: bytes, p256dh: bytes, auth: bytes, *, key: Optional[ec.EllipticCurvePrivateKey] = None, salt: Optional[bytes] = None) -> bytes:
    """The body to send, in `aes128gcm`: one record. `key` and `salt` are new each time; only a test gives them."""
    if len(plain) > PLAIN_MAX:
        raise ValueError("too long")
    key = key or ec.generate_private_key(CURVE)
    salt = salt or os.urandom(16)
    ours = _raw(key.public_key())
    shared = key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(CURVE, p256dh))
    ikm = _derive(auth, shared, b"WebPush: info\0" + p256dh + ours, 32)
    cek = _derive(salt, ikm, b"Content-Encoding: aes128gcm\0", 16)
    nonce = _derive(salt, ikm, b"Content-Encoding: nonce\0", 12)
    header = salt + RECORD.to_bytes(4, "big") + bytes([len(ours)]) + ours
    return header + AESGCM(cek).encrypt(nonce, plain + b"\x02", None)       # 2: the last record


class Identity:
    """The keys this server signs with. The services tie each subscription to them: with others, they all stop working."""

    TOKEN_S = 12 * 3600         # the services take 24 h at most

    def __init__(self, key: ec.EllipticCurvePrivateKey, contact: str):
        self._key, self._contact = key, contact
        self.public = b64(_raw(key.public_key()))
        self._tokens: dict[str, tuple[float, str]] = {}

    def __repr__(self) -> str:
        return f"Identity({self.public})"

    @classmethod
    def kept_in(cls, path: Path, contact: str) -> "Identity":
        """Those in the file, made the first time. Two servers starting at once end with the same ones."""
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            pem = ec.generate_private_key(CURVE).private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
            draft = path.with_name(f".{path.name}.{os.getpid()}.{os.urandom(4).hex()}")
            fd = os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(pem)
                    f.flush()
                    os.fsync(f.fileno())
                try:
                    os.link(draft, path)        # whole or not at all, and never over another one
                except FileExistsError:
                    pass
            finally:
                os.unlink(draft)
        key = serialization.load_pem_private_key(path.read_bytes(), password=None)
        if not isinstance(key, ec.EllipticCurvePrivateKey) or key.curve.name != CURVE.name:
            raise ValueError(f"{path} does not hold a P-256 key")
        return cls(key, contact)

    def authorization(self, origin: str, now: Optional[float] = None) -> str:
        """The header for one service. Used again until half its life: some limit how often it may change."""
        now = time.time() if now is None else now
        until, token = self._tokens.get(origin, (0.0, ""))
        if until - now < self.TOKEN_S / 2:
            until = now + self.TOKEN_S
            token = jwt.encode({"aud": origin, "exp": int(until), "sub": self._contact}, self._key, algorithm="ES256")
            self._tokens[origin] = (until, token)
        return f"vapid t={token}, k={self.public}"
