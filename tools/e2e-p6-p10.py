#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Opaque-Box 4-Tier Playwright E2E Test Suite for 物映平台 (P6 草图补齐 + P10 云端照片级交付图).

Requirements covered:
  - R1: 一键转线稿保留原草图并自动降低不透明度
  - R2: 草图阶段一键 4 视图参考入口 (正视/侧视/俯视/前右 45°, referenceOnly)
  - R3: 新建画布比例选择 (4:3 默认, 1:1, 16:9, 3:4, 9:16, 自定义尺寸) + 全链路尺寸透传
  - R4: P10 云端照片级交付图 + 本机 Qwen 自动回落 + 8882 尺寸透传与 /api/usage 记账

Runtime note:
  Must be executed via:
    "d:\\Python 数据\\python.exe" -u d:\\毕设\\物映平台\\tools\\e2e-p6-p10.py [OPTIONS]
  In sandboxed agent environments, run with BypassSandbox=true so Playwright Chromium launches cleanly.
"""

from __future__ import annotations

import argparse
import base64
import copy
import fnmatch
import glob
import http.server
import json
import os
import re
import socketserver
import struct
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

# ---------------------------------------------------------------------------
# Constants & Configuration
# ---------------------------------------------------------------------------

RUN_PREFIX = "[E2E-P6P10]"
DEFAULT_BASE_URL = "http://127.0.0.1:8881"
DEFAULT_IMAGE_API_URL = "http://127.0.0.1:8882"
DEFAULT_COMFY_URL = "http://127.0.0.1:8188"

RATIO_PRESETS: dict[str, tuple[int, int]] = {
    "4:3": (1024, 768),
    "1:1": (1024, 1024),
    "16:9": (1024, 576),
    "3:4": (768, 1024),
    "9:16": (576, 1024),
}

MULTIVIEW_LABELS = ("正视", "侧视", "俯视", "前右 45°")
MULTIVIEW_IDS = ["front", "left", "top", "front-right"]
QWEN_MODEL_RE = re.compile(r"qwen[_ ]?image[_ ]?2\.?1", re.IGNORECASE)
SIZE_RE = re.compile(r"^\d{2,5}x\d{2,5}$")
SENTINEL_SECRET = "e2e-sentinel-sk-secret-999"


# ---------------------------------------------------------------------------
# Pure Stdlib Synthetic PNG & Local Mock Upstream Helpers
# ---------------------------------------------------------------------------

def make_png_bytes(width: int = 128, height: int = 128, rgb: tuple[int, int, int] = (72, 132, 196)) -> bytes:
    """Create a valid RGB PNG image using Python stdlib only."""
    r, g, b = rgb
    row = b"\x00" + bytes([r, g, b]) * width
    raw = row * height
    compressed = zlib.compress(raw, level=6)

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", compressed) + chunk(b"IEND", b"")


def make_png_data_url(width: int = 128, height: int = 128, rgb: tuple[int, int, int] = (72, 132, 196)) -> str:
    b64 = base64.b64encode(make_png_bytes(width, height, rgb)).decode("ascii")
    return f"data:image/png;base64,{b64}"


class EphemeralOpenAIMockServer:
    """In-process stdlib HTTP server emulating an OpenAI-compatible /v1/images/* endpoint."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self._server: Optional[socketserver.TCPServer] = None
        self._thread: Optional[threading.Thread] = None
        self.port: int = 0

    def __enter__(self) -> "EphemeralOpenAIMockServer":
        parent = self
        png_b64 = base64.b64encode(make_png_bytes(256, 144, (64, 140, 210))).decode("ascii")

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"data": [{"id": "e2e-mock-model"}]}).encode("utf-8"))

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0") or "0")
                raw = self.rfile.read(length) if length > 0 else b""
                text = raw.decode("utf-8", errors="replace")
                parsed: Any = None
                try:
                    parsed = json.loads(text)
                except Exception:
                    parsed = {"raw_snippet": text[:1500]}
                parent.requests.append({
                    "path": self.path,
                    "content_type": self.headers.get("Content-Type", ""),
                    "body": parsed,
                    "raw_text": text[:2000],
                })
                payload = json.dumps({
                    "created": int(time.time()),
                    "data": [{"b64_json": png_b64}],
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        class ReusableTCP(socketserver.TCPServer):
            allow_reuse_address = True

        self._server = ReusableTCP(("127.0.0.1", 0), Handler)
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()


# ---------------------------------------------------------------------------
# HTTP / Pre-flight Helpers
# ---------------------------------------------------------------------------

def http_request(
    url: str,
    method: str = "GET",
    json_body: Any = None,
    timeout: float = 5.0,
) -> tuple[int, dict[str, str], bytes]:
    headers: dict[str, str] = {}
    data: Optional[bytes] = None
    if json_body is not None:
        data = json.dumps(json_body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        body = err.read() if hasattr(err, "read") else b""
        return err.code, dict(err.headers or {}), body


def http_json(url: str, method: str = "GET", json_body: Any = None, timeout: float = 5.0) -> tuple[int, Any]:
    status, _headers, body = http_request(url, method=method, json_body=json_body, timeout=timeout)
    text = body.decode("utf-8", errors="replace")
    try:
        return status, json.loads(text)
    except Exception:
        return status, text


def extract_usage_entries(payload: Any) -> list[dict[str, Any]]:
    """Resiliently extract usage entries from GET /api/usage regardless of envelope key."""
    if isinstance(payload, list):
        return [x for x in payload if isinstance(x, dict)]
    if isinstance(payload, dict):
        for key in ("entries", "items", "records", "logs", "usage", "data"):
            val = payload.get(key)
            if isinstance(val, list):
                return [x for x in val if isinstance(x, dict)]
        # Fallback: first list of dicts found
        for val in payload.values():
            if isinstance(val, list) and all(isinstance(x, dict) for x in val):
                return val
    return []


@dataclass
class PreflightResult:
    ok: bool
    checks: dict[str, dict[str, Any]] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)


def run_preflight(
    base_url: str,
    image_api_url: str,
    comfy_url: str,
    needed_services: set[str],
) -> PreflightResult:
    res = PreflightResult(ok=True)
    b_url = base_url.rstrip("/")
    i_url = image_api_url.rstrip("/")
    c_url = comfy_url.rstrip("/")

    if "8881" in needed_services:
        try:
            st, _h, _b = http_request(f"{b_url}/files.html", timeout=4.0)
            ok = st == 200
            res.checks["8881"] = {"ok": ok, "status": st, "url": f"{b_url}/files.html"}
            if not ok:
                res.ok = False
                res.errors.append(f"Workspace server 8881 returned HTTP {st} at {b_url}/files.html")
        except Exception as exc:
            res.ok = False
            res.checks["8881"] = {"ok": False, "error": str(exc), "url": f"{b_url}/files.html"}
            res.errors.append(f"Workspace server 8881 unreachable at {b_url}/files.html: {exc}")

    if "8882" in needed_services:
        probe_ok = False
        probe_detail: dict[str, Any] = {}
        for path in ("/health", "/api/usage"):
            try:
                st, _h, _b = http_request(f"{i_url}{path}", timeout=4.0)
                probe_detail = {"ok": st == 200, "status": st, "url": f"{i_url}{path}"}
                if st == 200:
                    probe_ok = True
                    break
            except Exception as exc:
                probe_detail = {"ok": False, "error": str(exc), "url": f"{i_url}{path}"}
        res.checks["8882"] = probe_detail
        if not probe_ok:
            res.ok = False
            res.errors.append(f"Image/Cloud proxy 8882 unreachable or unhealthy at {i_url}: {probe_detail}")

    if "8188" in needed_services or "qwen" in needed_services:
        try:
            st, payload = http_json(f"{c_url}/system_stats", timeout=4.0)
            ok = st == 200
            res.checks["8188"] = {"ok": ok, "status": st, "url": f"{c_url}/system_stats"}
            if not ok:
                res.ok = False
                res.errors.append(f"ComfyUI 8188 returned HTTP {st} at {c_url}/system_stats")
        except Exception as exc:
            res.ok = False
            res.checks["8188"] = {"ok": False, "error": str(exc), "url": f"{c_url}/system_stats"}
            res.errors.append(f"ComfyUI 8188 unreachable at {c_url}/system_stats: {exc}")

    if "qwen" in needed_services and res.checks.get("8188", {}).get("ok"):
        found_qwen: list[str] = []
        for ep in ("/models/diffusion_models", "/models/checkpoints", "/object_info/UNETLoader"):
            try:
                st, data = http_json(f"{c_url}{ep}", timeout=4.0)
                if st == 200:
                    text = json.dumps(data, ensure_ascii=False)
                    found_qwen.extend(QWEN_MODEL_RE.findall(text))
            except Exception:
                pass
        qwen_ok = len(found_qwen) > 0
        res.checks["qwen"] = {"ok": qwen_ok, "matches": sorted(set(found_qwen))}
        if not qwen_ok:
            res.ok = False
            res.errors.append(
                f"ComfyUI at {c_url} has no qwen_image_2.1* model installed in diffusion_models/checkpoints (required for R4 fallback)."
            )

    return res


# ---------------------------------------------------------------------------
# Opaque-Box Network Observer & Cloud Mock Router
# ---------------------------------------------------------------------------

def _safe_json_loads(raw: Any) -> Any:
    if raw is None:
        return None
    if isinstance(raw, (dict, list)):
        return raw
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    if isinstance(raw, str):
        s = raw.strip()
        if not s or s[0] not in "{[":
            return None
        try:
            return json.loads(s)
        except Exception:
            return None
    return None


def recursive_find_assets(obj: Any, results: Optional[list[dict[str, Any]]] = None) -> list[dict[str, Any]]:
    if results is None:
        results = []
    if isinstance(obj, dict):
        if isinstance(obj.get("assets"), dict):
            for k, v in obj["assets"].items():
                if isinstance(v, dict):
                    item = dict(v)
                    item.setdefault("id", k)
                    results.append(item)
        elif isinstance(obj.get("assets"), list):
            for v in obj["assets"]:
                if isinstance(v, dict):
                    results.append(v)
        elif ("layers" in obj and isinstance(obj["layers"], list)) or (
            "width" in obj and "height" in obj and ("kind" in obj or "name" in obj)
        ):
            results.append(obj)
        for k, v in obj.items():
            if k != "assets" and isinstance(v, (dict, list)):
                recursive_find_assets(v, results)
    elif isinstance(obj, list):
        for item in obj:
            recursive_find_assets(item, results)
    return results


def recursive_find_jobs(obj: Any, results: Optional[list[dict[str, Any]]] = None) -> list[dict[str, Any]]:
    if results is None:
        results = []
    if isinstance(obj, dict):
        if isinstance(obj.get("jobs"), dict):
            for k, v in obj["jobs"].items():
                if isinstance(v, dict):
                    item = dict(v)
                    item.setdefault("id", k)
                    results.append(item)
        elif isinstance(obj.get("jobs"), list):
            for v in obj["jobs"]:
                if isinstance(v, dict):
                    results.append(v)
        elif "kind" in obj and (
            "views" in obj or "referenceOnly" in obj or "outputs" in obj or "settings" in obj or "status" in obj
        ):
            results.append(obj)
        for k, v in obj.items():
            if k != "jobs" and isinstance(v, (dict, list)):
                recursive_find_jobs(v, results)
    elif isinstance(obj, list):
        for item in obj:
            recursive_find_jobs(item, results)
    return results


class NetworkObserver:
    """Passively observes 8881/8882/8188 traffic on Playwright pages without touching internal JS."""

    def __init__(self, base_url: str, image_api_url: str, comfy_url: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.image_api_url = image_api_url.rstrip("/")
        self.comfy_url = comfy_url.rstrip("/")
        self._seq = 0
        self.events: list[dict[str, Any]] = []
        self.workspace_snapshots: list[dict[str, Any]] = []
        self.comfy_prompts: list[dict[str, Any]] = []
        self.cloud_requests: list[dict[str, Any]] = []
        self.page_errors: list[str] = []
        self.console_errors: list[str] = []
        self._attached_pages: set[int] = set()

    def attach(self, page: Any) -> None:
        pid = id(page)
        if pid in self._attached_pages:
            return
        self._attached_pages.add(pid)

        def on_pageerror(err: Any) -> None:
            self.page_errors.append(str(err))

        def on_console(msg: Any) -> None:
            if msg.type == "error":
                txt = msg.text
                # Ignore intentional simulated network/HTTP errors during fault-injection tests
                self.console_errors.append(txt)

        def on_request(req: Any) -> None:
            url = req.url
            self._seq += 1
            seq = self._seq
            body_json = None
            try:
                post_data = req.post_data
                body_json = _safe_json_loads(post_data)
            except Exception:
                body_json = None

            if url.startswith(self.base_url):
                if body_json is not None and req.method in ("POST", "PUT", "PATCH"):
                    self.workspace_snapshots.append({
                        "seq": seq,
                        "direction": "request",
                        "method": req.method,
                        "url": url,
                        "data": copy.deepcopy(body_json),
                    })
                self.events.append({"seq": seq, "service": "8881", "phase": "req", "method": req.method, "url": url})
            elif url.startswith(self.comfy_url):
                if "/prompt" in url and body_json is not None:
                    self.comfy_prompts.append({
                        "seq": seq,
                        "url": url,
                        "body": copy.deepcopy(body_json),
                    })
                self.events.append({"seq": seq, "service": "8188", "phase": "req", "method": req.method, "url": url})
            elif url.startswith(self.image_api_url):
                if "/render" in url:
                    self.cloud_requests.append({
                        "seq": seq,
                        "url": url,
                        "method": req.method,
                        "body": copy.deepcopy(body_json) if body_json is not None else None,
                    })
                self.events.append({"seq": seq, "service": "8882", "phase": "req", "method": req.method, "url": url})

        def on_response(resp: Any) -> None:
            url = resp.url
            if url.startswith(self.base_url):
                ct = (resp.headers.get("content-type") or "").lower()
                if "json" in ct or "/api/" in url:
                    try:
                        data = _safe_json_loads(resp.body())
                        if data is not None:
                            self._seq += 1
                            self.workspace_snapshots.append({
                                "seq": self._seq,
                                "direction": "response",
                                "method": resp.request.method,
                                "status": resp.status,
                                "url": url,
                                "data": copy.deepcopy(data),
                            })
                    except Exception:
                        pass
            elif url.startswith(self.image_api_url):
                self._seq += 1
                self.events.append({
                    "seq": self._seq,
                    "service": "8882",
                    "phase": "resp",
                    "status": resp.status,
                    "url": url,
                })
            elif url.startswith(self.comfy_url) and "/prompt" in url:
                self._seq += 1
                self.events.append({
                    "seq": self._seq,
                    "service": "8188",
                    "phase": "resp",
                    "status": resp.status,
                    "url": url,
                })

        page.on("pageerror", on_pageerror)
        page.on("console", on_console)
        page.on("request", on_request)
        page.on("response", on_response)

    def clear_markers(self) -> tuple[int, int, int, int]:
        return (
            len(self.events),
            len(self.workspace_snapshots),
            len(self.comfy_prompts),
            len(self.cloud_requests),
        )

    def latest_asset(self, asset_id: Optional[str] = None) -> Optional[dict[str, Any]]:
        for snap in reversed(self.workspace_snapshots):
            assets = recursive_find_assets(snap["data"])
            if asset_id:
                for a in assets:
                    if a.get("id") == asset_id:
                        return a
            elif assets:
                # Prefer asset with layers or explicit dimensions
                for a in assets:
                    if isinstance(a.get("layers"), list):
                        return a
                return assets[-1]
        return None

    def all_jobs(self) -> list[dict[str, Any]]:
        by_id: dict[str, dict[str, Any]] = {}
        anon: list[dict[str, Any]] = []
        for snap in self.workspace_snapshots:
            for job in recursive_find_jobs(snap["data"]):
                jid = job.get("id")
                if jid:
                    by_id[str(jid)] = job
                else:
                    anon.append(job)
        return list(by_id.values()) + anon

    def comfy_prompts_since(self, prompt_idx: int) -> list[dict[str, Any]]:
        return self.comfy_prompts[prompt_idx:]

    def qwen_prompts_since(self, prompt_idx: int) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for p in self.comfy_prompts[prompt_idx:]:
            txt = json.dumps(p["body"], ensure_ascii=False)
            if QWEN_MODEL_RE.search(txt):
                out.append(p)
        return out


class CloudMockRouter:
    """Playwright route controller for 8882 cloud render endpoints."""

    def __init__(self, context: Any) -> None:
        self.context = context
        self.mode: str = "passthrough"  # success_png | http_error | timeout | delayed_error | passthrough
        self.status_code: int = 500
        self.delay_sec: float = 0.0
        self.intercepted: list[dict[str, Any]] = []
        self._installed = False

    def install(self) -> None:
        if self._installed:
            return
        self._installed = True

        def handle(route: Any) -> None:
            req = route.request
            if self.mode == "passthrough":
                route.continue_()
                return

            body_parsed: Any = None
            raw_post = None
            try:
                raw_post = req.post_data
                body_parsed = _safe_json_loads(raw_post)
            except Exception:
                body_parsed = None

            self.intercepted.append({
                "seq": len(self.intercepted) + 1,
                "ts": time.time(),
                "url": req.url,
                "method": req.method,
                "body": body_parsed,
                "raw_post": raw_post[:2000] if isinstance(raw_post, str) else None,
            })

            if self.delay_sec > 0:
                time.sleep(self.delay_sec)

            if self.mode == "timeout":
                route.abort("timedout")
                return

            if self.mode == "http_error":
                route.fulfill(
                    status=self.status_code,
                    content_type="application/json",
                    body=json.dumps({"error": f"E2E simulated cloud HTTP {self.status_code}"}),
                )
                return

            if self.mode == "success_png":
                png_bytes = make_png_bytes(256, 144, (58, 128, 200))
                b64 = base64.b64encode(png_bytes).decode("ascii")
                data_url = f"data:image/png;base64,{b64}"
                payload = {
                    "ok": True,
                    "channel": "imageapi",
                    "image": data_url,
                    "dataUrl": data_url,
                    "url": data_url,
                    "b64_json": b64,
                    "images": [data_url],
                    "outputs": [data_url],
                    "data": [{"b64_json": b64, "url": data_url}],
                }
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps(payload),
                )
                return

            route.continue_()

        self.context.route("**/api/image-profiles/render*", handle)
        self.context.route("**/api/runninghub/render*", handle)

    def set_mode(self, mode: str, status_code: int = 500, delay_sec: float = 0.0) -> None:
        self.install()
        self.mode = mode
        self.status_code = status_code
        self.delay_sec = delay_sec


# ---------------------------------------------------------------------------
# Workspace Isolation & UI Interaction Helpers
# ---------------------------------------------------------------------------

class E2EContext:
    """Per-test isolated browser context, tracking created projects/profiles for deterministic cleanup."""

    def __init__(
        self,
        browser: Any,
        base_url: str,
        image_api_url: str,
        comfy_url: str,
        run_id: str,
        timeout_gen: int,
        keep_artifacts: bool,
    ) -> None:
        self.browser = browser
        self.base_url = base_url.rstrip("/")
        self.image_api_url = image_api_url.rstrip("/")
        self.comfy_url = comfy_url.rstrip("/")
        self.run_id = run_id
        self.timeout_gen = timeout_gen
        self.keep_artifacts = keep_artifacts
        self.prefix = f"{RUN_PREFIX}-{run_id}"
        self.context = browser.new_context(viewport={"width": 1440, "height": 900})
        self.observer = NetworkObserver(self.base_url, self.image_api_url, self.comfy_url)
        self.cloud_mock = CloudMockRouter(self.context)
        self.created_projects: list[str] = []
        self.created_api_profiles: list[str] = []
        self.original_provider_text: Optional[str] = None
        self.provider_modified = False
        self.ignore_console_errors = False

    def new_page(self) -> Any:
        page = self.context.new_page()
        page.set_default_timeout(20000)
        self.observer.attach(page)
        return page

    def unique_name(self, label: str) -> str:
        name = f"{self.prefix}-{label}"
        return name[:78]

    def cleanup(self) -> None:
        if self.keep_artifacts:
            try:
                self.context.close()
            except Exception:
                pass
            return

        cleanup_page = None
        try:
            cleanup_page = self.context.new_page()
            cleanup_page.set_default_timeout(12000)

            # 1. Restore provider and remove temporary [E2E-P6P10]-<run_id> API profiles on admin.html
            if self.provider_modified or self.created_api_profiles:
                try:
                    cleanup_page.goto(f"{self.base_url}/admin.html", wait_until="domcontentloaded")
                    cleanup_page.wait_for_selector("#currentProvider", timeout=8000)
                    if self.provider_modified and self.original_provider_text:
                        orig = self.original_provider_text
                        if "Comfy" in orig or "本机" in orig:
                            cleanup_page.click('button[data-panel="comfy"]')
                            if cleanup_page.locator("#readComfy").is_visible():
                                try:
                                    cleanup_page.click("#readComfy", timeout=3000)
                                    cleanup_page.wait_for_timeout(500)
                                except Exception:
                                    pass
                            if cleanup_page.locator("#useComfy").is_enabled():
                                cleanup_page.click("#useComfy")
                        elif "RunningHub" in orig:
                            cleanup_page.click('button[data-panel="hub"]')
                            if cleanup_page.locator("#useHub").is_enabled():
                                cleanup_page.click("#useHub")
                    if self.created_api_profiles:
                        cleanup_page.click('button[data-panel="images"]')
                        for prof_name in self.created_api_profiles:
                            item = cleanup_page.locator("#apiList").locator(f"text={prof_name}")
                            if item.count() > 0:
                                row = item.first.locator("xpath=ancestor::*[self::div or self::li][1]")
                                del_btn = row.locator("button:has-text('删除'), button[aria-label*='删除']")
                                if del_btn.count() > 0:
                                    del_btn.first.click()
                                    cleanup_page.wait_for_timeout(300)
                except Exception:
                    pass

            # 2. Delete ONLY [E2E-P6P10]-<run_id> projects on files.html
            if self.created_projects:
                try:
                    cleanup_page.goto(f"{self.base_url}/files.html", wait_until="domcontentloaded")
                    cleanup_page.wait_for_selector("#local-files:not([hidden])", timeout=8000)
                    for proj_name in self.created_projects:
                        cards = cleanup_page.locator("#file-grid li, #file-grid .file-card").filter(has_text=proj_name)
                        if cards.count() == 0:
                            continue
                        card = cards.first
                        # Try per-card checkbox or selection toggle
                        cb = card.locator('input[type="checkbox"]')
                        if cb.count() > 0:
                            if not cb.first.is_checked():
                                cb.first.check()
                        else:
                            sel_btn = card.locator('button:has-text("选择"), [role="checkbox"]')
                            if sel_btn.count() > 0:
                                sel_btn.first.click()
                            else:
                                # Hover card and check for delete/select
                                card.hover()
                                cb2 = card.locator('input[type="checkbox"]')
                                if cb2.count() > 0:
                                    cb2.first.check()
                    if cleanup_page.locator("#delete-selected").is_visible() and cleanup_page.locator("#delete-selected").is_enabled():
                        cleanup_page.click("#delete-selected")
                        cleanup_page.wait_for_selector("#delete-dialog[open]", timeout=5000)
                        cleanup_page.click("#confirm-delete")
                        cleanup_page.wait_for_timeout(500)
                except Exception:
                    pass
        finally:
            try:
                if cleanup_page is not None:
                    cleanup_page.close()
            except Exception:
                pass
            try:
                self.context.close()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# Resilient DOM Interaction Helpers
# ---------------------------------------------------------------------------

def open_files_page(page: Any, ctx: E2EContext) -> None:
    page.goto(f"{ctx.base_url}/files.html", wait_until="domcontentloaded")
    page.wait_for_selector("#local-files:not([hidden])", timeout=15000)


def open_new_file_dialog(page: Any) -> None:
    if page.locator("#new-file").is_visible():
        page.click("#new-file")
    else:
        page.click("#empty-action")
    page.wait_for_selector("#file-dialog[open]", timeout=5000)


def select_dialog_ratio(page: Any, ratio: str) -> None:
    """Resiliently choose ratio ('4:3','1:1','16:9','3:4','9:16','custom') in #file-dialog."""
    dlg = page.locator("#file-dialog")
    select_el = dlg.locator("#canvas-aspect, select[name='aspect'], select[name='ratio']")
    if select_el.count() > 0 and select_el.first.is_visible():
        select_el.first.select_option(value=ratio)
        return
    # Fallback: data-ratio button / radio
    opt = dlg.locator(f'[data-ratio="{ratio}"], input[value="{ratio}"]')
    if opt.count() > 0:
        opt.first.click()
        return
    # Fallback: accessible button/label text
    label_txt = "自定义" if ratio == "custom" else ratio
    btn = dlg.get_by_role("button", name=re.compile(re.escape(label_txt)))
    if btn.count() > 0:
        btn.first.click()
        return
    raise AssertionError(f"Unable to locate ratio control for '{ratio}' inside #file-dialog")


def fill_custom_dimensions(page: Any, width_val: str, height_val: str) -> None:
    dlg = page.locator("#file-dialog")
    select_dialog_ratio(page, "custom")
    w_loc = dlg.locator(
        "#canvas-width, #file-width, input[name='width'], input[placeholder*='宽'], input[placeholder*='width' i]"
    ).first
    h_loc = dlg.locator(
        "#canvas-height, #file-height, input[name='height'], input[placeholder*='高'], input[placeholder*='height' i]"
    ).first
    w_loc.wait_for(state="visible", timeout=4000)
    w_loc.fill(width_val)
    w_loc.dispatch_event("input")
    w_loc.dispatch_event("change")
    h_loc.fill(height_val)
    h_loc.dispatch_event("input")
    h_loc.dispatch_event("change")


def create_project_from_files(
    page: Any,
    ctx: E2EContext,
    label: str,
    ratio: Optional[str] = None,
    custom_size: Optional[tuple[str, str]] = None,
    expect_error: bool = False,
) -> str:
    open_files_page(page, ctx)
    open_new_file_dialog(page)
    proj_name = ctx.unique_name(label)
    page.fill("#file-name", proj_name)
    if custom_size is not None:
        fill_custom_dimensions(page, custom_size[0], custom_size[1])
    elif ratio is not None:
        select_dialog_ratio(page, ratio)

    page.click("#confirm-file")
    if expect_error:
        page.wait_for_timeout(300)
        return proj_name

    ctx.created_projects.append(proj_name)
    page.wait_for_url(re.compile(r"workbench\.html"), timeout=15000)
    page.wait_for_selector("#workbenchShell", timeout=15000)
    page.wait_for_selector("#workspaceEmpty:not([hidden]), #workspaceItems .wb-card", timeout=15000)
    return proj_name


def open_sketch_studio_from_workbench(page: Any, use_pad: bool = False) -> None:
    """From workbench.html (empty or populated), create/open a sketch in image-studio.html."""
    if use_pad:
        if page.locator("#emptyPad").is_visible():
            page.click("#emptyPad")
        else:
            page.click("#quickSketch")
        page.wait_for_selector("#sketchPad:not([hidden])", timeout=8000)
        return

    if page.locator("#emptySketch").is_visible():
        page.click("#emptySketch")
    else:
        page.click("#toggleInsert")
        page.wait_for_selector("#insertMenu:not([hidden])", timeout=5000)
        page.locator("#insertMenu button:has-text('手绘'), #insertMenu button:has-text('草图')").first.click()

    # Either auto-navigates to image-studio.html or adds card + studioMode
    try:
        page.wait_for_url(re.compile(r"image-studio\.html"), timeout=8000)
    except Exception:
        # Click created item or #studioMode
        card = page.locator("#workspaceItems > *").first
        if card.count() > 0:
            card.dblclick()
        try:
            page.wait_for_url(re.compile(r"image-studio\.html"), timeout=5000)
        except Exception:
            page.click("#studioMode")
            page.wait_for_url(re.compile(r"image-studio\.html"), timeout=10000)

    wait_studio_ready(page)


def finish_pad_and_open_studio(page: Any) -> None:
    page.click("#padSave")
    page.wait_for_selector("#sketchPad[hidden]", timeout=8000)
    # Open newly created pad item in image-studio.html
    try:
        page.wait_for_url(re.compile(r"image-studio\.html"), timeout=3000)
    except Exception:
        card = page.locator("#workspaceItems > *").last
        if card.count() > 0:
            card.click()
            page.wait_for_timeout(300)
            edit_btn = page.locator("#workspaceInspector button:has-text('图像编辑'), #workspaceInspector a:has-text('图像编辑'), #studioMode")
            if edit_btn.count() > 0 and edit_btn.first.is_visible():
                edit_btn.first.click()
            else:
                card.dblclick()
        page.wait_for_url(re.compile(r"image-studio\.html"), timeout=10000)
    wait_studio_ready(page)


def wait_studio_ready(page: Any) -> None:
    page.wait_for_selector("#studioShell:not([hidden])", timeout=15000)
    page.wait_for_function(
        """() => {
            const el = document.querySelector('#studioSaved');
            return el && !el.textContent.includes('载入中');
        }""",
        timeout=15000,
    )


def wait_studio_saved(page: Any) -> None:
    page.wait_for_function(
        """() => {
            const el = document.querySelector('#studioSaved');
            if (!el) return false;
            const t = el.textContent || '';
            return t.includes('已保存') || t.includes('已同步') || (!t.includes('保存中') && !t.includes('载入中'));
        }""",
        timeout=15000,
    )


def draw_strokes_on_canvas(page: Any, selector: str = "#studioOverlay", stroke_count: int = 2) -> None:
    loc = page.locator(selector)
    loc.wait_for(state="visible", timeout=8000)
    box = loc.bounding_box()
    assert box is not None and box["width"] > 20 and box["height"] > 20, f"Invalid canvas box for {selector}: {box}"
    cx = box["x"] + box["width"] * 0.5
    cy = box["y"] + box["height"] * 0.5
    dx = min(box["width"] * 0.28, 180)
    dy = min(box["height"] * 0.24, 150)

    # Stroke 1: rounded lamp/body outline
    paths = [
        [(cx - dx, cy - dy * 0.5), (cx, cy - dy), (cx + dx, cy - dy * 0.5), (cx + dx * 0.8, cy + dy * 0.6), (cx - dx * 0.8, cy + dy * 0.6)],
        [(cx - dx * 0.4, cy - dy * 0.1), (cx + dx * 0.4, cy - dy * 0.1), (cx + dx * 0.4, cy + dy * 0.4)],
        [(cx - dx * 0.2, cy + dy * 0.2), (cx + dx * 0.2, cy + dy * 0.8)],
    ]
    for idx in range(stroke_count):
        pts = paths[idx % len(paths)]
        page.mouse.move(pts[0][0], pts[0][1])
        page.mouse.down()
        for px, py in pts[1:]:
            page.mouse.move(px, py, steps=8)
        page.mouse.up()
        page.wait_for_timeout(120)


def get_canvas_dimensions(page: Any, selector: str) -> tuple[int, int]:
    dims = page.eval_on_selector(
        selector,
        "el => ({ width: el.width, height: el.height })",
    )
    return int(dims["width"]), int(dims["height"])


def get_canvas_bbox_aspect(page: Any, selector: str) -> float:
    box = page.locator(selector).bounding_box()
    assert box is not None and box["height"] > 0, f"Missing bounding box for {selector}"
    return box["width"] / box["height"]


def assert_canvas_pixel_nonblank(page: Any, selector: str = "#studioCanvas") -> None:
    nonblank = page.eval_on_selector(
        selector,
        """el => {
            const ctx = el.getContext('2d');
            if (!ctx) return false;
            const w = Math.min(el.width, 512);
            const h = Math.min(el.height, 512);
            const data = ctx.getImageData(0, 0, el.width, el.height).data;
            let dark = 0;
            for (let i = 0; i < data.length; i += 16) {
                if (data[i+3] > 20 && (data[i] < 245 || data[i+1] < 245 || data[i+2] < 245)) {
                    dark++;
                    if (dark > 5) return true;
                }
            }
            return false;
        }""",
    )
    assert nonblank, f"Canvas {selector} appears blank"


def parse_dimensions_text(text: str) -> tuple[int, int]:
    m = re.search(r"(\d+)\s*[×xX*]\s*(\d+)", text)
    assert m is not None, f"Expected WxH dimensions in text, got: {text!r}"
    return int(m.group(1)), int(m.group(2))


def layer_items(page: Any) -> Any:
    return page.locator("#studioLayers > li")


def find_layer_index_by_text(page: Any, text: str, negate: bool = False) -> int:
    items = layer_items(page)
    count = items.count()
    for i in range(count):
        t = items.nth(i).inner_text()
        if (text not in t) if negate else (text in t):
            return i
    raise AssertionError(f"Layer matching '{text}' (negate={negate}) not found in #studioLayers (count={count})")


def select_layer_by_index(page: Any, idx: int) -> None:
    row = layer_items(page).nth(idx)
    btn = row.locator("button.layer-name, button.layer-select, [role='button']")
    if btn.count() > 0:
        btn.first.click()
    else:
        row.click()
    page.wait_for_selector("#studioLayerOptions:not([hidden])", timeout=5000)


def toggle_layer_visibility(page: Any, idx: int) -> None:
    row = layer_items(page).nth(idx)
    vis = row.locator(
        'button[aria-label*="隐藏"], button[aria-label*="显示"], button[aria-label*="可见"], '
        'button[title*="隐藏"], button[title*="显示"], button.layer-vis, button.visibility'
    )
    if vis.count() > 0:
        vis.first.click()
    else:
        # First button inside layer row is typically the eye visibility button
        btns = row.locator("button")
        assert btns.count() >= 1, "No buttons in layer row to toggle visibility"
        btns.first.click()
    page.wait_for_timeout(200)


def read_selected_layer_opacity_percent(page: Any) -> float:
    page.wait_for_selector("#studioLayerOptions:not([hidden])", timeout=5000)
    val_attr = page.locator("#studioOpacity").input_value()
    out_txt = page.locator("#studioOpacityValue").inner_text().strip()
    m = re.search(r"(\d+(?:\.\d+)?)", out_txt)
    if m:
        assert abs(float(val_attr) - float(m.group(1))) <= 1.0, (
            f"Slider value {val_attr} mismatches output {out_txt}"
        )
    return float(val_attr)


def set_selected_layer_opacity_percent(page: Any, pct: int) -> None:
    page.wait_for_selector("#studioLayerOptions:not([hidden])", timeout=5000)
    sl = page.locator("#studioOpacity")
    sl.fill(str(pct))
    sl.dispatch_event("input")
    sl.dispatch_event("change")
    page.wait_for_timeout(250)


def wait_for_lineart_completion(page: Any, prev_layer_count: int, timeout_gen: int) -> None:
    page.wait_for_function(
        """(prevCount) => {
            const lis = document.querySelectorAll('#studioLayers > li');
            if (lis.length <= prevCount) return false;
            return Array.from(lis).some(li => (li.textContent || '').includes('整理线稿'));
        }""",
        arg=prev_layer_count,
        timeout=timeout_gen * 1000,
    )
    wait_studio_saved(page)


def wait_for_multiview_completion(page: Any, timeout_gen: int) -> None:
    strip = page.locator("#sketchMultiviewStrip")
    strip.wait_for(state="visible", timeout=timeout_gen * 1000)
    page.wait_for_function(
        """() => {
            const strip = document.querySelector('#sketchMultiviewStrip');
            if (!strip || strip.hidden) return false;
            const imgs = Array.from(strip.querySelectorAll('img'));
            if (imgs.length < 4) return false;
            return imgs.every(img => img.complete && img.naturalWidth > 0);
        }""",
        timeout=timeout_gen * 1000,
    )
    wait_studio_saved(page)


def switch_studio_stage(page: Any, stage: str) -> None:
    page.wait_for_selector("#studioFlowRail:not([hidden])", timeout=8000)
    page.click(f'#studioFlowRail button.flow-step[data-stage="{stage}"]')
    if stage == "refine":
        page.wait_for_url(re.compile(r"shape-studio\.html"), timeout=15000)
        page.wait_for_selector("#shapeShell:not([hidden])", timeout=15000)
    elif stage == "render":
        page.wait_for_selector("#renderFlow:not([hidden])", timeout=8000)
        page.wait_for_timeout(300)
    elif stage == "sketch":
        page.wait_for_selector("#sketchQuick:not([hidden])", timeout=8000)
        page.wait_for_timeout(300)


def configure_cloud_imageapi_in_admin(
    page: Any,
    ctx: E2EContext,
    api_url: str = "https://e2e-mock.invalid/v1",
    api_key: str = "e2e-test-key",
    api_size: str = "",
) -> str:
    """Create a disposable [E2E-P6P10] Image API profile in admin.html and set it active."""
    page.goto(f"{ctx.base_url}/admin.html", wait_until="domcontentloaded")
    page.wait_for_selector("#currentProvider", timeout=10000)
    if ctx.original_provider_text is None:
        ctx.original_provider_text = page.locator("#currentProvider").inner_text().strip()

    page.click('button[data-panel="images"]')
    page.click("#addApi")
    prof_name = ctx.unique_name("imgapi")
    page.fill("#apiName", prof_name)
    page.fill("#apiUrl", api_url)
    page.fill("#apiModel", "e2e-render-model")
    page.fill("#apiKey", api_key)
    page.select_option("#apiMode", "edit")
    page.fill("#apiSize", api_size)
    page.select_option("#apiImageField", "image")
    page.click("#saveApi")
    page.wait_for_selector("#useApi:not([disabled])", timeout=8000)
    page.click("#useApi")
    page.wait_for_timeout(400)
    ctx.created_api_profiles.append(prof_name)
    ctx.provider_modified = True
    return prof_name


def configure_studio_connection_imageapi(page: Any) -> None:
    """Ensure image-studio's #studioConnection is set to imageapi if available."""
    page.click("#studioModelSettings")
    page.wait_for_selector("#studioConnection[open]", timeout=5000)
    page.select_option("#studioProvider", "imageapi")
    page.wait_for_timeout(200)
    page.click("#studioSaveModel")
    page.wait_for_selector("#studioConnection:not([open])", timeout=5000)


def run_mold_and_confirm(page: Any, timeout_gen: int, material: Optional[str] = None) -> None:
    page.click("#runMold")
    page.wait_for_selector("#moldPreview:not([hidden])", timeout=timeout_gen * 1000)
    page.wait_for_function(
        """() => {
            const img = document.querySelector('#moldImage');
            return img && img.complete && img.naturalWidth > 0;
        }""",
        timeout=timeout_gen * 1000,
    )
    if material is not None:
        page.fill("#moldMaterial", material)
    page.click("#moldConfirm")
    page.wait_for_selector("#runFinal:not([disabled])", timeout=10000)


def count_result_images(page: Any) -> int:
    return page.locator("#studioResults img").count()


def wait_new_result_image(page: Any, prev_count: int, timeout_gen: int) -> None:
    page.wait_for_function(
        """(prev) => {
            const imgs = Array.from(document.querySelectorAll('#studioResults img'));
            if (imgs.length <= prev) return false;
            return imgs[imgs.length - 1].complete && imgs[imgs.length - 1].naturalWidth > 0;
        }""",
        arg=prev_count,
        timeout=timeout_gen * 1000,
    )


def setup_sketch_with_strokes(
    page: Any,
    ctx: E2EContext,
    label: str,
    ratio: str = "4:3",
    custom_size: Optional[tuple[str, str]] = None,
    use_pad: bool = False,
    strokes: int = 2,
) -> None:
    create_project_from_files(page, ctx, label, ratio=ratio if custom_size is None else None, custom_size=custom_size)
    open_sketch_studio_from_workbench(page, use_pad=use_pad)
    if use_pad:
        draw_strokes_on_canvas(page, "#padCanvas", stroke_count=strokes)
        finish_pad_and_open_studio(page)
    else:
        draw_strokes_on_canvas(page, "#studioOverlay", stroke_count=strokes)
        wait_studio_saved(page)


# ---------------------------------------------------------------------------
# Test Registry & Spec
# ---------------------------------------------------------------------------

@dataclass
class TestSpec:
    id: str
    tier: int
    feature: str  # r1 | r2 | r3 | r4
    name: str
    required_services: tuple[str, ...]
    fn: Callable[[E2EContext], None]


REGISTRY: list[TestSpec] = []


def register_test(
    test_id: str,
    tier: int,
    feature: str,
    name: str,
    required_services: tuple[str, ...],
) -> Callable[[Callable[[E2EContext], None]], Callable[[E2EContext], None]]:
    def decorator(fn: Callable[[E2EContext], None]) -> Callable[[E2EContext], None]:
        REGISTRY.append(
            TestSpec(
                id=test_id,
                tier=tier,
                feature=feature,
                name=name,
                required_services=required_services,
                fn=fn,
            )
        )
        return fn
    return decorator


# ===========================================================================
# TIER 1 — Isolated Feature Coverage (23 Cases: R1=5, R2=5, R3=7, R4=6)
# ===========================================================================

@register_test("T1-R1-01", 1, "r1", "Lineart creates '整理线稿' multiply image layer", ("8881", "8188"))
def test_t1_r1_01(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t1-r1-01", strokes=2)
    assert page.locator('[data-tool="brush"]').get_attribute("aria-pressed") == "true"
    before_layers = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, before_layers, ctx.timeout_gen)

    after_layers = layer_items(page).count()
    assert after_layers == before_layers + 1, f"Expected {before_layers + 1} layers, got {after_layers}"
    top_text = layer_items(page).first.inner_text()
    assert "整理线稿" in top_text, f"Expected top layer to be '整理线稿', got {top_text!r}"

    asset = ctx.observer.latest_asset()
    assert asset is not None and isinstance(asset.get("layers"), list), "Missing persisted asset layers in 8881 snapshot"
    lineart_layers = [l for l in asset["layers"] if l.get("lineart") is True or "整理线稿" in str(l.get("name", ""))]
    assert lineart_layers, f"No lineart layer in persisted asset: {asset['layers']}"
    la = lineart_layers[-1]
    assert la.get("kind") == "image", f"Expected kind='image', got {la.get('kind')}"
    assert la.get("lineart") is True, f"Expected lineart=True, got {la.get('lineart')}"
    assert la.get("visible", True) is True
    assert abs(float(la.get("opacity", 1)) - 1.0) < 1e-6
    assert la.get("blendMode") == "multiply", f"Expected blendMode='multiply', got {la.get('blendMode')}"


@register_test("T1-R1-02", 1, "r1", "Lineart retains original sketch layer and identical strokes", ("8881", "8188"))
def test_t1_r1_02(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t1-r1-02", strokes=2)
    pre_asset = ctx.observer.latest_asset()
    assert pre_asset is not None
    pre_sketch_layers = [copy.deepcopy(l) for l in pre_asset.get("layers", []) if not l.get("lineart")]
    assert pre_sketch_layers and pre_sketch_layers[0].get("strokes"), "Pre-lineart sketch layer must have strokes"
    orig_id = pre_sketch_layers[0].get("id")
    orig_strokes = copy.deepcopy(pre_sketch_layers[0]["strokes"])

    before_count = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, before_count, ctx.timeout_gen)

    post_asset = ctx.observer.latest_asset(pre_asset.get("id"))
    assert post_asset is not None
    matched = [l for l in post_asset.get("layers", []) if l.get("id") == orig_id]
    assert matched, "Original sketch layer missing after lineart conversion"
    assert matched[0].get("strokes") == orig_strokes, (
        f"Original strokes mutated! Before={orig_strokes}, After={matched[0].get('strokes')}"
    )


@register_test("T1-R1-03", 1, "r1", "Lineart lowers original sketch opacity to <= 35% (>0)", ("8881", "8188"))
def test_t1_r1_03(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t1-r1-03", strokes=2)
    before_count = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, before_count, ctx.timeout_gen)

    orig_idx = find_layer_index_by_text(page, "整理线稿", negate=True)
    select_layer_by_index(page, orig_idx)
    ui_pct = read_selected_layer_opacity_percent(page)
    assert 0 < ui_pct <= 35, f"Expected UI sketch opacity in (0, 35], got {ui_pct}%"

    asset = ctx.observer.latest_asset()
    assert asset is not None
    sketch_layers = [l for l in asset.get("layers", []) if not l.get("lineart")]
    assert sketch_layers
    op = float(sketch_layers[0].get("opacity", 1))
    assert 0 < op <= 0.35, f"Expected persisted opacity in (0, 0.35], got {op}"


@register_test("T1-R1-04", 1, "r1", "1-step Undo removes lineart and restores 100% sketch opacity", ("8881", "8188"))
def test_t1_r1_04(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t1-r1-04", strokes=2)
    pre_asset = ctx.observer.latest_asset()
    assert pre_asset is not None
    orig_strokes = copy.deepcopy(pre_asset["layers"][0]["strokes"])

    before_count = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, before_count, ctx.timeout_gen)

    page.click("#studioUndo")
    wait_studio_saved(page)
    assert layer_items(page).count() == before_count, "Undo did not remove lineart layer"
    for i in range(layer_items(page).count()):
        assert "整理线稿" not in layer_items(page).nth(i).inner_text()

    select_layer_by_index(page, 0)
    ui_pct = read_selected_layer_opacity_percent(page)
    assert abs(ui_pct - 100.0) <= 1.0, f"Expected restored opacity 100%, got {ui_pct}%"

    post_asset = ctx.observer.latest_asset(pre_asset.get("id"))
    assert post_asset is not None
    assert post_asset["layers"][0].get("strokes") == orig_strokes


@register_test("T1-R1-05", 1, "r1", "Lineart and lowered sketch opacity persist across reload", ("8881", "8188"))
def test_t1_r1_05(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t1-r1-05", strokes=2)
    before_count = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, before_count, ctx.timeout_gen)

    page.reload(wait_until="domcontentloaded")
    wait_studio_ready(page)
    assert layer_items(page).count() == before_count + 1
    assert "整理线稿" in layer_items(page).first.inner_text()

    orig_idx = find_layer_index_by_text(page, "整理线稿", negate=True)
    select_layer_by_index(page, orig_idx)
    ui_pct = read_selected_layer_opacity_percent(page)
    assert 0 < ui_pct <= 35, f"Persisted opacity after reload expected <=35%, got {ui_pct}%"


@register_test("T1-R2-01", 1, "r2", "#studioToLineart and #studioSketchMultiview side-by-side in #sketchQuick", ("8881",))
def test_t1_r2_01(ctx: E2EContext) -> None:
    page = ctx.new_page()
    create_project_from_files(page, ctx, "t1-r2-01", ratio="4:3")
    open_sketch_studio_from_workbench(page)
    page.wait_for_selector("#sketchQuick:not([hidden])", timeout=8000)

    b1_loc = page.locator("#studioToLineart")
    b2_loc = page.locator("#studioSketchMultiview")
    assert b1_loc.is_visible(), "#studioToLineart not visible"
    assert b2_loc.is_visible(), "#studioSketchMultiview not visible"
    assert "生成多视图" in b2_loc.inner_text()

    b1 = b1_loc.bounding_box()
    b2 = b2_loc.bounding_box()
    assert b1 is not None and b2 is not None
    assert abs(b1["y"] - b2["y"]) <= 16, f"Buttons not side-by-side: y1={b1['y']}, y2={b2['y']}"
    non_overlapping = (b1["x"] + b1["width"] <= b2["x"] + 1) or (b2["x"] + b2["width"] <= b1["x"] + 1)
    assert non_overlapping, f"Buttons overlap horizontally: b1={b1}, b2={b2}"


@register_test("T1-R2-02", 1, "r2", "4-view reference strip renders 4 labeled loaded images", ("8881", "8188"))
def test_t1_r2_02(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t1-r2-02", strokes=2)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    strip_text = page.locator("#sketchMultiviewStrip").inner_text()
    for lbl in MULTIVIEW_LABELS:
        assert lbl in strip_text, f"Missing 4-view label '{lbl}' in #sketchMultiviewStrip: {strip_text!r}"

    imgs = page.locator("#sketchMultiviewStrip img")
    assert imgs.count() == 4, f"Expected 4 images in #sketchMultiviewStrip, got {imgs.count()}"
    for i in range(4):
        info = imgs.nth(i).evaluate("el => ({ complete: el.complete, nw: el.naturalWidth, nh: el.naturalHeight })")
        assert info["complete"] and info["nw"] > 0 and info["nh"] > 0, f"Image {i} not loaded: {info}"


@register_test("T1-R2-03", 1, "r2", "4-view job persists kind='view', 4 views, referenceOnly=True", ("8881", "8188"))
def test_t1_r2_03(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t1-r2-03", strokes=2)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    page.reload(wait_until="domcontentloaded")
    wait_studio_ready(page)
    jobs = [j for j in ctx.observer.all_jobs() if j.get("kind") == "view" and j.get("referenceOnly") is True]
    assert jobs, f"No referenceOnly=True view job found in 8881 state: {ctx.observer.all_jobs()}"
    j = jobs[-1]
    assert j.get("views") == MULTIVIEW_IDS, f"Expected views={MULTIVIEW_IDS}, got {j.get('views')}"
    assert j.get("quantity") == 4, f"Expected quantity=4, got {j.get('quantity')}"
    assert j.get("referenceOnly") is True
    assert j.get("orthographic") is False, f"Expected orthographic=False, got {j.get('orthographic')}"


@register_test("T1-R2-04", 1, "r2", "4-view generation does not create or mutate asset.design / asset.draft", ("8881", "8188"))
def test_t1_r2_04(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t1-r2-04", strokes=2)
    pre_asset = ctx.observer.latest_asset()
    assert pre_asset is not None
    pre_design = copy.deepcopy(pre_asset.get("design"))
    pre_draft = copy.deepcopy(pre_asset.get("draft"))

    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)
    page.reload(wait_until="domcontentloaded")
    wait_studio_ready(page)

    post_asset = ctx.observer.latest_asset(pre_asset.get("id"))
    assert post_asset is not None
    assert post_asset.get("design") == pre_design, f"asset.design mutated: {post_asset.get('design')}"
    assert post_asset.get("draft") == pre_draft, f"asset.draft mutated: {post_asset.get('draft')}"


@register_test("T1-R2-05", 1, "r2", "Render stage finalViews() / #studioResults excludes referenceOnly 4-view outputs", ("8881", "8188"))
def test_t1_r2_05(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t1-r2-05", strokes=2)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    switch_studio_stage(page, "render")
    assert count_result_images(page) == 0, "4-view referenceOnly images leaked into #studioResults"
    cnt_text = page.locator("#studioResultCount").inner_text().strip()
    assert cnt_text == "0", f"Expected #studioResultCount == '0', got {cnt_text!r}"
    # Also check ortho view mode
    page.click('.view-mode button[data-view-mode="ortho"]')
    page.wait_for_timeout(200)
    assert count_result_images(page) == 0, "4-view referenceOnly images leaked into ortho #studioResults"


def _assert_ratio_propagation(ctx: E2EContext, label: str, ratio: Optional[str], expected_w: int, expected_h: int) -> None:
    page = ctx.new_page()
    create_project_from_files(page, ctx, label, ratio=ratio)
    open_sketch_studio_from_workbench(page)
    w, h = get_canvas_dimensions(page, "#studioCanvas")
    ow, oh = get_canvas_dimensions(page, "#studioOverlay")
    assert (w, h) == (expected_w, expected_h), f"#studioCanvas expected {(expected_w, expected_h)}, got {(w, h)}"
    assert (ow, oh) == (expected_w, expected_h), f"#studioOverlay expected {(expected_w, expected_h)}, got {(ow, oh)}"
    dw, dh = parse_dimensions_text(page.locator("#studioDimensions").inner_text())
    assert (dw, dh) == (expected_w, expected_h), f"#studioDimensions expected {(expected_w, expected_h)}, got {(dw, dh)}"

    bbox_aspect = get_canvas_bbox_aspect(page, "#studioCanvas")
    expected_aspect = expected_w / expected_h
    assert abs(bbox_aspect - expected_aspect) <= 0.04, (
        f"Bounding box aspect {bbox_aspect:.4f} differs from {expected_aspect:.4f}"
    )
    if expected_w < expected_h:
        box = page.locator("#studioCanvas").bounding_box()
        assert box is not None and box["width"] < box["height"], f"Expected portrait canvas box, got {box}"

    asset = ctx.observer.latest_asset()
    if asset is not None and "width" in asset and "height" in asset:
        assert (int(asset["width"]), int(asset["height"])) == (expected_w, expected_h)


@register_test("T1-R3-01", 1, "r3", "Default 4:3 (1024x768) in #file-dialog propagates to studio", ("8881",))
def test_t1_r3_01(ctx: E2EContext) -> None:
    page = ctx.new_page()
    open_files_page(page, ctx)
    open_new_file_dialog(page)
    sel = page.locator("#canvas-aspect")
    if sel.count() > 0:
        assert sel.input_value() == "4:3", f"Expected default 4:3, got {sel.input_value()}"
    page.click("#cancel-file")
    _assert_ratio_propagation(ctx, "t1-r3-01", ratio=None, expected_w=1024, expected_h=768)


@register_test("T1-R3-02", 1, "r3", "1:1 (1024x1024) propagates with ~1.00 aspect", ("8881",))
def test_t1_r3_02(ctx: E2EContext) -> None:
    _assert_ratio_propagation(ctx, "t1-r3-02", ratio="1:1", expected_w=1024, expected_h=1024)


@register_test("T1-R3-03", 1, "r3", "16:9 (1024x576) propagates with ~1.778 aspect", ("8881",))
def test_t1_r3_03(ctx: E2EContext) -> None:
    _assert_ratio_propagation(ctx, "t1-r3-03", ratio="16:9", expected_w=1024, expected_h=576)


@register_test("T1-R3-04", 1, "r3", "3:4 portrait (768x1024) propagates with width < height", ("8881",))
def test_t1_r3_04(ctx: E2EContext) -> None:
    _assert_ratio_propagation(ctx, "t1-r3-04", ratio="3:4", expected_w=768, expected_h=1024)


@register_test("T1-R3-05", 1, "r3", "9:16 portrait (576x1024) propagates with width < height", ("8881",))
def test_t1_r3_05(ctx: E2EContext) -> None:
    _assert_ratio_propagation(ctx, "t1-r3-05", ratio="9:16", expected_w=576, expected_h=1024)


@register_test("T1-R3-06", 1, "r3", "Custom 1200x800 propagates to #padCanvas and #studioCanvas", ("8881",))
def test_t1_r3_06(ctx: E2EContext) -> None:
    page = ctx.new_page()
    create_project_from_files(page, ctx, "t1-r3-06", custom_size=("1200", "800"))
    open_sketch_studio_from_workbench(page, use_pad=True)
    pw, ph = get_canvas_dimensions(page, "#padCanvas")
    assert (pw, ph) == (1200, 800), f"#padCanvas expected (1200, 800), got {(pw, ph)}"
    pad_aspect = get_canvas_bbox_aspect(page, "#padCanvas")
    assert abs(pad_aspect - 1.5) <= 0.05, f"#padCanvas aspect {pad_aspect} != 1.5"
    draw_strokes_on_canvas(page, "#padCanvas", stroke_count=2)
    finish_pad_and_open_studio(page)

    sw, sh = get_canvas_dimensions(page, "#studioCanvas")
    ow, oh = get_canvas_dimensions(page, "#studioOverlay")
    assert (sw, sh) == (1200, 800) and (ow, oh) == (1200, 800)
    assert parse_dimensions_text(page.locator("#studioDimensions").inner_text()) == (1200, 800)


@register_test("T1-R3-07", 1, "r3", "One-time canvas URL param cleared; reload persists; SD1.5 frame 8-aligned portrait", ("8881", "8188"))
def test_t1_r3_07(ctx: E2EContext) -> None:
    page = ctx.new_page()
    create_project_from_files(page, ctx, "t1-r3-07", ratio="9:16")
    assert "canvas=" not in page.url, f"Expected workbench.html to clear canvas= URL param, got {page.url}"
    open_sketch_studio_from_workbench(page)

    page.reload(wait_until="domcontentloaded")
    wait_studio_ready(page)
    assert get_canvas_dimensions(page, "#studioCanvas") == (576, 1024)

    _, _, p_idx, _ = ctx.observer.clear_markers()
    page.click("#studioLive")
    page.wait_for_selector("#studioLivePane:not([hidden])", timeout=5000)
    draw_strokes_on_canvas(page, "#studioOverlay", stroke_count=2)
    page.wait_for_function(
        """() => {
            const img = document.querySelector('#studioLiveImage');
            return img && img.complete && img.naturalWidth > 0;
        }""",
        timeout=ctx.timeout_gen * 1000,
    )
    prompts = ctx.observer.comfy_prompts_since(p_idx)
    assert prompts, "Expected SD1.5 live preview request to 8188 /prompt"
    wf_str = json.dumps(prompts[-1]["body"])
    # Check width/height in Latent/workflow nodes
    latents = [
        node.get("inputs", {})
        for node in prompts[-1]["body"].get("prompt", {}).values()
        if isinstance(node, dict) and "width" in node.get("inputs", {}) and "height" in node.get("inputs", {})
    ]
    assert latents, f"No width/height node in 8188 workflow: {wf_str[:500]}"
    lw, lh = int(latents[0]["width"]), int(latents[0]["height"])
    assert lw % 8 == 0 and lh % 8 == 0, f"SD1.5 frame not 8-aligned: {(lw, lh)}"
    assert lw < lh, f"Expected portrait SD1.5 frame for 9:16, got {(lw, lh)}"


@register_test("T1-R4-01", 1, "r4", "#runFinal cloud-first 200 mock succeeds with zero 8188 Qwen calls", ("8881", "8882"))
def test_t1_r4_01(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t1-r4-01", ratio="16:9", strokes=2)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen)

    ctx.cloud_mock.set_mode("success_png")
    _, _, p_idx, _ = ctx.observer.clear_markers()
    prev_res = count_result_images(page)

    page.fill("#finalPrompt", "哑光白陶瓷桌面台灯，柔和影棚光")
    page.click("#runFinal")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)

    assert len(ctx.cloud_mock.intercepted) >= 1, "Cloud render endpoint was not called"
    assert len(ctx.observer.qwen_prompts_since(p_idx)) == 0, "Unexpected 8188 Qwen call on cloud 200 success"
    jobs = [j for j in ctx.observer.all_jobs() if isinstance(j.get("settings"), dict) and j["settings"].get("delivery")]
    assert jobs, "Expected job.settings.delivery recorded"
    assert jobs[-1]["settings"]["delivery"] in ("imageapi", "runninghub", "apilio"), f"Unexpected delivery: {jobs[-1]['settings']}"


@register_test("T1-R4-02", 1, "r4", "#runFinal cloud HTTP 500 falls back automatically to live 8188 Qwen", ("8881", "8882", "8188", "qwen"))
def test_t1_r4_02(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t1-r4-02", ratio="4:3", strokes=2)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen)

    ctx.cloud_mock.set_mode("http_error", status_code=500)
    _, _, p_idx, _ = ctx.observer.clear_markers()
    prev_res = count_result_images(page)

    page.fill("#finalPrompt", "哑光铝合金桌面音箱")
    page.click("#runFinal")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)

    assert len(ctx.cloud_mock.intercepted) >= 1, "Cloud endpoint was not attempted before fallback"
    qwen_calls = ctx.observer.qwen_prompts_since(p_idx)
    assert len(qwen_calls) >= 1, "Expected automatic 8188 Qwen fallback call after HTTP 500"

    status_txt = page.locator("#flowStatus").inner_text()
    assert re.search(r"qwen|回落|fallback|本机", status_txt, re.I), f"Expected fallback status in #flowStatus, got {status_txt!r}"

    jobs = [j for j in ctx.observer.all_jobs() if isinstance(j.get("settings"), dict) and j["settings"].get("delivery") == "qwen-fallback"]
    assert jobs, f"Expected job.settings.delivery=='qwen-fallback', jobs={ctx.observer.all_jobs()}"
    assert jobs[-1]["settings"].get("fallbackReason"), "Expected non-empty fallbackReason"


@register_test("T1-R4-03", 1, "r4", "kind='studio' ('高品质呈现') tries cloud then falls back to Qwen", ("8881", "8882", "8188", "qwen"))
def test_t1_r4_03(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t1-r4-03", ratio="4:3", strokes=2)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")

    # Open #studioMoreTools and select studio
    if page.locator("#studioMoreTools").get_attribute("open") is None:
        page.click("#studioMoreSummary")
    page.select_option("#studioKind", "studio")
    page.locator("#studioPrompt").fill("极简白色工业产品，摄影棚主光")

    # Pass 1: Cloud 200
    ctx.cloud_mock.set_mode("success_png")
    _, _, p_idx1, _ = ctx.observer.clear_markers()
    prev1 = count_result_images(page)
    page.click("#studioGenerate")
    wait_new_result_image(page, prev1, ctx.timeout_gen)
    assert len(ctx.cloud_mock.intercepted) >= 1
    assert len(ctx.observer.qwen_prompts_since(p_idx1)) == 0

    # Pass 2: Cloud 500 -> Qwen fallback
    ctx.cloud_mock.set_mode("http_error", status_code=500)
    _, _, p_idx2, _ = ctx.observer.clear_markers()
    prev2 = count_result_images(page)
    page.click("#studioGenerate")
    wait_new_result_image(page, prev2, ctx.timeout_gen)
    assert len(ctx.observer.qwen_prompts_since(p_idx2)) >= 1, "Expected Qwen fallback for studio kind"
    run_status = page.locator("#studioRunStatus").inner_text()
    assert run_status.strip() != "", "Expected non-empty #studioRunStatus"


@register_test("T1-R4-04", 1, "r4", "shotScene(false) HD scene render falls back to Qwen on cloud 500", ("8881", "8882", "8188", "qwen"))
def test_t1_r4_04(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t1-r4-04", ratio="4:3", strokes=2)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen)

    page.wait_for_selector("#sceneGroup:not([hidden])", timeout=8000)
    page.click("#sceneToggle")
    page.wait_for_selector("#studioSceneBoard:not([hidden])", timeout=8000)
    if page.locator("#sceneUseMold").is_visible():
        page.click("#sceneUseMold")
        page.wait_for_timeout(300)

    ctx.cloud_mock.set_mode("http_error", status_code=500)
    _, _, p_idx, _ = ctx.observer.clear_markers()
    page.fill("#sceneDockPrompt", "现代木质书桌，柔和自然窗光")
    page.click("#sceneDockShot")

    page.wait_for_function(
        """() => {
            const img = document.querySelector('#scenePreviewImage');
            return img && !img.hidden && img.complete && img.naturalWidth > 0;
        }""",
        timeout=ctx.timeout_gen * 1000,
    )
    assert len(ctx.cloud_mock.intercepted) >= 1, "Cloud route not attempted for shotScene(false)"
    assert len(ctx.observer.qwen_prompts_since(p_idx)) >= 1, "Qwen fallback did not run for shotScene(false)"


@register_test("T1-R4-05", 1, "r4", "8882 POST /api/image-profiles/render accepts optional valid size='1024x576'", ("8881", "8882"))
def test_t1_r4_05(ctx: E2EContext) -> None:
    with EphemeralOpenAIMockServer() as mock_srv:
        page = ctx.new_page()
        prof_name = configure_cloud_imageapi_in_admin(
            page, ctx, api_url=mock_srv.base_url, api_key="e2e-size-test-key", api_size=""
        )
        # Obtain created profileId via GET /api/image-profiles
        st_list, profiles = http_json(f"{ctx.image_api_url}/api/image-profiles")
        assert st_list == 200, f"GET /api/image-profiles returned {st_list}"
        items = profiles if isinstance(profiles, list) else profiles.get("profiles", profiles.get("items", []))
        matched = [p for p in items if isinstance(p, dict) and p.get("name") == prof_name]
        assert matched, f"Profile {prof_name} not found in /api/image-profiles"
        prof_id = matched[0]["id"]

        st, resp = http_json(
            f"{ctx.image_api_url}/api/image-profiles/render",
            method="POST",
            json_body={
                "profileId": prof_id,
                "prompt": "minimalist desk lamp",
                "size": "1024x576",
                "image": make_png_data_url(64, 64),
            },
            timeout=10.0,
        )
        # Must NOT fail size validation (400)
        assert st != 400, f"8882 unexpectedly rejected valid size='1024x576' with HTTP 400: {resp}"
        if mock_srv.requests:
            body_str = json.dumps(mock_srv.requests[-1])
            assert "1024x576" in body_str, f"Expected size='1024x576' forwarded to upstream: {body_str}"


@register_test("T1-R4-06", 1, "r4", "Real un-intercepted 8882 request increments GET /api/usage with metadata", ("8881", "8882"))
def test_t1_r4_06(ctx: E2EContext) -> None:
    st0, usage0 = http_json(f"{ctx.image_api_url}/api/usage")
    assert st0 == 200, f"Baseline GET /api/usage returned {st0}"
    before_entries = extract_usage_entries(usage0)
    before_count = len(before_entries)

    page = ctx.new_page()
    prof_name = configure_cloud_imageapi_in_admin(
        page, ctx, api_url="https://127.0.0.1:19999/v1", api_key=SENTINEL_SECRET, api_size=""
    )
    st_list, profiles = http_json(f"{ctx.image_api_url}/api/image-profiles")
    items = profiles if isinstance(profiles, list) else profiles.get("profiles", profiles.get("items", []))
    matched = [p for p in items if isinstance(p, dict) and p.get("name") == prof_name]
    assert matched
    prof_id = matched[0]["id"]

    # Un-intercepted direct hit to 8882
    http_json(
        f"{ctx.image_api_url}/api/image-profiles/render",
        method="POST",
        json_body={"profileId": prof_id, "prompt": "usage check", "size": "1024x768"},
        timeout=8.0,
    )

    st1, usage1 = http_json(f"{ctx.image_api_url}/api/usage")
    assert st1 == 200
    after_entries = extract_usage_entries(usage1)
    assert len(after_entries) >= before_count + 1, (
        f"Expected /api/usage count >= {before_count + 1}, got {len(after_entries)}"
    )
    latest = after_entries[-1]
    for required_field in ("timestamp", "channel", "status", "durationMs"):
        assert required_field in latest, f"Missing '{required_field}' in usage entry: {latest}"
    raw_usage_str = json.dumps(usage1, ensure_ascii=False)
    assert SENTINEL_SECRET not in raw_usage_str, "Secret leaked in /api/usage!"


# ===========================================================================
# TIER 2 — Boundary & Corner Cases (22 Cases: R1=5, R2=5, R3=7, R4=5)
# ===========================================================================

@register_test("T2-R1-01", 2, "r1", "Empty canvas #studioToLineart guard warns and sends zero 8188 requests", ("8881",))
def test_t2_r1_01(ctx: E2EContext) -> None:
    page = ctx.new_page()
    create_project_from_files(page, ctx, "t2-r1-01", ratio="4:3")
    open_sketch_studio_from_workbench(page)
    before_layers = layer_items(page).count()
    _, _, p_idx, _ = ctx.observer.clear_markers()

    page.click("#studioToLineart")
    page.wait_for_timeout(500)
    assert layer_items(page).count() == before_layers, "Empty canvas must not create lineart layer"
    assert len(ctx.observer.comfy_prompts_since(p_idx)) == 0, "Empty canvas must not call 8188 /prompt"
    status_pool = " ".join([
        page.locator("#flowStatus").inner_text(),
        page.locator("#studioRunStatus").inner_text(),
        page.locator("#studioHint").inner_text(),
    ])
    assert status_pool.strip() != "", "Expected user-visible warning on empty canvas lineart attempt"


@register_test("T2-R1-02", 2, "r1", "Repeated #studioToLineart floors sketch opacity at 0.35 (non-compounding)", ("8881", "8188"))
def test_t2_r1_02(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t2-r1-02", strokes=2)
    c1 = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)

    c2 = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c2, ctx.timeout_gen)

    asset = ctx.observer.latest_asset()
    assert asset is not None
    orig_layers = [l for l in asset.get("layers", []) if not l.get("lineart")]
    assert orig_layers
    op = float(orig_layers[0].get("opacity", 1))
    assert abs(op - 0.35) < 0.02, f"Expected opacity floored at ~0.35 (not compounded 0.1225), got {op}"


@register_test("T2-R1-03", 2, "r1", "Hidden sketch layer retains 1.0 opacity while visible layer drops <= 0.35", ("8881", "8188"))
def test_t2_r1_03(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t2-r1-03", strokes=2)
    # Add second sketch layer and draw on it, then hide it
    page.click("#studioAddLayer")
    page.wait_for_timeout(250)
    draw_strokes_on_canvas(page, "#studioOverlay", stroke_count=1)
    wait_studio_saved(page)
    # Top layer (index 0) is the newly added layer; hide it
    toggle_layer_visibility(page, 0)
    wait_studio_saved(page)

    c_before = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c_before, ctx.timeout_gen)

    asset = ctx.observer.latest_asset()
    assert asset is not None
    hidden_layers = [l for l in asset.get("layers", []) if l.get("visible") is False and not l.get("lineart")]
    visible_sketch = [l for l in asset.get("layers", []) if l.get("visible", True) is True and not l.get("lineart")]
    assert hidden_layers and visible_sketch, f"Unexpected layers: {asset.get('layers')}"
    assert abs(float(hidden_layers[0].get("opacity", 1)) - 1.0) < 0.01, (
        f"Hidden layer opacity changed: {hidden_layers[0].get('opacity')}"
    )
    assert float(visible_sketch[0].get("opacity", 1)) <= 0.35, (
        f"Visible layer opacity did not drop <=0.35: {visible_sketch[0].get('opacity')}"
    )


@register_test("T2-R1-04", 2, "r1", "Pre-lowered 20% sketch opacity remains 20% after lineart", ("8881", "8188"))
def test_t2_r1_04(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t2-r1-04", strokes=2)
    select_layer_by_index(page, 0)
    set_selected_layer_opacity_percent(page, 20)
    wait_studio_saved(page)

    c_before = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c_before, ctx.timeout_gen)

    orig_idx = find_layer_index_by_text(page, "整理线稿", negate=True)
    select_layer_by_index(page, orig_idx)
    ui_pct = read_selected_layer_opacity_percent(page)
    assert abs(ui_pct - 20.0) <= 1.0, f"Expected pre-lowered opacity 20% preserved, got {ui_pct}%"


@register_test("T2-R1-05", 2, "r1", "Undo -> Redo round-trip restores '整理线稿' and 35% sketch opacity", ("8881", "8188"))
def test_t2_r1_05(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t2-r1-05", strokes=2)
    pre_asset = ctx.observer.latest_asset()
    assert pre_asset is not None
    orig_strokes = copy.deepcopy(pre_asset["layers"][0]["strokes"])

    c_before = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c_before, ctx.timeout_gen)

    page.click("#studioUndo")
    page.wait_for_timeout(300)
    assert layer_items(page).count() == c_before

    page.click("#studioRedo")
    wait_studio_saved(page)
    assert layer_items(page).count() == c_before + 1
    assert "整理线稿" in layer_items(page).first.inner_text()

    orig_idx = find_layer_index_by_text(page, "整理线稿", negate=True)
    select_layer_by_index(page, orig_idx)
    assert 0 < read_selected_layer_opacity_percent(page) <= 35
    post_asset = ctx.observer.latest_asset(pre_asset.get("id"))
    assert post_asset is not None
    sketch_layers = [l for l in post_asset["layers"] if not l.get("lineart")]
    assert sketch_layers[0].get("strokes") == orig_strokes


@register_test("T2-R2-01", 2, "r2", "Empty canvas #studioSketchMultiview guard warns and leaves design/draft untouched", ("8881",))
def test_t2_r2_01(ctx: E2EContext) -> None:
    page = ctx.new_page()
    create_project_from_files(page, ctx, "t2-r2-01", ratio="4:3")
    open_sketch_studio_from_workbench(page)
    _, _, p_idx, _ = ctx.observer.clear_markers()

    page.click("#studioSketchMultiview")
    page.wait_for_timeout(500)
    assert len(ctx.observer.comfy_prompts_since(p_idx)) == 0, "Empty canvas must not call 8188 /prompt"
    assert page.locator("#sketchMultiviewStrip img").count() == 0
    asset = ctx.observer.latest_asset()
    if asset is not None:
        assert not asset.get("design") and not asset.get("draft")


@register_test("T2-R2-02", 2, "r2", "Repeated #studioSketchMultiview after extra strokes updates 4 views cleanly", ("8881", "8188"))
def test_t2_r2_02(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t2-r2-02", strokes=1)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    draw_strokes_on_canvas(page, "#studioOverlay", stroke_count=2)
    wait_studio_saved(page)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    assert page.locator("#sketchMultiviewStrip img").count() == 4
    switch_studio_stage(page, "render")
    assert count_result_images(page) == 0


@register_test("T2-R2-03", 2, "r2", "Portrait 9:16 (576x1024) 4-view reference succeeds without distortion", ("8881", "8188"))
def test_t2_r2_03(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t2-r2-03", ratio="9:16", strokes=2)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)
    imgs = page.locator("#sketchMultiviewStrip img")
    assert imgs.count() == 4
    for i in range(4):
        info = imgs.nth(i).evaluate("el => ({ ok: el.complete && el.naturalWidth > 0 })")
        assert info["ok"]
    jobs = [j for j in ctx.observer.all_jobs() if j.get("kind") == "view" and j.get("referenceOnly") is True]
    assert jobs


@register_test("T2-R2-04", 2, "r2", "Stage transition sketch->refine->render does not populate #shapeParts from 4-view", ("8881", "8188"))
def test_t2_r2_04(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t2-r2-04", strokes=2)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    switch_studio_stage(page, "refine")
    assert page.locator("#shapeParts li").count() == 0, "shape-studio #shapeParts unexpectedly populated from referenceOnly views"
    asset = ctx.observer.latest_asset()
    if asset is not None:
        assert not asset.get("design") and not asset.get("draft")

    page.click("#railRender")
    page.wait_for_url(re.compile(r"image-studio\.html"), timeout=15000)
    wait_studio_ready(page)
    assert count_result_images(page) == 0


@register_test("T2-R2-05", 2, "r2", "Reload after 4-view keeps referenceOnly excluded from finalViews()", ("8881", "8188"))
def test_t2_r2_05(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t2-r2-05", strokes=2)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    page.reload(wait_until="domcontentloaded")
    wait_studio_ready(page)
    switch_studio_stage(page, "render")
    assert count_result_images(page) == 0
    assert page.locator("#studioResultCount").inner_text().strip() == "0"


def _assert_invalid_custom_rejected(ctx: E2EContext, label: str, w_str: str, h_str: str) -> None:
    page = ctx.new_page()
    open_files_page(page, ctx)
    open_new_file_dialog(page)
    proj_name = ctx.unique_name(label)
    page.fill("#file-name", proj_name)
    fill_custom_dimensions(page, w_str, h_str)
    page.click("#confirm-file")
    page.wait_for_timeout(300)
    assert "workbench.html" not in page.url, f"Invalid custom size ({w_str}x{h_str}) navigated to workbench!"
    assert page.locator("#file-dialog[open]").count() == 1, f"#file-dialog closed on invalid size ({w_str}x{h_str})"
    err = page.locator("#file-error")
    assert err.is_visible() and err.inner_text().strip() != "", f"Expected #file-error visible for ({w_str}x{h_str})"


@register_test("T2-R3-01", 2, "r3", "Custom 0x0 rejected inline in #file-dialog", ("8881",))
def test_t2_r3_01(ctx: E2EContext) -> None:
    _assert_invalid_custom_rejected(ctx, "t2-r3-01", "0", "0")


@register_test("T2-R3-02", 2, "r3", "Custom 5000x5000 (>4096) rejected inline in #file-dialog", ("8881",))
def test_t2_r3_02(ctx: E2EContext) -> None:
    _assert_invalid_custom_rejected(ctx, "t2-r3-02", "5000", "5000")


@register_test("T2-R3-03", 2, "r3", "Extreme aspect 4000x100 (40:1 > 4:1) rejected inline", ("8881",))
def test_t2_r3_03(ctx: E2EContext) -> None:
    _assert_invalid_custom_rejected(ctx, "t2-r3-03", "4000", "100")


@register_test("T2-R3-04", 2, "r3", "Negative / float / blank custom dimensions rejected inline", ("8881",))
def test_t2_r3_04(ctx: E2EContext) -> None:
    for idx, (ws, hs) in enumerate([("-100", "800"), ("800.5", "600"), ("", "800")]):
        _assert_invalid_custom_rejected(ctx, f"t2-r3-04-{idx}", ws, hs)


@register_test("T2-R3-05", 2, "r3", "Exact min boundary 64x64 accepted and rendered", ("8881",))
def test_t2_r3_05(ctx: E2EContext) -> None:
    page = ctx.new_page()
    create_project_from_files(page, ctx, "t2-r3-05", custom_size=("64", "64"))
    open_sketch_studio_from_workbench(page)
    assert get_canvas_dimensions(page, "#studioCanvas") == (64, 64)
    assert parse_dimensions_text(page.locator("#studioDimensions").inner_text()) == (64, 64)


@register_test("T2-R3-06", 2, "r3", "Exact max boundary 4096x4096 accepted and rendered", ("8881",))
def test_t2_r3_06(ctx: E2EContext) -> None:
    page = ctx.new_page()
    create_project_from_files(page, ctx, "t2-r3-06", custom_size=("4096", "4096"))
    open_sketch_studio_from_workbench(page)
    assert get_canvas_dimensions(page, "#studioCanvas") == (4096, 4096)
    assert parse_dimensions_text(page.locator("#studioDimensions").inner_text()) == (4096, 4096)


@register_test("T2-R3-07", 2, "r3", "Exact 4:1 boundary (2048x512 accepted; 2052x512 rejected)", ("8881",))
def test_t2_r3_07(ctx: E2EContext) -> None:
    _assert_invalid_custom_rejected(ctx, "t2-r3-07-bad", "2052", "512")
    page = ctx.new_page()
    create_project_from_files(page, ctx, "t2-r3-07-ok", custom_size=("2048", "512"))
    open_sketch_studio_from_workbench(page)
    assert get_canvas_dimensions(page, "#studioCanvas") == (2048, 512)


@register_test("T2-R4-01", 2, "r4", "Missing/empty cloud API key falls back automatically to live Qwen", ("8881", "8882", "8188", "qwen"))
def test_t2_r4_01(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx, api_url="https://e2e-mock.invalid/v1", api_key="")
    setup_sketch_with_strokes(page, ctx, "t2-r4-01", strokes=2)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen)

    # No route mock needed or let 8882 reject missing key -> fallback to 8188 Qwen
    _, _, p_idx, _ = ctx.observer.clear_markers()
    prev_res = count_result_images(page)
    page.fill("#finalPrompt", "极简白色塑料壳体")
    page.click("#runFinal")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)

    assert len(ctx.observer.qwen_prompts_since(p_idx)) >= 1, "Expected Qwen fallback on missing API key"
    jobs = [j for j in ctx.observer.all_jobs() if isinstance(j.get("settings"), dict) and j["settings"].get("delivery") == "qwen-fallback"]
    assert jobs and jobs[-1]["settings"].get("fallbackReason")


@register_test("T2-R4-02", 2, "r4", "Cloud HTTP 401/429 and network timeout trigger Qwen fallback without hanging UI", ("8881", "8882", "8188", "qwen"))
def test_t2_r4_02(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t2-r4-02", strokes=2)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen)

    # 1) HTTP 401
    ctx.cloud_mock.set_mode("http_error", status_code=401)
    _, _, p_idx1, _ = ctx.observer.clear_markers()
    prev1 = count_result_images(page)
    page.fill("#finalPrompt", "401 回落测试")
    page.click("#runFinal")
    wait_new_result_image(page, prev1, ctx.timeout_gen)
    assert len(ctx.observer.qwen_prompts_since(p_idx1)) >= 1
    assert page.locator("#runFinal").is_enabled()

    # 2) Network timeout abort
    ctx.cloud_mock.set_mode("timeout")
    _, _, p_idx2, _ = ctx.observer.clear_markers()
    prev2 = count_result_images(page)
    page.fill("#finalPrompt", "超时回落测试")
    page.click("#runFinal")
    wait_new_result_image(page, prev2, ctx.timeout_gen)
    assert len(ctx.observer.qwen_prompts_since(p_idx2)) >= 1
    assert page.locator("#runFinal").is_enabled()


@register_test("T2-R4-03", 2, "r4", "8882 POST /api/image-profiles/render rejects invalid size formats cleanly", ("8881", "8882"))
def test_t2_r4_03(ctx: E2EContext) -> None:
    page = ctx.new_page()
    prof_name = configure_cloud_imageapi_in_admin(page, ctx, api_size="")
    st_list, profiles = http_json(f"{ctx.image_api_url}/api/image-profiles")
    assert st_list == 200
    items = profiles if isinstance(profiles, list) else profiles.get("profiles", profiles.get("items", []))
    matched = [p for p in items if isinstance(p, dict) and p.get("name") == prof_name]
    assert matched
    prof_id = matched[0]["id"]

    for bad_size in ("abc", "1x1", "999999x100", "1024*768"):
        st, resp = http_json(
            f"{ctx.image_api_url}/api/image-profiles/render",
            method="POST",
            json_body={"profileId": prof_id, "prompt": "invalid size test", "size": bad_size},
            timeout=6.0,
        )
        assert 400 <= st < 500, f"Expected 4xx validation error for size={bad_size!r}, got {st}: {resp}"

    st_u, _ = http_json(f"{ctx.image_api_url}/api/usage")
    assert st_u == 200, f"/api/usage unhealthy after invalid size tests: {st_u}"


@register_test("T2-R4-04", 2, "r4", "User #studioCancelRun mid-flight aborts cleanly WITHOUT Qwen fallback", ("8881", "8882", "8188"))
def test_t2_r4_04(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t2-r4-04", strokes=2)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")

    if page.locator("#studioMoreTools").get_attribute("open") is None:
        page.click("#studioMoreSummary")
    page.select_option("#studioKind", "studio")
    page.locator("#studioPrompt").fill("取消中断测试")

    ctx.cloud_mock.set_mode("http_error", status_code=500, delay_sec=3.0)
    _, _, p_idx, _ = ctx.observer.clear_markers()
    page.click("#studioGenerate")
    page.wait_for_selector("#studioCancelRun:not([hidden])", timeout=5000)
    page.click("#studioCancelRun")
    page.wait_for_timeout(1500)

    assert len(ctx.observer.qwen_prompts_since(p_idx)) == 0, (
        "User-cancelled cloud request must NOT trigger Qwen fallback"
    )


@register_test("T2-R4-05", 2, "r4", "Sentinel key never leaks in /api/usage, admin.html, or #flowStatus", ("8881", "8882", "8188", "qwen"))
def test_t2_r4_05(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(
        page, ctx, api_url="https://127.0.0.1:19999/v1", api_key=SENTINEL_SECRET, api_size=""
    )
    setup_sketch_with_strokes(page, ctx, "t2-r4-05", strokes=2)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen)

    # Un-intercepted failed cloud request hitting real 8882 -> Qwen fallback
    prev_res = count_result_images(page)
    page.fill("#finalPrompt", "密钥防泄漏验证")
    page.click("#runFinal")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)

    flow_txt = page.locator("#flowStatus").inner_text()
    assert SENTINEL_SECRET not in flow_txt and "sk-" not in flow_txt, f"Secret leaked in #flowStatus: {flow_txt}"

    st_u, usage_data = http_json(f"{ctx.image_api_url}/api/usage")
    assert st_u == 200
    usage_str = json.dumps(usage_data, ensure_ascii=False)
    for forbidden in (SENTINEL_SECRET, "apiKey", "sk-"):
        assert forbidden not in usage_str, f"Forbidden secret token '{forbidden}' found in /api/usage"

    page.goto(f"{ctx.base_url}/admin.html", wait_until="domcontentloaded")
    page.wait_for_selector("#currentProvider", timeout=8000)
    admin_text = page.locator("main").inner_text()
    assert SENTINEL_SECRET not in admin_text, "Sentinel key leaked in admin.html visible text"


# ===========================================================================
# TIER 3 — Cross-Feature Pairwise Combinations (6 Cases)
# ===========================================================================

@register_test("T3-01", 3, "r1", "R3 + R1 + R2: 9:16 portrait -> sketch -> lineart -> 4-view reference", ("8881", "8188"))
def test_t3_01(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t3-01", ratio="9:16", strokes=2)
    assert get_canvas_dimensions(page, "#studioCanvas") == (576, 1024)

    pre_asset = ctx.observer.latest_asset()
    assert pre_asset is not None
    orig_strokes = copy.deepcopy(pre_asset["layers"][0]["strokes"])

    c_before = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c_before, ctx.timeout_gen)

    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    post_asset = ctx.observer.latest_asset(pre_asset.get("id"))
    assert post_asset is not None
    sketch_layers = [l for l in post_asset["layers"] if not l.get("lineart")]
    assert sketch_layers[0].get("strokes") == orig_strokes
    assert 0 < float(sketch_layers[0].get("opacity", 1)) <= 0.35
    assert not post_asset.get("design") and not post_asset.get("draft")


@register_test("T3-02", 3, "r1", "R3 + R1 Undo + R2: custom 1200x800 -> lineart -> Undo -> stroke -> re-lineart -> 4-view", ("8881", "8188"))
def test_t3_02(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t3-02", custom_size=("1200", "800"), strokes=2)
    assert get_canvas_dimensions(page, "#studioCanvas") == (1200, 800)

    c1 = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)

    page.click("#studioUndo")
    page.wait_for_timeout(300)
    assert layer_items(page).count() == c1
    select_layer_by_index(page, 0)
    assert abs(read_selected_layer_opacity_percent(page) - 100.0) <= 1.0

    draw_strokes_on_canvas(page, "#studioOverlay", stroke_count=1)
    wait_studio_saved(page)
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)

    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)
    jobs = [j for j in ctx.observer.all_jobs() if j.get("kind") == "view" and j.get("referenceOnly") is True]
    assert jobs


@register_test("T3-03", 3, "r3", "R3 + R4: 3:4 portrait -> #runFinal cloud 500 -> Qwen fallback + size payload", ("8881", "8882", "8188", "qwen"))
def test_t3_03(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t3-03", ratio="3:4", strokes=2)
    assert get_canvas_dimensions(page, "#studioCanvas") == (768, 1024)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen)

    ctx.cloud_mock.set_mode("http_error", status_code=500)
    _, _, p_idx, _ = ctx.observer.clear_markers()
    prev_res = count_result_images(page)
    page.fill("#finalPrompt", "竖屏陶瓷瓶影棚渲染")
    page.click("#runFinal")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)

    assert len(ctx.cloud_mock.intercepted) >= 1
    req_body = ctx.cloud_mock.intercepted[-1].get("body") or {}
    if isinstance(req_body, dict) and req_body.get("size"):
        assert SIZE_RE.match(str(req_body["size"])), f"Invalid size sent to cloud: {req_body['size']}"
    assert len(ctx.observer.qwen_prompts_since(p_idx)) >= 1


@register_test("T3-04", 3, "r2", "R1 + R2 + R4: lineart + 4-view -> Render #runFinal excludes referenceOnly from #studioResults", ("8881", "8882", "8188", "qwen"))
def test_t3_04(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t3-04", ratio="4:3", strokes=2)
    c1 = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    assert count_result_images(page) == 0, "4-view outputs must stay excluded from #studioResults"

    run_mold_and_confirm(page, ctx.timeout_gen)
    ctx.cloud_mock.set_mode("http_error", status_code=500)
    prev_res = count_result_images(page)
    page.click("#runFinal")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)
    assert count_result_images(page) == prev_res + 1


@register_test("T3-05", 3, "r4", "R3 + R4 Multi: 16:9 -> studio cloud 200 -> shotScene(false) cloud 500 -> Qwen fallback", ("8881", "8882", "8188", "qwen"))
def test_t3_05(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t3-05", ratio="16:9", strokes=2)
    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen)

    if page.locator("#studioMoreTools").get_attribute("open") is None:
        page.click("#studioMoreSummary")
    page.select_option("#studioKind", "studio")
    page.locator("#studioPrompt").fill("16:9 横屏台灯高品质呈现")

    ctx.cloud_mock.set_mode("success_png")
    prev_res = count_result_images(page)
    page.click("#studioGenerate")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)

    # Now switch to scene board HD shot with cloud 500 -> Qwen fallback
    page.click("#sceneToggle")
    page.wait_for_selector("#studioSceneBoard:not([hidden])", timeout=8000)
    if page.locator("#sceneUseMold").is_visible():
        page.click("#sceneUseMold")
        page.wait_for_timeout(300)
    ctx.cloud_mock.set_mode("http_error", status_code=500)
    _, _, p_idx, _ = ctx.observer.clear_markers()
    page.fill("#sceneDockPrompt", "办公桌面实景")
    page.click("#sceneDockShot")
    page.wait_for_function(
        "() => { const i = document.querySelector('#scenePreviewImage'); return i && !i.hidden && i.complete && i.naturalWidth > 0; }",
        timeout=ctx.timeout_gen * 1000,
    )
    assert len(ctx.observer.qwen_prompts_since(p_idx)) >= 1


@register_test("T3-06", 3, "r3", "R3 Pad + R1: custom 800x600 -> #emptyPad (#padCanvas) -> studio -> lineart", ("8881", "8188"))
def test_t3_06(ctx: E2EContext) -> None:
    page = ctx.new_page()
    setup_sketch_with_strokes(page, ctx, "t3-06", custom_size=("800", "600"), use_pad=True, strokes=2)
    assert get_canvas_dimensions(page, "#studioCanvas") == (800, 600)
    c1 = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)

    orig_idx = find_layer_index_by_text(page, "整理线稿", negate=True)
    select_layer_by_index(page, orig_idx)
    assert 0 < read_selected_layer_opacity_percent(page) <= 35


# ===========================================================================
# TIER 4 — Real-World Application Scenarios (5 Cases)
# ===========================================================================

@register_test("T4-01", 4, "r4", "Smart Desk Lamp (16:9) full E2E journey with cloud 200 + /api/usage", ("8881", "8882", "8188"))
def test_t4_01(ctx: E2EContext) -> None:
    with EphemeralOpenAIMockServer() as mock_srv:
        page = ctx.new_page()
        st0, u0 = http_json(f"{ctx.image_api_url}/api/usage")
        assert st0 == 200
        base_usage_cnt = len(extract_usage_entries(u0))

        configure_cloud_imageapi_in_admin(page, ctx, api_url=mock_srv.base_url, api_key="e2e-lamp-key", api_size="")
        setup_sketch_with_strokes(page, ctx, "t4-01-lamp", ratio="16:9", strokes=3)
        assert get_canvas_dimensions(page, "#studioCanvas") == (1024, 576)

        c1 = layer_items(page).count()
        page.click("#studioToLineart")
        wait_for_lineart_completion(page, c1, ctx.timeout_gen)

        page.click("#studioSketchMultiview")
        wait_for_multiview_completion(page, ctx.timeout_gen)

        switch_studio_stage(page, "refine")
        assert page.locator("#shapeParts li").count() == 0
        page.click("#railRender")
        page.wait_for_url(re.compile(r"image-studio\.html"), timeout=15000)
        wait_studio_ready(page)

        configure_studio_connection_imageapi(page)
        switch_studio_stage(page, "render")
        assert count_result_images(page) == 0
        run_mold_and_confirm(page, ctx.timeout_gen, material="阳极氧化铝与暖白灯罩")

        ctx.cloud_mock.set_mode("success_png")
        prev_res = count_result_images(page)
        page.fill("#finalPrompt", "智能护眼台灯，拉丝铝灯臂，暖白哑光底座")
        page.click("#runFinal")
        wait_new_result_image(page, prev_res, ctx.timeout_gen)

        # Also verify 8882 /api/usage remains accessible
        st1, _u1 = http_json(f"{ctx.image_api_url}/api/usage")
        assert st1 == 200 and base_usage_cnt >= 0


@register_test("T4-02", 4, "r4", "Ceramic Perfume Bottle (3:4) Undo + re-lineart + 4-view + Qwen fallback", ("8881", "8882", "8188", "qwen"))
def test_t4_02(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t4-02-bottle", ratio="3:4", strokes=2)
    assert get_canvas_dimensions(page, "#studioCanvas") == (768, 1024)

    c1 = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)
    page.click("#studioUndo")
    page.wait_for_timeout(300)
    draw_strokes_on_canvas(page, "#studioOverlay", stroke_count=1)
    wait_studio_saved(page)
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)

    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen, material="釉面陶瓷瓶身与黄铜瓶盖")

    ctx.cloud_mock.set_mode("http_error", status_code=500)
    _, _, p_idx, _ = ctx.observer.clear_markers()
    prev_res = count_result_images(page)
    page.fill("#finalPrompt", "3:4 竖构图极简陶瓷香水瓶，柔和侧逆光")
    page.click("#runFinal")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)
    assert len(ctx.observer.qwen_prompts_since(p_idx)) >= 1


@register_test("T4-03", 4, "r4", "Minimalist Speaker (1:1) via #emptyPad + lineart + 4-view + studio Qwen fallback", ("8881", "8882", "8188", "qwen"))
def test_t4_03(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t4-03-speaker", ratio="1:1", use_pad=True, strokes=2)
    assert get_canvas_dimensions(page, "#studioCanvas") == (1024, 1024)

    c1 = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    assert count_result_images(page) == 0

    if page.locator("#studioMoreTools").get_attribute("open") is None:
        page.click("#studioMoreSummary")
    page.select_option("#studioKind", "studio")
    page.locator("#studioPrompt").fill("极简方正桌面音箱，编织声学网布，哑光铝框")

    ctx.cloud_mock.set_mode("http_error", status_code=500)
    _, _, p_idx, _ = ctx.observer.clear_markers()
    prev_res = count_result_images(page)
    page.click("#studioGenerate")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)
    assert len(ctx.observer.qwen_prompts_since(p_idx)) >= 1


@register_test("T4-04", 4, "r4", "Handheld Gaming Console (9:16) + lineart + 4-view + shotScene(false) Qwen fallback", ("8881", "8882", "8188", "qwen"))
def test_t4_04(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t4-04-handheld", ratio="9:16", strokes=3)
    assert get_canvas_dimensions(page, "#studioCanvas") == (576, 1024)

    c1 = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen)

    page.click("#sceneToggle")
    page.wait_for_selector("#studioSceneBoard:not([hidden])", timeout=8000)
    if page.locator("#sceneUseMold").is_visible():
        page.click("#sceneUseMold")
        page.wait_for_timeout(300)

    ctx.cloud_mock.set_mode("http_error", status_code=500)
    _, _, p_idx, _ = ctx.observer.clear_markers()
    page.fill("#sceneDockPrompt", "掌上游戏机放在浅灰桌面，自然散射光")
    page.click("#sceneDockShot")
    page.wait_for_function(
        "() => { const i = document.querySelector('#scenePreviewImage'); return i && !i.hidden && i.complete && i.naturalWidth > 0; }",
        timeout=ctx.timeout_gen * 1000,
    )
    assert len(ctx.observer.qwen_prompts_since(p_idx)) >= 1


@register_test("T4-05", 4, "r4", "Modular Desk Organizer (default 4:3) + #moldMaterial + Qwen fallback + reload", ("8881", "8882", "8188", "qwen"))
def test_t4_05(ctx: E2EContext) -> None:
    page = ctx.new_page()
    configure_cloud_imageapi_in_admin(page, ctx)
    setup_sketch_with_strokes(page, ctx, "t4-05-organizer", ratio="4:3", strokes=3)
    assert get_canvas_dimensions(page, "#studioCanvas") == (1024, 768)

    c1 = layer_items(page).count()
    page.click("#studioToLineart")
    wait_for_lineart_completion(page, c1, ctx.timeout_gen)
    page.click("#studioSketchMultiview")
    wait_for_multiview_completion(page, ctx.timeout_gen)

    configure_studio_connection_imageapi(page)
    switch_studio_stage(page, "render")
    run_mold_and_confirm(page, ctx.timeout_gen, material="哑光铝合金")

    ctx.cloud_mock.set_mode("http_error", status_code=500)
    _, _, p_idx, _ = ctx.observer.clear_markers()
    prev_res = count_result_images(page)
    page.fill("#finalPrompt", "模块化桌面收纳盒，哑光铝合金与胡桃木隔板")
    page.click("#runFinal")
    wait_new_result_image(page, prev_res, ctx.timeout_gen)
    assert len(ctx.observer.qwen_prompts_since(p_idx)) >= 1

    # Reload and verify persistence
    page.reload(wait_until="domcontentloaded")
    wait_studio_ready(page)
    assert get_canvas_dimensions(page, "#studioCanvas") == (1024, 768)
    assert "整理线稿" in layer_items(page).first.inner_text()
    switch_studio_stage(page, "render")
    assert count_result_images(page) >= 1


# ---------------------------------------------------------------------------
# Selection, Dry-Run, Listing & Execution
# ---------------------------------------------------------------------------

def filter_tests(tier: str, feature: str, test_id_pattern: Optional[str]) -> list[TestSpec]:
    selected: list[TestSpec] = []
    for spec in REGISTRY:
        if tier != "all" and str(spec.tier) != str(tier):
            continue
        if feature != "all" and spec.feature.lower() != feature.lower():
            continue
        if test_id_pattern:
            pat = test_id_pattern.strip()
            if not (fnmatch.fnmatch(spec.id.lower(), pat.lower()) or pat.lower() in spec.id.lower()):
                continue
        selected.append(spec)
    return selected


def check_playwright_installation() -> tuple[bool, str]:
    try:
        from playwright.sync_api import sync_playwright  # noqa: F401
    except Exception as exc:
        return False, f"Failed to import playwright.sync_api: {exc}"

    local_app = os.environ.get("LOCALAPPDATA", "")
    pw_root = os.environ.get("PLAYWRIGHT_BROWSERS_PATH") or (
        os.path.join(local_app, "ms-playwright") if local_app else ""
    )
    if pw_root and os.path.isdir(pw_root):
        exes = glob.glob(os.path.join(pw_root, "chromium-*", "chrome-win*", "chrome.exe"))
        if exes:
            return True, f"playwright.sync_api ok; chromium executable found: {exes[0]}"
        dirs = glob.glob(os.path.join(pw_root, "chromium*"))
        if dirs:
            return True, f"playwright.sync_api ok; browser dir found: {dirs[0]}"
    return True, "playwright.sync_api imported (browser path check skipped/custom)"


def validate_registry_completeness() -> dict[str, Any]:
    ids = [t.id for t in REGISTRY]
    assert len(ids) == len(set(ids)), "Duplicate test IDs in REGISTRY!"
    t1 = [t for t in REGISTRY if t.tier == 1]
    t2 = [t for t in REGISTRY if t.tier == 2]
    t3 = [t for t in REGISTRY if t.tier == 3]
    t4 = [t for t in REGISTRY if t.tier == 4]
    t1_by_f = {f: len([t for t in t1 if t.feature == f]) for f in ("r1", "r2", "r3", "r4")}
    t2_by_f = {f: len([t for t in t2 if t.feature == f]) for f in ("r1", "r2", "r3", "r4")}

    assert len(t1) >= 23, f"Tier 1 must have >=23 cases, got {len(t1)}"
    assert len(t2) >= 22, f"Tier 2 must have >=22 cases, got {len(t2)}"
    assert len(t3) >= 6, f"Tier 3 must have >=6 cases, got {len(t3)}"
    assert len(t4) >= 5, f"Tier 4 must have >=5 cases, got {len(t4)}"
    for f, cnt in t1_by_f.items():
        assert cnt >= 5, f"Tier 1 feature {f} must have >=5 cases, got {cnt}"
    for f, cnt in t2_by_f.items():
        assert cnt >= 5, f"Tier 2 feature {f} must have >=5 cases, got {cnt}"
    for t in REGISTRY:
        assert callable(t.fn), f"Test {t.id} fn is not callable"

    return {
        "total": len(REGISTRY),
        "tier1": len(t1),
        "tier1_by_feature": t1_by_f,
        "tier2": len(t2),
        "tier2_by_feature": t2_by_f,
        "tier3": len(t3),
        "tier4": len(t4),
    }


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="物映平台 P6 + P10 4-Tier Opaque-Box Playwright E2E Suite (56 cases)"
    )
    p.add_argument("--base-url", default=DEFAULT_BASE_URL, help=f"Workspace server URL (default: {DEFAULT_BASE_URL})")
    p.add_argument("--image-api-url", default=DEFAULT_IMAGE_API_URL, help=f"Image/Cloud proxy URL (default: {DEFAULT_IMAGE_API_URL})")
    p.add_argument("--comfy-url", default=DEFAULT_COMFY_URL, help=f"ComfyUI server URL (default: {DEFAULT_COMFY_URL})")
    p.add_argument("--tier", choices=["all", "1", "2", "3", "4"], default="all", help="Run specific tier or all")
    p.add_argument("--feature", choices=["all", "r1", "r2", "r3", "r4"], default="all", help="Filter by feature area")
    p.add_argument("--test-id", default=None, help="Optional fnmatch/substring filter on test ID (e.g. T1-R3-*)")
    p.add_argument("--headless", action=argparse.BooleanOptionalAction, default=True, help="Run Chromium headless (default: True)")
    p.add_argument("--headed", action="store_true", help="Alias for --no-headless")
    p.add_argument("--json-out", default=None, help="Write machine-readable JSON report to PATH")
    p.add_argument("--list", action="store_true", help="List selected test cases and exit 0")
    p.add_argument("--dry-run", action="store_true", help="Validate CLI, 56-case registry, and Playwright without contacting servers")
    p.add_argument("--timeout-gen", type=int, default=120, help="Generation timeout in seconds (default: 120)")
    p.add_argument("--keep-artifacts", action="store_true", help="Skip cleanup of [E2E-P6P10] test artifacts")
    return p


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    if args.headed:
        args.headless = False

    selected = filter_tests(args.tier, args.feature, args.test_id)

    if args.list:
        print(f"Registered E2E tests ({len(selected)}/{len(REGISTRY)} selected):")
        for spec in selected:
            svcs = ",".join(spec.required_services)
            print(f"  {spec.id:<10} [Tier {spec.tier} | {spec.feature.upper()}] ({svcs:<19}) {spec.name}")
        return 0

    if args.dry_run:
        summary = validate_registry_completeness()
        pw_ok, pw_msg = check_playwright_installation()
        print("DRY-RUN VALIDATION PASSED" if pw_ok else "DRY-RUN VALIDATION FAILED")
        print(f"  Registry summary : {json.dumps(summary, ensure_ascii=False)}")
        print(f"  Selected filter  : {len(selected)} tests (tier={args.tier}, feature={args.feature}, test_id={args.test_id})")
        print(f"  Playwright check : {pw_msg}")
        print(f"  Headless setting : {args.headless}")
        if args.json_out:
            out_path = Path(args.json_out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(
                json.dumps({"dry_run": True, "ok": pw_ok, "registry": summary, "selected": [s.id for s in selected]}, indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
        return 0 if pw_ok else 1

    if not selected:
        print("No tests matched the given --tier / --feature / --test-id filters.", file=sys.stderr)
        return 1

    needed_services: set[str] = set()
    for spec in selected:
        needed_services.update(spec.required_services)

    preflight = run_preflight(args.base_url, args.image_api_url, args.comfy_url, needed_services)
    if not preflight.ok:
        print("PRE-FLIGHT HEALTH GATE FAILED (exit code 2):", file=sys.stderr)
        for err in preflight.errors:
            print(f"  - {err}", file=sys.stderr)
        if args.json_out:
            out_path = Path(args.json_out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(
                json.dumps({"ok": False, "exit_code": 2, "preflight": preflight.checks, "errors": preflight.errors}, indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
        return 2

    from playwright.sync_api import sync_playwright

    run_id = uuid.uuid4().hex[:8]
    results: list[dict[str, Any]] = []
    passed = 0
    failed = 0
    t_start = time.time()

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=args.headless, timeout=30000)
        try:
            for spec in selected:
                t0 = time.time()
                ctx = E2EContext(
                    browser=browser,
                    base_url=args.base_url,
                    image_api_url=args.image_api_url,
                    comfy_url=args.comfy_url,
                    run_id=f"{run_id}-{spec.id.lower()}",
                    timeout_gen=args.timeout_gen,
                    keep_artifacts=args.keep_artifacts,
                )
                status = "PASS"
                err_msg = ""
                try:
                    spec.fn(ctx)
                    if ctx.observer.page_errors:
                        raise AssertionError(f"Uncaught pageerror(s): {ctx.observer.page_errors}")
                except Exception as exc:
                    status = "FAIL"
                    err_msg = f"{exc}\n{traceback.format_exc()}"
                finally:
                    ctx.cleanup()

                dur = round(time.time() - t0, 2)
                if status == "PASS":
                    passed += 1
                    print(f"[PASS] {spec.id} ({dur}s) - {spec.name}")
                else:
                    failed += 1
                    print(f"[FAIL] {spec.id} ({dur}s) - {spec.name}\n{err_msg}", file=sys.stderr)

                results.append({
                    "id": spec.id,
                    "tier": spec.tier,
                    "feature": spec.feature,
                    "name": spec.name,
                    "status": status,
                    "duration_sec": dur,
                    "error": err_msg or None,
                })
        finally:
            browser.close()

    total_dur = round(time.time() - t_start, 2)
    by_tier = {
        str(tr): {
            "total": len([r for r in results if r["tier"] == tr]),
            "passed": len([r for r in results if r["tier"] == tr and r["status"] == "PASS"]),
            "failed": len([r for r in results if r["tier"] == tr and r["status"] == "FAIL"]),
        }
        for tr in (1, 2, 3, 4)
        if any(r["tier"] == tr for r in results)
    }
    print(f"\nSummary: {passed}/{len(results)} passed, {failed} failed in {total_dur}s")
    print(f"By Tier: {json.dumps(by_tier, ensure_ascii=False)}")

    if args.json_out:
        out_path = Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(
            json.dumps(
                {
                    "ok": failed == 0,
                    "run_id": run_id,
                    "passed": passed,
                    "failed": failed,
                    "total": len(results),
                    "duration_sec": total_dur,
                    "by_tier": by_tier,
                    "results": results,
                },
                indent=2,
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
