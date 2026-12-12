"""
Password hashing with Argon2id. Falls back to bcrypt if argon2-cffi unavailable.
"""
from __future__ import annotations

MIN_PASSWORD_LEN = 10
MAX_PASSWORD_LEN = 1024

# Self-service change policy (POST /v1/me/password)
CHANGE_MIN_LEN = 8
CHANGE_MAX_LEN = 256
COMMON_PASSWORDS = frozenset(p.lower() for p in (
    "password", "password1", "password12", "password123", "passw0rd", "p@ssw0rd",
    "12345678", "123456789", "1234567890", "12345678910", "11111111", "00000000",
    "qwertyui", "qwerty123", "qwertyuiop", "1q2w3e4r", "1qaz2wsx", "abc12345",
    "abcd1234", "iloveyou", "admin123", "administrator", "welcome1", "welcome123",
    "letmein1", "letmein123", "changeme", "changeme123", "contrasena", "contrasena1",
    "contraseña", "contraseña1", "contraseña123", "nocturne", "nocturne123",
    "monkey123", "dragon123", "football1", "baseball1", "sunshine1", "princess1",
    "trustno1", "superman1", "master123", "starwars1", "hola1234", "holamundo",
    "123123123", "987654321", "asdfghjk", "asdf1234", "zxcvbnm123",
))


def check_new_password(new: str, current: str) -> str | None:
    """Returns an error code (weak_password / same_password) or None if OK."""
    if new == current:
        return "same_password"
    if len(new) < CHANGE_MIN_LEN or len(new) > CHANGE_MAX_LEN:
        return "weak_password"
    if new.lower() in COMMON_PASSWORDS or len(set(new)) < 3:
        return "weak_password"
    return None


def _get_hasher():
    try:
        from argon2 import PasswordHasher  # type: ignore
        return PasswordHasher()
    except ImportError:
        return None


_hasher = _get_hasher()

# --- Argon2id path -----------------------------------------------------------

def hash_password(password: str) -> str:
    if _hasher:
        return _hasher.hash(password)
    # bcrypt fallback
    import bcrypt  # type: ignore
    return bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()


def verify_password(password: str, hashed: str) -> tuple[bool, bool]:
    """
    Returns (ok, needs_rehash).
    needs_rehash is True when the stored hash used weaker params.
    """
    if _hasher:
        from argon2.exceptions import VerifyMismatchError, VerificationError  # type: ignore
        try:
            ok = _hasher.verify(hashed, password)
            needs_rehash = ok and _hasher.check_needs_rehash(hashed)
            return ok, needs_rehash
        except VerifyMismatchError:
            return False, False
        except VerificationError:
            return False, False
        except Exception:
            return False, False
    # bcrypt fallback
    import bcrypt  # type: ignore
    try:
        ok = bcrypt.checkpw(password.encode(), hashed.encode())
        return ok, False
    except Exception:
        return False, False


def dummy_verify() -> None:
    """Run a dummy hash verification to prevent timing-based user enumeration."""
    if _hasher:
        try:
            _hasher.verify("$argon2id$v=19$m=65536,t=3,p=4$dummysaltsaltsalt$dummyhashXXXXXXXXXXXXXXXXXXXXXXX", "x")
        except Exception:
            pass
    else:
        import bcrypt  # type: ignore
        try:
            bcrypt.checkpw(b"x", b"$2b$12$invalid.hash.for.timing.protection.only")
        except Exception:
            pass
