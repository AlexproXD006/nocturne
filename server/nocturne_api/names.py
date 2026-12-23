"""Comparable forms of names: what search and the catalogue match titles and artists by."""
from __future__ import annotations

import re
import unicodedata
from functools import lru_cache
from typing import Optional

_APOSTROPHES = re.compile("['’‘´`]")
_SYMBOL_LETTERS = str.maketrans({"$": "s", "€": "e", "@": "a"})

_EDITION_WORDS = re.compile(
    r"\b(?:deluxe|remaster|remastered|edition|edición|version|versión|expanded|bonus|anniversary|aniversario|"
    r"explicit|reissue|single|ep)\b", re.IGNORECASE)
# Another recording, not another edition: never stripped.
_OTHER_RECORDING = re.compile(r"\b(?:remix|live|en vivo)\b", re.IGNORECASE)
_BRACKETED = re.compile(r"[(\[]([^()\[\]]*)[)\]]")
_SUFFIX = re.compile(r"\s-\s+((?:single|ep|[^-]*\bremaster[^-]*|[^-]*\b(?:edition|version))\s*)$", re.IGNORECASE)


@lru_cache(maxsize=65536)
def fold(text: Optional[str]) -> str:
    """Comparable form: no accents, case or punctuation."""
    text = _APOSTROPHES.sub("", text or "").translate(_SYMBOL_LETTERS)
    text = "".join(c for c in unicodedata.normalize("NFKD", text)
                   if not unicodedata.category(c).startswith("M")).casefold()
    return " ".join("".join(c if c.isalnum() else " " for c in text).split())


@lru_cache(maxsize=65536)
def base_title(text: Optional[str]) -> str:
    """`fold` of a title without what only marks an edition ("(Deluxe)", " - 2011 Remaster")."""
    def edition(marker: str) -> bool:
        return bool(_EDITION_WORDS.search(marker) or "remaster" in marker.casefold()) \
            and not _OTHER_RECORDING.search(marker)

    out = unicodedata.normalize("NFC", text or "")
    out = _BRACKETED.sub(lambda m: " " if edition(m.group(1)) else m.group(0), out).rstrip()
    while True:
        found = _SUFFIX.search(out)
        if not found or _OTHER_RECORDING.search(found.group(1)):
            break
        out = out[:found.start()].rstrip()
    return fold(out) or fold(text)
