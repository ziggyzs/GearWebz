"""Local desktop URL checker backend."""
from __future__ import annotations

import csv
import ctypes
import io
import json
import os
import re
import sys
import threading
import time
import uuid
import webbrowser
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, ProxyHandler, build_opener

import webview

APP_NAME = "GearWebz"
BASE = Path(getattr(sys, "_MEIPASS", Path(__file__).parent))
UI = BASE / "ui"
MAX_HISTORY = 100
URL_RE = re.compile(r"https?://[^\s\"'<>]+|www\.[^\s\"'<>]+", re.I)
DATA_DIR = Path(os.environ.get("APPDATA") or Path.home()) / "SynaptixLinkChecker"
DATA_DIR.mkdir(parents=True, exist_ok=True)
DIRECT_OPENER = build_opener(ProxyHandler({}))
HISTORY_PATH = DATA_DIR / "scan_history.json"
SETTINGS_PATH = DATA_DIR / "settings.json"
LOCK = threading.RLock()
STATE = {"rows": [], "running": False, "stopping": False, "started": 0.0, "elapsed": 0.0, "settings": {"threads": 8, "timeout": 12, "blacklist": []}}
HISTORY = []
WINDOW = None
SERVER = None


def read_json(path, fallback):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return fallback


def write_json(path, value):
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(path)


HISTORY = read_json(HISTORY_PATH, [])
if not isinstance(HISTORY, list):
    HISTORY = []
SETTINGS = read_json(SETTINGS_PATH, STATE["settings"])
if isinstance(SETTINGS, dict):
    STATE["settings"].update(SETTINGS)


def persist_history():
    write_json(HISTORY_PATH, HISTORY[:MAX_HISTORY])


def normalize_blacklist(values):
    if isinstance(values, str):
        values = values.splitlines()
    return [str(x).strip() for x in (values or []) if str(x).strip()]


def is_blacklisted(url, rules):
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().removeprefix("www.")
    for raw in rules:
        rule = raw.strip().lower()
        wildcard = rule.startswith("*.")
        if wildcard:
            rule = rule[2:]
        if rule.startswith("http://") or rule.startswith("https://"):
            if url.lower().startswith(rule.rstrip("/")):
                return True
            continue
        rule_host, _, path = rule.partition("/")
        rule_host = rule_host.removeprefix("www.")
        matches = host.endswith("." + rule_host) if wildcard else (host == rule_host or host.endswith("." + rule_host))
        if matches and (not path or parsed.path.lower().startswith("/" + path.rstrip("/"))):
            return True
    return False


def extract_urls(text):
    try:
        obj = json.loads(text)
        values = []
        def visit(value):
            if isinstance(value, str):
                values.append(value)
            elif isinstance(value, list):
                for item in value: visit(item)
            elif isinstance(value, dict):
                for item in value.values(): visit(item)
        visit(obj)
        text = "\n".join(values) + "\n" + text
    except (ValueError, TypeError):
        pass
    found = []
    seen = set()
    rules = STATE["settings"].get("blacklist", [])
    for raw in URL_RE.findall(text.replace("&amp;", "&")):
        url = raw.rstrip(".,;:)]}!\'\"}")
        if url.lower().startswith("www."):
            url = "https://" + url
        try:
            parsed = urlparse(url)
            if parsed.scheme not in ("http", "https") or not parsed.hostname:
                continue
        except ValueError:
            continue
        if re.search(r"\.(ico|png|jpe?g|gif|webp|avif|svg|bmp|tiff?)$", parsed.path, re.I):
            continue
        key = url.rstrip("/")
        if key in seen or is_blacklisted(url, rules):
            continue
        seen.add(key)
        found.append(url)
    return found


def check_url(url, timeout):
    start = time.perf_counter()
    headers = {"User-Agent": "Mozilla/5.0 (compatible; GearWebz/1.0)", "Accept": "*/*"}
    try:
        try:
            with DIRECT_OPENER.open(Request(url, headers=headers, method="HEAD"), timeout=timeout) as response:
                status, final = response.status, response.geturl()
        except HTTPError as error:
            if error.code in (405, 501):
                with DIRECT_OPENER.open(Request(url, headers=headers, method="GET"), timeout=timeout) as response:
                    status, final = response.status, response.geturl()
            else:
                status, final = error.code, error.geturl() or url
        elapsed = round(time.perf_counter() - start, 3)
        if status < 400:
            cat, label, error = "good", f"HTTP {status}", ""
        elif status in (401, 403, 408, 425, 429):
            cat, label, error = "thin", f"HTTP {status}", "The site may be restricting automated checks."
        else:
            cat, label, error = "broken", f"HTTP {status}", f"HTTP {status}"
        return {"url": url, "cat": cat, "label": label, "status": status, "time": elapsed, "final": final, "error": error}
    except Exception as exc:
        elapsed = round(time.perf_counter() - start, 3)
        timed_out = isinstance(exc, TimeoutError) or "timed out" in str(exc).lower()
        return {"url": url, "cat": "thin" if timed_out else "broken", "label": "Timed out" if timed_out else "Request failed", "status": None, "time": elapsed, "final": url, "error": "Request exceeded its time limit" if timed_out else str(exc)[:240]}


def snapshot():
    with LOCK:
        rows = [dict(row) for row in STATE["rows"]]
        done = sum(row["cat"] != "pending" for row in rows)
        good = sum(row["cat"] == "good" for row in rows)
        thin = sum(row["cat"] == "thin" for row in rows)
        broken = sum(row["cat"] == "broken" for row in rows)
        elapsed = max(0.0, time.perf_counter() - STATE["started"]) if STATE["running"] and STATE["started"] else max(0.0, STATE["elapsed"])
        return {"rows": rows, "running": STATE["running"], "stopping": STATE["stopping"], "done": done, "total": len(rows), "good": good, "thin": thin, "broken": broken, "elapsed": elapsed, "progress": done / len(rows) if rows else 0, "settings": dict(STATE["settings"])}


def save_completed_scan():
    current = snapshot()
    if not current["rows"]:
        return
    entry = {"id": uuid.uuid4().hex, "date": datetime.now().astimezone().strftime("%b %d, %Y · %I:%M %p"), "total": current["total"], "checked": current["done"], "good": current["good"], "thin": current["thin"], "broken": current["broken"], "elapsed": current["elapsed"], "rows": current["rows"]}
    with LOCK:
        HISTORY.insert(0, entry)
        del HISTORY[MAX_HISTORY:]
        persist_history()


def run_scan(urls):
    with LOCK:
        timeout = int(STATE["settings"].get("timeout", 12))
        threads = int(STATE["settings"].get("threads", 8))
        STATE["rows"] = [{"url": url, "cat": "pending", "label": "Queued", "status": None, "time": None, "final": url, "error": ""} for url in urls]
        STATE["running"], STATE["stopping"], STATE["started"], STATE["elapsed"] = True, False, time.perf_counter(), 0.0
    try:
        with ThreadPoolExecutor(max_workers=threads) as pool:
            futures = {pool.submit(check_url, url, timeout): index for index, url in enumerate(urls)}
            for future in as_completed(futures):
                if STATE["stopping"]:
                    for item in futures: item.cancel()
                    break
                row = future.result()
                with LOCK:
                    STATE["rows"][futures[future]] = row
    finally:
        with LOCK:
            STATE["elapsed"] = max(0.0, time.perf_counter() - STATE["started"])
            STATE["running"] = False
        save_completed_scan()


class WindowAPI:
    def minimize(self):
        if WINDOW: WINDOW.minimize()
    def maximize(self):
        if WINDOW:
            try: WINDOW.toggle_fullscreen()
            except Exception: pass
    def close(self):
        if WINDOW: WINDOW.destroy()
    def begin_drag(self):
        if not WINDOW:
            return False
        try:
            handle = WINDOW.native.Handle
            hwnd = int(handle.ToInt64()) if hasattr(handle, "ToInt64") else int(handle)
            user32 = ctypes.windll.user32
            user32.ReleaseCapture()
            user32.SendMessageW.argtypes = (ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t)
            user32.SendMessageW.restype = ctypes.c_ssize_t
            user32.SendMessageW(ctypes.c_void_p(hwnd), 0x00A1, 2, 0)  # WM_NCLBUTTONDOWN / HTCAPTION
            return True
        except Exception:
            return False
    def open_url(self, url):
        parsed = urlparse(str(url))
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return False
        return bool(webbrowser.open(parsed.geturl(), new=2, autoraise=True))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass
    def send_bytes(self, body, content_type="application/json; charset=utf-8", status=200):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def send_json(self, value, status=200):
        self.send_bytes(json.dumps(value, ensure_ascii=False).encode("utf-8"), status=status)
    def read_json(self):
        length = min(int(self.headers.get("Content-Length", "0")), 5_000_000)
        return json.loads(self.rfile.read(length) or b"{}")
    def local_origin_allowed(self):
        port = SERVER.server_address[1]
        expected = f"http://127.0.0.1:{port}"
        allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}
        if self.headers.get("Host", "").lower() not in allowed_hosts:
            return False
        origin = self.headers.get("Origin")
        if origin and origin.rstrip("/") != expected:
            return False
        referer = self.headers.get("Referer")
        if referer and not referer.startswith(expected + "/"):
            return False
        return True
    def do_GET(self):
        if not self.local_origin_allowed(): return self.send_json({"error": "Local app requests only."}, 403)
        path = self.path.split("?", 1)[0]
        if path == "/api/state": return self.send_json(snapshot())
        if path == "/api/history":
            with LOCK: return self.send_json([{k: v for k, v in item.items() if k != "rows"} for item in HISTORY])
        if path == "/api/health": return self.send_json({"ok": True})
        if path == "/api/export.csv":
            stream = io.StringIO()
            writer = csv.DictWriter(stream, fieldnames=["url", "cat", "label", "status", "time", "final", "error"])
            writer.writeheader()
            writer.writerows(snapshot()["rows"])
            return self.send_bytes(stream.getvalue().encode("utf-8-sig"), "text/csv; charset=utf-8")
        allowed = {"/": "index.html", "/index.html": "index.html", "/styles.css": "styles.css", "/app.js": "app.js", "/GearWebz.ico": "GearWebz.ico", "/GearWebz.svg": "GearWebz.svg"}
        name = allowed.get(path)
        if name:
            types = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".ico": "image/x-icon", ".svg": "image/svg+xml"}
            try: return self.send_bytes((UI / name).read_bytes(), types[Path(name).suffix])
            except OSError: return self.send_json({"error": "UI resource unavailable"}, 404)
        self.send_json({"error": "Not found"}, 404)
    def do_POST(self):
        global HISTORY
        if not self.local_origin_allowed(): return self.send_json({"error": "Local app requests only."}, 403)
        try: data = self.read_json()
        except Exception: return self.send_json({"error": "Invalid request"}, 400)
        path = self.path.split("?", 1)[0]
        if path == "/api/scan":
            if STATE["running"]: return self.send_json({"error": "A scan is already running."}, 409)
            urls = extract_urls(str(data.get("text", "")))
            if not urls: return self.send_json({"error": "No supported links were found."}, 400)
            threading.Thread(target=run_scan, args=(urls,), daemon=True).start()
            return self.send_json({"count": len(urls)})
        if path == "/api/retry":
            if STATE["running"]: return self.send_json({"error": "A scan is already running."}, 409)
            urls = [row["url"] for row in STATE["rows"] if row["cat"] == "broken"]
            if not urls: return self.send_json({"error": "There are no broken links to retry."}, 400)
            threading.Thread(target=run_scan, args=(urls,), daemon=True).start()
            return self.send_json({"message": f"Retrying {len(urls)} broken links."})
        if path == "/api/stop":
            with LOCK: STATE["stopping"] = True
            return self.send_json({"message": "The scan will stop after active requests finish."})
        if path == "/api/reset":
            with LOCK:
                if STATE["running"]:
                    return self.send_json({"error": "Stop the current scan before starting a new one."}, 409)
                STATE.update({"rows": [], "running": False, "stopping": False, "started": 0.0, "elapsed": 0.0})
            return self.send_json({"state": snapshot()})
        if path == "/api/settings":
            settings = {"threads": max(1, min(64, int(data.get("threads", 8)))), "timeout": max(1, min(60, int(data.get("timeout", 12)))), "blacklist": normalize_blacklist(data.get("blacklist", []))}
            with LOCK:
                STATE["settings"] = settings
                write_json(SETTINGS_PATH, settings)
            return self.send_json({"settings": settings})
        if path == "/api/history/load":
            entry = next((x for x in HISTORY if x.get("id") == data.get("id")), None)
            if not entry: return self.send_json({"error": "That saved scan no longer exists."}, 404)
            with LOCK:
                STATE.update({"rows": entry.get("rows", []), "running": False, "stopping": False, "started": 0.0, "elapsed": float(entry.get("elapsed", 0.0) or 0.0)})
            return self.send_json({"state": snapshot()})
        if path == "/api/history/delete":
            scan_id = str(data.get("id", ""))
            with LOCK:
                before = len(HISTORY)
                HISTORY = [item for item in HISTORY if item.get("id") != scan_id]
                if len(HISTORY) == before: return self.send_json({"error": "That saved scan no longer exists."}, 404)
                persist_history()
            return self.send_json({"deleted": True})
        if path == "/api/history/delete-all":
            with LOCK:
                HISTORY = []
                persist_history()
            return self.send_json({"deleted": True})
        self.send_json({"error": "Not found"}, 404)


def main():
    global WINDOW, SERVER
    SERVER = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=SERVER.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{SERVER.server_address[1]}/"
    WINDOW = webview.create_window(APP_NAME, url, width=1240, height=820, min_size=(760, 560), frameless=True, easy_drag=False, js_api=WindowAPI(), background_color="#10091a")
    webview.start(debug=False)
    SERVER.shutdown()


if __name__ == "__main__":
    main()
