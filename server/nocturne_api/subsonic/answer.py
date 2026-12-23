"""The subsonic-response envelope, as XML (the default), JSON or JSONP."""
from __future__ import annotations

import json
import re
import xml.etree.ElementTree as ET
from typing import Any, Optional

from fastapi import Response

API_VERSION = "1.16.1"
SERVER_TYPE = "nocturne"
SERVER_VERSION = "1.0.0"  # the same GET /v1/info gives
_NAMESPACE = "http://subsonic.org/restapi"
_CALLBACK_RE = re.compile(r"^[A-Za-z0-9_$.]{1,128}$")
# What XML 1.0 cannot carry at all (stray control characters in tags of songs).
_NOT_XML = re.compile("[^\t\n\r\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]")


class SubsonicError(Exception):
    def __init__(self, code: int, message: str, status: int = 200, headers: Optional[dict] = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.headers = headers


def _without_none(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _without_none(v) for k, v in value.items() if v is not None}
    if isinstance(value, (list, tuple)):
        return [_without_none(v) for v in value]
    return value


def _text(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return _NOT_XML.sub("", str(value))


def _fill(element: ET.Element, data: dict) -> None:
    """Plain values are attributes, objects and lists are child elements, `value` is the text."""
    for key, value in data.items():
        if isinstance(value, dict):
            _fill(ET.SubElement(element, key), value)
        elif isinstance(value, list):
            for item in value:
                child = ET.SubElement(element, key)
                if isinstance(item, dict):
                    _fill(child, item)
                else:
                    child.text = _text(item)
        elif key == "value":
            element.text = _text(value)
        else:
            element.set(key, _text(value))


def _xml(envelope: dict) -> bytes:
    root = ET.Element("subsonic-response", xmlns=_NAMESPACE)
    _fill(root, envelope)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def render(params: dict[str, list[str]], body: dict, error: Optional[SubsonicError] = None) -> Response:
    fmt = (params.get("f") or ["xml"])[0]
    callback = (params.get("callback") or [""])[0]
    if fmt == "jsonp" and not _CALLBACK_RE.match(callback):
        fmt = "xml"  # there is no function to hand the answer to
        error = SubsonicError(0 if callback else 10, "Invalid or missing callback.")
        body = {}
    envelope: dict = {"status": "failed" if error else "ok", "version": API_VERSION, "type": SERVER_TYPE,
                      "serverVersion": SERVER_VERSION, "openSubsonic": True}
    if error:
        envelope["error"] = {"code": error.code, "message": error.message}
    else:
        envelope.update(body)
    envelope = _without_none(envelope)
    status = error.status if error else 200
    headers = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", **((error and error.headers) or {})}
    if fmt in ("json", "jsonp"):
        content = json.dumps({"subsonic-response": envelope})
        if fmt == "jsonp":
            return Response(f"{callback}({content});", status, headers, "application/javascript")
        return Response(content, status, headers, "application/json")
    return Response(_xml(envelope), status, headers, "text/xml; charset=utf-8")
