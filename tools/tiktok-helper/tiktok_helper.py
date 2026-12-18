#!/usr/bin/env python3
"""Local helper for the "Post to TikTok" page on timelesstraveldiaries.github.io.

Why this exists
---------------
The public website is a static GitHub Pages site, so it must never hold the
TikTok client secret. TikTok's token exchange
(POST https://open.tiktokapis.com/v2/oauth/token/) needs that secret, and
TikTok recommends keeping user tokens server side. This helper runs on your
own computer, listens only on 127.0.0.1, and does every call that needs the
secret or the user's access token. The web page only talks to this helper.

Nothing secret is written to disk: the client secret comes from an environment
variable, Windows Credential Manager (through the optional `keyring` package)
or a hidden prompt, and the access token lives only in memory until you stop
the helper.

Run it with Python 3.9+ and no extra packages:

    python tiktok_helper.py

Settings (all optional, by environment variable):

    TIKTOK_CLIENT_KEY        Your app's client key (public, safe to set here).
    TIKTOK_CLIENT_SECRET     Your app's client secret. If unset, the helper
                             tries Windows Credential Manager, then asks.
    TIKTOK_KEYRING_SERVICE   Credential Manager service name to read from
                             (default: timeless-travel-diaries).
    TIKTOK_REDIRECT_URI      Must match a redirect URI registered in the app
                             (default: https://timelesstraveldiaries.github.io/tiktok/callback/).
    TTD_HELPER_PORT          Port to listen on (default: 8765).
    TTD_ALLOWED_ORIGINS      Comma-separated page origins allowed to call the
                             helper (default: https://timelesstraveldiaries.github.io).
    TIKTOK_API_BASE          Only for testing against a mock server.
"""

from __future__ import annotations

import getpass
import json
import os
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

API_BASE = os.environ.get("TIKTOK_API_BASE", "https://open.tiktokapis.com").rstrip("/")
REDIRECT_URI = os.environ.get(
    "TIKTOK_REDIRECT_URI", "https://timelesstraveldiaries.github.io/tiktok/callback/"
)
PORT = int(os.environ.get("TTD_HELPER_PORT", "8765"))
ALLOWED_ORIGINS = {
    o.strip().rstrip("/")
    for o in os.environ.get(
        "TTD_ALLOWED_ORIGINS", "https://timelesstraveldiaries.github.io"
    ).split(",")
    if o.strip()
}
SCOPES = "user.info.basic,video.upload,video.publish"
KEYRING_SERVICE = os.environ.get("TIKTOK_KEYRING_SERVICE", "timeless-travel-diaries")

MB = 1000 * 1000               # decimal MB, the stricter reading of TikTok's limits
SINGLE_CHUNK_LIMIT = 64 * MB  # TikTok: a chunk may be at most 64 MB
MULTI_CHUNK_SIZE = 10 * MB    # used for videos over 64 MB (5-64 MB allowed)


def _from_keyring(name: str) -> str | None:
    try:
        import keyring  # optional; reads Windows Credential Manager on Windows
    except ImportError:
        return None
    try:
        return keyring.get_password(KEYRING_SERVICE, name)
    except Exception:  # keyring backends raise many kinds of errors
        return None


def load_credentials() -> tuple[str, str]:
    key = os.environ.get("TIKTOK_CLIENT_KEY") or _from_keyring("tiktok_client_key")
    if not key:
        key = input("TikTok client key: ").strip()
    secret = os.environ.get("TIKTOK_CLIENT_SECRET") or _from_keyring("tiktok_client_secret")
    if not secret:
        secret = getpass.getpass("TikTok client secret (hidden): ").strip()
    if not key or not secret:
        sys.exit("A client key and client secret are both needed.")
    return key, secret


CLIENT_KEY, CLIENT_SECRET = "", ""


class Session:
    """The connected TikTok account, kept in memory only."""

    lock = threading.Lock()
    access_token: str | None = None
    open_id: str | None = None
    scope: str | None = None
    uploads: dict[str, dict] = {}  # publish_id -> {"upload_url", "size", "chunk_size", "count"}


class TikTokError(Exception):
    def __init__(self, status: int, payload: dict):
        super().__init__(payload)
        self.status = status
        self.payload = payload


def tiktok_request(method: str, path_or_url: str, *, form=None, body=None, token=None,
                   headers=None) -> tuple[int, dict]:
    url = path_or_url if path_or_url.startswith("http") else API_BASE + path_or_url
    hdrs = dict(headers or {})
    data = None
    if form is not None:
        data = urllib.parse.urlencode(form).encode()
        hdrs["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json; charset=UTF-8"
    if token:
        hdrs["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            raw = resp.read()
            status = resp.status
    except urllib.error.HTTPError as err:
        raw = err.read()
        status = err.code
    except (urllib.error.URLError, OSError) as err:
        sys.stderr.write(f"[helper] network error talking to TikTok: {err}\n")
        return 502, {"error": {"code": "network_error",
                               "message": "Couldn't reach TikTok. Check the internet connection and try again."}}
    try:
        payload = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        payload = {"error": {"code": "non_json_response", "message": raw[:300].decode("utf-8", "replace")}}
    return status, payload


def api_ok(status: int, payload: dict) -> bool:
    err = payload.get("error")
    if isinstance(err, dict):
        return status < 400 and err.get("code") in (None, "", "ok")
    # The token endpoint reports errors as top-level "error" strings.
    return status < 400 and not err


def plan_chunks(size: int) -> tuple[int, int]:
    """Return (chunk_size, total_chunk_count) following TikTok's media transfer rules."""
    if size <= SINGLE_CHUNK_LIMIT:
        return size, 1  # one request; required for videos under 5 MB
    count = size // MULTI_CHUNK_SIZE  # last chunk absorbs the remainder (< 20 MB)
    return MULTI_CHUNK_SIZE, count


class Handler(BaseHTTPRequestHandler):
    server_version = "TTDTikTokHelper/1.0"

    # ---- plumbing -------------------------------------------------------
    def _origin_allowed(self) -> str | None:
        origin = (self.headers.get("Origin") or "").rstrip("/")
        return origin if origin in ALLOWED_ORIGINS else None

    def _cors(self):
        origin = self._origin_allowed()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            # Chrome's local/private network access checks for public -> localhost calls.
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")

    def _json(self, status: int, payload: dict):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length > 1 * MB:
            raise ValueError("Request too large")
        raw = self.rfile.read(length) if length else b"{}"
        return json.loads(raw or b"{}")

    def _host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").lower()
        return host in {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}

    def _guard(self) -> bool:
        """Only the allowed website, talking to this computer, may use the helper."""
        if not self._host_ok():
            self._json(403, {"error": "bad_host"})
            return False
        if not self._origin_allowed():
            self._json(403, {"error": "origin_not_allowed",
                             "message": "This page's address is not in TTD_ALLOWED_ORIGINS."})
            return False
        return True

    def log_request(self, code="-", size="-"):
        # Method, path without its query string, and status only. Tokens and sign-in codes
        # never travel in URLs here, and request bodies are never logged.
        path = urllib.parse.urlparse(self.path).path
        sys.stderr.write(f"[helper] {self.command} {path} {getattr(code, 'value', code)}\n")

    def log_message(self, fmt, *args):
        sys.stderr.write("[helper] " + (fmt % args) + "\n")

    def do_OPTIONS(self):
        self.send_response(204 if (self._origin_allowed() and self._host_ok()) else 403)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ---- routes ---------------------------------------------------------
    def do_GET(self):
        if not self._guard():
            return
        url = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(url.query)
        try:
            if url.path == "/health":
                return self._json(200, {"ok": True})
            if url.path == "/config":
                return self._json(200, {"client_key": CLIENT_KEY, "redirect_uri": REDIRECT_URI,
                                        "scope": SCOPES})
            if url.path == "/session":
                return self._json(200, self._session_info())
            if url.path == "/publish/status":
                return self._status(query.get("publish_id", [""])[0])
        except TikTokError as err:
            return self._json(err.status, err.payload)
        self._json(404, {"error": "not_found"})

    def do_POST(self):
        if not self._guard():
            return
        path = urllib.parse.urlparse(self.path).path
        try:
            if path == "/exchange":
                return self._exchange(self._read_json())
            if path == "/creator-info":
                return self._creator_info()
            if path == "/publish/init":
                return self._publish_init(self._read_json())
            if path == "/disconnect":
                return self._disconnect()
        except TikTokError as err:
            return self._json(err.status, err.payload)
        except (ValueError, json.JSONDecodeError) as err:
            return self._json(400, {"error": "bad_request", "message": str(err)})
        self._json(404, {"error": "not_found"})

    def do_PUT(self):
        if not self._guard():
            return
        url = urllib.parse.urlparse(self.path)
        if url.path != "/publish/upload":
            return self._json(404, {"error": "not_found"})
        publish_id = urllib.parse.parse_qs(url.query).get("publish_id", [""])[0]
        try:
            return self._upload(publish_id)
        except TikTokError as err:
            return self._json(err.status, err.payload)

    # ---- handlers -------------------------------------------------------
    def _token(self) -> str:
        if not Session.access_token:
            raise TikTokError(401, {"error": {"code": "not_connected",
                                              "message": "Connect a TikTok account first."}})
        return Session.access_token

    def _session_info(self) -> dict:
        return {"connected": bool(Session.access_token), "scope": Session.scope}

    def _exchange(self, body: dict):
        code = body.get("code") or ""
        if not code:
            raise ValueError("Missing code")
        status, payload = tiktok_request("POST", "/v2/oauth/token/", form={
            "client_key": CLIENT_KEY,
            "client_secret": CLIENT_SECRET,
            "code": code,
            "grant_type": "authorization_code",
            "redirect_uri": REDIRECT_URI,
        })
        if not api_ok(status, payload) or "access_token" not in payload:
            return self._json(400, {"error": payload.get("error") or "token_exchange_failed",
                                    "message": payload.get("error_description", "")})
        with Session.lock:
            Session.access_token = payload["access_token"]
            Session.open_id = payload.get("open_id")
            Session.scope = payload.get("scope")
            Session.uploads.clear()
        self._json(200, {"connected": True, "scope": Session.scope})

    def _creator_info(self):
        status, payload = tiktok_request("POST", "/v2/post/publish/creator_info/query/",
                                         body={}, token=self._token())
        self._json(200 if api_ok(status, payload) else status or 502, payload)

    def _publish_init(self, body: dict):
        size = int(body.get("video_size") or 0)
        if size <= 0:
            raise ValueError("video_size is required")
        chunk_size, count = plan_chunks(size)
        post_info = {
            "title": str(body.get("title") or "")[:2200],
            "privacy_level": body.get("privacy_level"),
            "disable_comment": bool(body.get("disable_comment")),
            "disable_duet": bool(body.get("disable_duet")),
            "disable_stitch": bool(body.get("disable_stitch")),
            "brand_content_toggle": bool(body.get("brand_content_toggle")),
            "brand_organic_toggle": bool(body.get("brand_organic_toggle")),
        }
        status, payload = tiktok_request("POST", "/v2/post/publish/video/init/", token=self._token(), body={
            "post_info": post_info,
            "source_info": {"source": "FILE_UPLOAD", "video_size": size,
                            "chunk_size": chunk_size, "total_chunk_count": count},
        })
        if not api_ok(status, payload):
            return self._json(status if status >= 400 else 502, payload)
        data = payload.get("data") or {}
        with Session.lock:
            Session.uploads[data["publish_id"]] = {"upload_url": data["upload_url"], "size": size,
                                                   "chunk_size": chunk_size, "count": count}
        self._json(200, {"publish_id": data["publish_id"], "chunks": count})

    def _upload(self, publish_id: str):
        job = Session.uploads.get(publish_id)
        if not job:
            return self._json(404, {"error": {"code": "unknown_publish_id"}})
        size = int(self.headers.get("Content-Length") or 0)
        if size != job["size"]:
            return self._json(400, {"error": {"code": "size_mismatch",
                                              "message": "The file size changed since init."}})
        mime = self.headers.get("Content-Type") or "video/mp4"
        sent = 0
        for index in range(job["count"]):
            last = index == job["count"] - 1
            length = size - sent if last else job["chunk_size"]
            chunk = self.rfile.read(length)
            if len(chunk) != length:
                return self._json(400, {"error": {"code": "short_body"}})
            req = urllib.request.Request(job["upload_url"], data=chunk, method="PUT", headers={
                "Content-Type": mime,
                "Content-Length": str(length),
                "Content-Range": f"bytes {sent}-{sent + length - 1}/{size}",
            })
            for attempt in range(3):
                try:
                    with urllib.request.urlopen(req, timeout=300) as resp:
                        code = resp.status
                    break
                except urllib.error.HTTPError as err:
                    code = err.code
                    if code < 500 or attempt == 2:
                        return self._json(502, {"error": {"code": f"upload_http_{code}",
                                                          "message": err.read()[:300].decode("utf-8", "replace")}})
                except (urllib.error.URLError, OSError) as err:
                    if attempt == 2:
                        sys.stderr.write(f"[helper] network error uploading to TikTok: {err}\n")
                        return self._json(502, {"error": {"code": "network_error",
                                                          "message": "Couldn't reach TikTok. Check the internet connection and try again."}})
            sent += length
            if code not in (200, 201, 206):
                return self._json(502, {"error": {"code": f"upload_http_{code}"}})
        with Session.lock:
            Session.uploads.pop(publish_id, None)
        self._json(200, {"uploaded_bytes": sent})

    def _status(self, publish_id: str):
        if not publish_id:
            return self._json(400, {"error": {"code": "missing_publish_id"}})
        status, payload = tiktok_request("POST", "/v2/post/publish/status/fetch/",
                                         body={"publish_id": publish_id}, token=self._token())
        self._json(200 if api_ok(status, payload) else status or 502, payload)

    def _disconnect(self):
        token = Session.access_token
        if token:
            tiktok_request("POST", "/v2/oauth/revoke/", form={
                "client_key": CLIENT_KEY, "client_secret": CLIENT_SECRET, "token": token})
        with Session.lock:
            Session.access_token = Session.open_id = Session.scope = None
            Session.uploads.clear()
        self._json(200, {"connected": False})


def main():
    global CLIENT_KEY, CLIENT_SECRET
    CLIENT_KEY, CLIENT_SECRET = load_credentials()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"TikTok helper ready on http://127.0.0.1:{PORT}")
    print(f"Allowed page origins: {', '.join(sorted(ALLOWED_ORIGINS))}")
    print(f"Redirect URI: {REDIRECT_URI}")
    print("Leave this window open while you use the Post to TikTok page. Ctrl+C stops it.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped. The TikTok session was kept in memory only and is now gone.")


if __name__ == "__main__":
    main()
