"""Acceptance tests for the Quick Ask backend contract."""

from __future__ import annotations

import base64
import contextlib
import http.client
import http.server
import json
import os
import re
import socket
import stat
import sys
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import quickask
import server


QUICK_ASK_SYSTEM = (
    'You are Pipkin Quick Ask. The user selected part of their screen and attached it as an image. Answer in the '
    "user's language, in Markdown that reads well in a small card. For a problem, work it out first as a short "
    'numbered list: each item starts with a bold step name, then its working in a line or two. Then end with one '
    'line that starts with **Answer:** and gives the result. For anything else, answer directly in a few '
    'sentences or a short list. Keep short expressions inline with $…$ (no spaces just inside the dollars); use '
    '$$…$$ only for a key equation, and keep it short. No headings, introduction or closing summary. When asked '
    'for text, reproduce it exactly. If something is unreadable, say so instead of guessing.'
)
DEFAULT_QUESTION = (
    "What is this? Explain it briefly. If it is a problem or question, solve it."
)

VALID_JPEG_BYTES = b"\xff\xd8\xff\xe0" + b"\x00" * 64
VALID_THUMB_BYTES = b"\xff\xd8\xff\xe0" + b"\x11" * 32
VALID_JPEG_B64 = base64.b64encode(VALID_JPEG_BYTES).decode("ascii")
VALID_THUMB_B64 = base64.b64encode(VALID_THUMB_BYTES).decode("ascii")
PNG_B64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32).decode("ascii")


class _RunningModel(str):
    """Represents a running model entry compatible with both str and dict consumers."""

    def __new__(cls, name: str):
        return super().__new__(cls, name)

    def get(self, key: str, default=None):
        if key in ("name", "model"):
            return str(self)
        return default

    def __getitem__(self, key):
        if isinstance(key, str):
            if key in ("name", "model"):
                return str(self)
            raise KeyError(key)
        return super().__getitem__(key)


class FakeOllamaConn:
    """Fake HTTP connection returned by server.ollama_request."""

    def __init__(self, on_close=None):
        self.closed = False
        self._on_close = on_close
        self.sock = MagicMock()
        self.sock.close.side_effect = self._trigger_close
        self.sock.shutdown.side_effect = lambda *a, **kw: self._trigger_close()

    def _trigger_close(self):
        if not self.closed:
            self.closed = True
            if self._on_close is not None:
                self._on_close()

    def close(self):
        self._trigger_close()


class FakeOllamaResponse:
    """Fake streaming NDJSON HTTPResponse returned by server.ollama_request."""

    def __init__(self, lines=None, status: int = 200, line_iter=None, on_close=None):
        self.status = status
        self.closed = False
        self._lines = list(lines or [])
        self._line_iter = line_iter
        self._on_close = on_close
        self._iter = None

    def _get_iter(self):
        if self._iter is None:
            if self._line_iter is not None:
                self._iter = iter(self._line_iter())
            else:
                self._iter = iter(self._lines)
        return self._iter

    def __iter__(self):
        return self._get_iter()

    def readline(self) -> bytes:
        try:
            return next(self._get_iter())
        except StopIteration:
            return b""

    def read(self) -> bytes:
        return b"".join(self._get_iter())

    def close(self):
        if not self.closed:
            self.closed = True
            if self._on_close is not None:
                self._on_close()


def ndjson_packet(obj: dict) -> bytes:
    return (json.dumps(obj) + "\n").encode("utf-8")


def assistant_delta(content: str = "", thinking: str = "") -> bytes:
    msg = {"role": "assistant", "content": content}
    if thinking:
        msg["thinking"] = thinking
    return ndjson_packet({"message": msg, "done": False})


def assistant_done(prompt_eval_count: int = 120, eval_count: int = 45) -> bytes:
    return ndjson_packet(
        {
            "message": {"role": "assistant", "content": ""},
            "done": True,
            "prompt_eval_count": prompt_eval_count,
            "eval_count": eval_count,
        }
    )


def parse_ndjson(raw: bytes) -> list[dict]:
    return [json.loads(ln) for ln in raw.decode("utf-8").splitlines() if ln.strip()]


def wait_until(predicate, timeout: float = 3.0, interval: float = 0.01) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return bool(predicate())


def _detect_offline_behavior(fn):
    """Safely detect whether a server Ollama helper returns None or raises when offline."""
    with (
        patch.object(
            server, "ollama_request", side_effect=ConnectionRefusedError("offline")
        ),
        patch(
            "http.client.HTTPConnection", side_effect=ConnectionRefusedError("offline")
        ),
        patch(
            "socket.create_connection", side_effect=ConnectionRefusedError("offline")
        ),
    ):
        try:
            result = fn()
        except Exception as exc:
            return ("raises", type(exc))
        return ("returns", result)


class _QuickAskTestCase(unittest.TestCase):
    """Base test case running an isolated local server with patched test seams."""

    _installed_offline_mode = None
    _running_offline_mode = None

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        if cls._installed_offline_mode is None:
            cls._installed_offline_mode = _detect_offline_behavior(
                server.installed_models
            )
        if cls._running_offline_mode is None:
            cls._running_offline_mode = _detect_offline_behavior(
                server.running_models
            )

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)
        self.root = self.tmp_path / "quickask"
        self.settings_file = self.tmp_path / "settings.json"
        self._digest_ns = uuid.uuid4().hex[:8]

        # Default fake Ollama state
        self.ollama_offline = False
        self.installed: list[dict] = [
            self._make_model("qwen3-vl:4b", 3_300_000_000),
            self._make_model("llava:7b", 4_700_000_000),
            self._make_model("qwen3-vl:8b", 6_100_000_000),
            self._make_model("llama3.2:3b", 2_000_000_000),
        ]
        self.capabilities: dict[str, set[str]] = {
            "qwen3-vl:4b": {"completion", "vision"},
            "llava:7b": {"completion", "vision"},
            "qwen3-vl:8b": {"completion", "vision", "thinking"},
            "llama3.2:3b": {"completion"},
        }
        self.capabilities_calls: list[str] = []
        self.running: list[str] = []
        self.pressure: str = "normal"
        self.residency_calls: list[tuple] = []
        self.residency_result: bool = True
        self.auto_mark_running: bool = True
        self.chat_requests: list[dict] = []
        self.chat_handler = self._default_chat_handler

        # Save and isolate BrowserSessions mutable state
        self._orig_loaded_key = getattr(server.SESSIONS, "loaded_key", None)
        self._orig_holds = getattr(server.SESSIONS, "holds", 0)
        self._orig_tabs = getattr(server.SESSIONS, "tabs", 0)
        server.SESSIONS.loaded_key = None
        server.SESSIONS.holds = 0
        server.SESSIONS.tabs = 0

        self._stack = contextlib.ExitStack()
        self._stack.enter_context(
            patch.object(server, "SETTINGS_FILE", self.settings_file)
        )
        self._stack.enter_context(
            patch.object(server, "QUICK_ASK_STORE", quickask.Store(self.root))
        )
        self._stack.enter_context(
            patch.object(
                server, "installed_models", side_effect=self._fake_installed_models
            )
        )
        self._stack.enter_context(
            patch.object(
                server, "model_capabilities", side_effect=self._fake_model_capabilities
            )
        )
        self._stack.enter_context(
            patch.object(
                server, "running_models", side_effect=self._fake_running_models
            )
        )
        self._stack.enter_context(
            patch.object(
                server, "memory_pressure", side_effect=self._fake_memory_pressure
            )
        )
        self._stack.enter_context(
            patch.object(server, "set_residency", side_effect=self._fake_set_residency)
        )
        self._stack.enter_context(
            patch.object(
                server, "ollama_request", side_effect=self._fake_ollama_request
            )
        )
        self._stack.enter_context(
            patch.object(
                server, "token_usage", return_value={"input": 0, "output": 0}
            )
        )
        self._stack.enter_context(
            patch.object(server, "QUICK_ASK", server.new_quick_ask_residency())
        )

        self.httpd = http.server.ThreadingHTTPServer(
            ("127.0.0.1", 0), server.ChatHandler
        )
        self.port = self.httpd.server_address[1]
        self._server_thread = threading.Thread(
            target=self.httpd.serve_forever, daemon=True
        )
        self._server_thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self._server_thread.join(timeout=5)
        server.SESSIONS.loaded_key = self._orig_loaded_key
        server.SESSIONS.holds = self._orig_holds
        server.SESSIONS.tabs = self._orig_tabs
        self._stack.close()
        self._tmp.cleanup()

    def _make_model(
        self, name: str, size: int | None = 3_000_000_000, digest: str | None = None, **extra
    ) -> dict:
        entry = {
            "name": name,
            "model": name,
            "digest": digest or f"sha256:{self._digest_ns}-{name}",
        }
        if size is not None:
            entry["size"] = size
        entry.update(extra)
        return entry

    def _fake_installed_models(self):
        if self.ollama_offline:
            mode, value = self._installed_offline_mode
            if mode == "raises":
                raise value("Ollama offline")
            return value
        return [dict(m) for m in self.installed]

    def _fake_model_capabilities(self, model: str):
        self.capabilities_calls.append(model)
        return set(self.capabilities.get(model, set()))

    def _fake_running_models(self):
        if self.ollama_offline:
            mode, value = self._running_offline_mode
            if mode == "raises":
                raise value("Ollama offline")
            return value
        return [_RunningModel(m) for m in self.running]

    def _fake_memory_pressure(self):
        return self.pressure

    def _fake_set_residency(self, keep_alive, model=None, num_ctx=None, *args, **kwargs):
        self.residency_calls.append((keep_alive, model, num_ctx))
        if keep_alive == 0 and self.residency_result and model is not None:
            self.running = [m for m in self.running if m.lower() != model.lower()]
        return self.residency_result

    def _default_chat_handler(self, payload: dict):
        lines = [
            assistant_delta("The answer is "),
            assistant_delta("**42**."),
            assistant_done(prompt_eval_count=100, eval_count=12),
        ]
        return FakeOllamaConn(), FakeOllamaResponse(lines=lines, status=200)

    def _fake_ollama_request(self, method, path, body=None, timeout=None, **kwargs):
        if self.ollama_offline:
            raise ConnectionRefusedError("Ollama offline")
        if isinstance(body, (bytes, bytearray)):
            parsed = json.loads(body.decode("utf-8"))
        elif isinstance(body, str):
            parsed = json.loads(body)
        else:
            parsed = body
        self.chat_requests.append(
            {
                "method": method,
                "path": path,
                "body": parsed,
                "timeout": timeout,
                "kwargs": dict(kwargs),
            }
        )
        conn, resp = self.chat_handler(parsed)
        if (
            self.auto_mark_running
            and resp.status == 200
            and isinstance(parsed, dict)
            and parsed.get("model")
        ):
            model = parsed["model"]
            if not any(m.lower() == model.lower() for m in self.running):
                self.running.append(model)
        return conn, resp

    # --- HTTP helpers ---

    def _origin(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def get(self, path: str, headers: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request("GET", path, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, dict(resp.getheaders()), raw
        finally:
            conn.close()

    def get_json(self, path: str, headers: dict | None = None):
        status, hdrs, raw = self.get(path, headers=headers)
        return status, hdrs, json.loads(raw.decode("utf-8"))

    def post_raw(
        self,
        path: str,
        raw_body: bytes,
        headers: dict | None = None,
        include_default_headers: bool = True,
    ):
        hdrs = {}
        if include_default_headers:
            hdrs["Content-Type"] = "application/json"
            hdrs["Origin"] = self._origin()
        if headers:
            hdrs.update(headers)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request("POST", path, body=raw_body, headers=hdrs)
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, dict(resp.getheaders()), raw
        finally:
            conn.close()

    def post_json(self, path: str, payload: dict | list | None = None, headers: dict | None = None):
        body = json.dumps({} if payload is None else payload).encode("utf-8")
        status, hdrs, raw = self.post_raw(path, body, headers=headers)
        parsed = json.loads(raw.decode("utf-8")) if raw else None
        return status, hdrs, parsed

    def post_ndjson(self, path: str, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        status, hdrs, raw = self.post_raw(path, body)
        if status == 200:
            return status, hdrs, parse_ndjson(raw)
        return status, hdrs, json.loads(raw.decode("utf-8"))

    def create_thread(self, model: str = "qwen3-vl:4b", width: int = 640, height: int = 420) -> dict:
        status, _, body = self.post_json(
            "/api/quickask",
            {
                "image": VALID_JPEG_B64,
                "thumbnail": VALID_THUMB_B64,
                "width": width,
                "height": height,
                "model": model,
            },
        )
        self.assertEqual(status, 200, f"create_thread failed: {body}")
        return body

    def read_settings(self) -> dict:
        if not self.settings_file.exists():
            return {}
        return json.loads(self.settings_file.read_text(encoding="utf-8"))

    def assertError(self, status: int, body: dict, expected_status: int, expected_code: str | None = None):
        self.assertEqual(status, expected_status, f"Expected {expected_status}, got {status}: {body}")
        self.assertIsInstance(body, dict)
        self.assertIsInstance(body.get("error"), str)
        self.assertTrue(body["error"].strip(), "Error message should be non-empty")
        self.assertIsInstance(body.get("code"), str)
        self.assertTrue(body["code"].strip(), "Error code should be non-empty")
        if expected_code is not None:
            self.assertEqual(body["code"], expected_code, f"Unexpected error code in {body}")


class TestModelsEndpoint(_QuickAskTestCase):
    """AC 1: GET /api/quickask/models."""

    def test_lists_only_local_vision_models_sorted_with_thinking_and_default(self):
        self.installed = [
            self._make_model("qwen3-vl:8b", 6_100_000_000),
            self._make_model("llava:7b", 4_700_000_000),
            self._make_model("qwen3-vl:4b", 3_300_000_000),
            self._make_model("llama3.2:3b", 2_000_000_000),  # non-vision
            self._make_model("vision:cloud", 1_000_000_000),  # :cloud
            self._make_model("remote-m:4b", 1_000_000_000, remote_model="x"),
            self._make_model("remote-h:4b", 1_000_000_000, remote_host="https://example.com"),
            self._make_model("nosize:4b", size=None),  # missing size
            self._make_model("zerosize:4b", size=0),  # zero size
        ]
        for m in ("vision:cloud", "remote-m:4b", "remote-h:4b", "nosize:4b", "zerosize:4b"):
            self.capabilities[m] = {"completion", "vision"}

        status, _, body = self.get_json("/api/quickask/models")
        self.assertEqual(status, 200)
        self.assertEqual(body["ollama"], "ready")
        self.assertEqual(
            body["models"],
            [
                {"name": "llava:7b", "size": 4_700_000_000, "thinking": False},
                {"name": "qwen3-vl:4b", "size": 3_300_000_000, "thinking": False},
                {"name": "qwen3-vl:8b", "size": 6_100_000_000, "thinking": True},
            ],
        )
        self.assertEqual(body["default"], "qwen3-vl:4b")
        self.assertFalse(body["think"])

    def test_default_priority_saved_then_qwen3_then_first_then_null(self):
        # 1. Saved quick_ask_model wins if still installed and vision
        self.settings_file.write_text(
            json.dumps({"quick_ask_model": "llava:7b", "quick_ask_think": True}),
            encoding="utf-8",
        )
        _, _, body = self.get_json("/api/quickask/models")
        self.assertEqual(body["default"], "llava:7b")
        self.assertTrue(body["think"])

        # 2. Saved model gone -> falls back to qwen3-vl:4b
        self.settings_file.write_text(
            json.dumps({"quick_ask_model": "deleted-vl:1b", "quick_ask_think": False}),
            encoding="utf-8",
        )
        _, _, body = self.get_json("/api/quickask/models")
        self.assertEqual(body["default"], "qwen3-vl:4b")

        # 3. qwen3-vl:4b absent -> falls back to first alphabetically
        self.installed = [
            self._make_model("z-vl:1b", 2_000_000_000),
            self._make_model("a-vl:1b", 2_000_000_000),
        ]
        self.capabilities["z-vl:1b"] = {"vision"}
        self.capabilities["a-vl:1b"] = {"vision"}
        _, _, body = self.get_json("/api/quickask/models")
        self.assertEqual(body["default"], "a-vl:1b")

        # 4. No vision models -> default is null
        self.installed = [self._make_model("llama3.2:3b", 2_000_000_000)]
        _, _, body = self.get_json("/api/quickask/models")
        self.assertEqual(body["ollama"], "ready")
        self.assertEqual(body["models"], [])
        self.assertIsNone(body["default"])

    def test_capabilities_cached_by_name_and_digest(self):
        self.installed = [self._make_model("qwen3-vl:4b", 3_300_000_000, digest=f"d1-{self._digest_ns}")]
        self.capabilities["qwen3-vl:4b"] = {"vision"}

        _, _, first = self.get_json("/api/quickask/models")
        self.assertFalse(first["models"][0]["thinking"])
        first_calls = self.capabilities_calls.count("qwen3-vl:4b")
        self.assertEqual(first_calls, 1)

        # Same (name, digest) -> served from cache
        _, _, second = self.get_json("/api/quickask/models")
        self.assertFalse(second["models"][0]["thinking"])
        self.assertEqual(self.capabilities_calls.count("qwen3-vl:4b"), 1)

        # Digest changes -> re-queried and updated
        self.installed = [self._make_model("qwen3-vl:4b", 3_300_000_000, digest=f"d2-{self._digest_ns}")]
        self.capabilities["qwen3-vl:4b"] = {"vision", "thinking"}
        _, _, third = self.get_json("/api/quickask/models")
        self.assertTrue(third["models"][0]["thinking"])
        self.assertEqual(self.capabilities_calls.count("qwen3-vl:4b"), 2)

    def test_ollama_offline_returns_200_offline_payload(self):
        self.ollama_offline = True
        status, _, body = self.get_json("/api/quickask/models")
        self.assertEqual(status, 200)
        self.assertEqual(
            body,
            {"ollama": "offline", "models": [], "default": None, "think": False},
        )


class TestCreateAndStorage(_QuickAskTestCase):
    """AC 2: POST /api/quickask validation, file creation, and permissions."""

    def test_valid_capture_writes_files_and_owner_only_permissions(self):
        before_ms = int(time.time() * 1000) - 5000
        created = self.create_thread(model="qwen3-vl:4b", width=640, height=420)
        after_ms = int(time.time() * 1000) + 5000

        tid = created["id"]
        self.assertRegex(tid, r"^[0-9a-f]{32}$")
        thread = created["thread"]
        self.assertEqual(thread["id"], tid)
        self.assertEqual(thread["title"], "Quick Ask")
        self.assertEqual(thread["model"], "qwen3-vl:4b")
        self.assertEqual(thread["width"], 640)
        self.assertEqual(thread["height"], 420)
        self.assertEqual(thread["messages"], [])
        self.assertIsInstance(thread["created"], int)
        self.assertIsInstance(thread["updated"], int)
        self.assertGreaterEqual(thread["created"], before_ms)
        self.assertLessEqual(thread["updated"], after_ms)
        self.assertNotIn("image", thread)
        self.assertNotIn("thumbnail", thread)

        tdir = self.root / tid
        img_path = tdir / "image.jpg"
        thumb_path = tdir / "thumb.jpg"
        meta_path = tdir / "thread.json"
        self.assertTrue(img_path.is_file())
        self.assertTrue(thumb_path.is_file())
        self.assertTrue(meta_path.is_file())
        self.assertEqual(img_path.read_bytes(), VALID_JPEG_BYTES)
        self.assertEqual(thumb_path.read_bytes(), VALID_THUMB_BYTES)
        self.assertEqual(json.loads(meta_path.read_text(encoding="utf-8")), thread)

        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(self.root.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(tdir.stat().st_mode), 0o700)
            for p in (img_path, thumb_path, meta_path):
                self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600, f"Wrong mode on {p.name}")

    def test_valid_boundary_dimensions_and_model_length(self):
        model_200 = "m" * 200
        created = self.create_thread(model=model_200, width=1, height=20000)
        self.assertEqual(created["thread"]["width"], 1)
        self.assertEqual(created["thread"]["height"], 20000)
        self.assertEqual(created["thread"]["model"], model_200)

    def test_rejects_invalid_images_and_thumbnails(self):
        almost_jpeg = base64.b64encode(b"\xff\xd8\x00" + b"\x00" * 32).decode("ascii")
        short_jpeg = base64.b64encode(b"\xff\xd8").decode("ascii")
        non_strict_b64 = VALID_JPEG_B64[:4] + " " + VALID_JPEG_B64[4:]
        # > 1,400,000 chars base64 (1,050,003 bytes -> 1,400,004 chars, body still < 2 MB)
        oversized_img = base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 1_049_999).decode("ascii")
        self.assertGreater(len(oversized_img), 1_400_000)
        # > 200,000 chars base64 (150,003 bytes -> 200,004 chars)
        oversized_thumb = base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 149_999).decode("ascii")
        self.assertGreater(len(oversized_thumb), 200_000)

        cases = [
            ("png image", {"image": PNG_B64}),
            ("png thumb", {"thumbnail": PNG_B64}),
            ("bad magic 3rd byte", {"image": almost_jpeg}),
            ("too short magic", {"image": short_jpeg}),
            ("empty image", {"image": ""}),
            ("empty thumb", {"thumbnail": ""}),
            ("non-base64 image", {"image": "not!base64!!!"}),
            ("non-base64 thumb", {"thumbnail": "not!base64!!!"}),
            ("non-strict base64 with space", {"image": non_strict_b64}),
            ("oversized image", {"image": oversized_img}),
            ("oversized thumbnail", {"thumbnail": oversized_thumb}),
            ("non-str image", {"image": 12345}),
        ]
        for label, overrides in cases:
            with self.subTest(label=label):
                payload = {
                    "image": VALID_JPEG_B64,
                    "thumbnail": VALID_THUMB_B64,
                    "width": 640,
                    "height": 420,
                    "model": "qwen3-vl:4b",
                }
                payload.update(overrides)
                status, _, body = self.post_json("/api/quickask", payload)
                self.assertError(status, body, 400, "invalid")

    def test_rejects_invalid_dimensions_model_and_body(self):
        cases = [
            ("width 0", {"width": 0}),
            ("height 0", {"height": 0}),
            ("negative width", {"width": -10}),
            ("width > 20000", {"width": 20001}),
            ("height > 20000", {"height": 20001}),
            ("float width", {"width": 640.5}),
            ("string height", {"height": "420"}),
            ("bool width", {"width": True}),
            ("bool height", {"height": False}),
            ("missing width", {"width": None}),
            ("empty model", {"model": ""}),
            ("model > 200 chars", {"model": "a" * 201}),
            ("non-str model", {"model": 42}),
            ("missing model", {"model": None}),
        ]
        for label, overrides in cases:
            with self.subTest(label=label):
                payload = {
                    "image": VALID_JPEG_B64,
                    "thumbnail": VALID_THUMB_B64,
                    "width": 640,
                    "height": 420,
                    "model": "qwen3-vl:4b",
                }
                for k, v in overrides.items():
                    if v is None:
                        payload.pop(k, None)
                    else:
                        payload[k] = v
                status, _, body = self.post_json("/api/quickask", payload)
                self.assertError(status, body, 400, "invalid")

        # Malformed JSON
        status, _, raw = self.post_raw("/api/quickask", b"{not json")
        self.assertError(status, json.loads(raw.decode("utf-8")), 400, "invalid")

        # Body exceeding 2 MB
        huge_body = json.dumps(
            {
                "image": VALID_JPEG_B64,
                "thumbnail": VALID_THUMB_B64,
                "width": 640,
                "height": 420,
                "model": "qwen3-vl:4b",
                "pad": "x" * 2_200_000,
            }
        ).encode("utf-8")
        # The server refuses an oversized body before reading it, so the client may see the 400 or a reset.
        try:
            status, _, raw = self.post_raw("/api/quickask", huge_body)
        except (ConnectionResetError, BrokenPipeError):
            return
        self.assertError(status, json.loads(raw.decode("utf-8")), 400, "invalid")


class TestAskStreamingAndPersistence(_QuickAskTestCase):
    """AC 3, 4, 5: /ask streaming, DEFAULT_QUESTION, title, isolation, think, settings."""

    def test_empty_first_question_streams_saves_and_sets_title_from_answer(self):
        self.chat_handler = lambda payload: (
            FakeOllamaConn(),
            FakeOllamaResponse(
                lines=[
                    assistant_delta("## **Equation**: "),
                    assistant_delta("`x = 42`\nSecond line ignored"),
                    assistant_done(prompt_eval_count=200, eval_count=30),
                ]
            ),
        )
        tid = self.create_thread()["id"]

        status, hdrs, events = self.post_ndjson(
            f"/api/quickask/{tid}/ask", {"question": "", "think": False}
        )
        self.assertEqual(status, 200)
        ctype = next((v for k, v in hdrs.items() if k.lower() == "content-type"), "")
        self.assertIn("application/x-ndjson", ctype.lower())

        # Model was not running -> loading first, then answering, deltas, done
        self.assertEqual(events[0], {"type": "status", "value": "loading"})
        self.assertEqual(events[1], {"type": "status", "value": "answering"})
        deltas = [e["content"] for e in events if e["type"] == "delta"]
        self.assertEqual("".join(deltas), "## **Equation**: `x = 42`\nSecond line ignored")

        done = events[-1]
        self.assertEqual(done["type"], "done")
        self.assertEqual(done["title"], "Equation: x = 42")
        self.assertIn("usage", done)
        self.assertIsInstance(done["usage"]["input"], int)
        self.assertIsInstance(done["usage"]["output"], int)
        self.assertEqual(done["message"]["role"], "assistant")
        self.assertEqual(done["message"]["content"], "## **Equation**: `x = 42`\nSecond line ignored")
        self.assertFalse(done["message"]["stopped"])
        self.assertNotIn("thinking", done["message"])

        # Verify Ollama /api/chat payload
        self.assertEqual(len(self.chat_requests), 1)
        req = self.chat_requests[0]
        self.assertEqual(req["method"], "POST")
        self.assertEqual(req["path"], "/api/chat")
        self.assertFalse(req["kwargs"].get("cancelable"))
        body = req["body"]
        self.assertEqual(body["model"], "qwen3-vl:4b")
        self.assertTrue(body["stream"])
        self.assertEqual(body["keep_alive"], "10m")
        self.assertEqual(body["options"]["num_ctx"], 8192)  # no thinking capability: 8k
        self.assertNotIn("think", body)  # qwen3-vl:4b lacks thinking capability
        self.assertEqual(len(body["messages"]), 2)
        self.assertEqual(body["messages"][0], {"role": "system", "content": QUICK_ASK_SYSTEM})
        self.assertEqual(body["messages"][1]["role"], "user")
        self.assertEqual(body["messages"][1]["content"], DEFAULT_QUESTION)
        self.assertEqual(body["messages"][1]["images"], [VALID_JPEG_B64])

        # Verify stored thread via GET
        gstatus, _, thread = self.get_json(f"/api/quickask/{tid}")
        self.assertEqual(gstatus, 200)
        self.assertEqual(thread["title"], "Equation: x = 42")
        self.assertEqual(len(thread["messages"]), 2)
        u_msg, a_msg = thread["messages"]
        self.assertEqual(u_msg["role"], "user")
        self.assertEqual(u_msg["content"], "")
        self.assertTrue(u_msg["auto"])
        self.assertIsInstance(u_msg["ts"], int)
        self.assertEqual(a_msg["role"], "assistant")
        self.assertEqual(a_msg["model"], "qwen3-vl:4b")
        self.assertFalse(a_msg["stopped"])
        self.assertNotIn("thinking", a_msg)

    def test_already_running_model_skips_loading_status_and_followup_keeps_image_on_first_turn_only(self):
        self.running = ["qwen3-vl:4b"]
        tid = self.create_thread()["id"]

        # Turn 1 (non-empty question with extra whitespace and >80 chars)
        long_q = "  Explain   this   diagram   " + "word " * 25
        status, _, events = self.post_ndjson(
            f"/api/quickask/{tid}/ask", {"question": long_q}
        )
        self.assertEqual(status, 200)
        statuses = [e["value"] for e in events if e["type"] == "status"]
        self.assertEqual(statuses, ["answering"])

        title_turn1 = events[-1]["title"]
        self.assertLessEqual(len(title_turn1), 80)
        self.assertTrue(title_turn1.endswith("…"))
        self.assertNotIn("  ", title_turn1)

        # Turn 2 follow-up
        status2, _, events2 = self.post_ndjson(
            f"/api/quickask/{tid}/ask", {"question": "Now check step 2"}
        )
        self.assertEqual(status2, 200)
        self.assertEqual(events2[-1]["title"], title_turn1)

        # Inspect turn 2 Ollama messages: image only on first user turn
        msgs = self.chat_requests[-1]["body"]["messages"]
        self.assertEqual(len(msgs), 4)
        self.assertEqual(msgs[0]["role"], "system")
        self.assertEqual(msgs[1]["role"], "user")
        self.assertEqual(msgs[1]["images"], [VALID_JPEG_B64])
        self.assertEqual(msgs[2]["role"], "assistant")
        self.assertNotIn("images", msgs[2])
        self.assertEqual(msgs[3]["role"], "user")
        self.assertEqual(msgs[3]["content"], "Now check step 2")
        self.assertFalse(msgs[3].get("images"))

    def test_auto_answer_title_truncated_to_60_chars(self):
        long_first_line = "# **_" + ("A" * 100) + "_**\nsecond line"
        self.chat_handler = lambda payload: (
            FakeOllamaConn(),
            FakeOllamaResponse(lines=[assistant_delta(long_first_line), assistant_done()]),
        )
        tid = self.create_thread()["id"]
        status, _, events = self.post_ndjson(f"/api/quickask/{tid}/ask", {"question": ""})
        self.assertEqual(status, 200)
        title = events[-1]["title"]
        self.assertLessEqual(len(title), 60)
        for ch in "#*_`":
            self.assertNotIn(ch, title)

    def test_never_calls_ensure_loaded_or_acquires_generation_and_works_while_generation_held(self):
        tid = self.create_thread()["id"]
        with (
            patch.object(
                server.SESSIONS,
                "ensure_loaded",
                side_effect=AssertionError("ensure_loaded must not be called"),
            ) as mock_ensure,
            patch.object(server, "current", return_value={"model": "llama3.2:3b"}),
        ):
            acquired = server.GENERATION.acquire(blocking=False)
            self.assertTrue(acquired)
            try:
                status, _, events = self.post_ndjson(
                    f"/api/quickask/{tid}/ask", {"question": "What is shown?"}
                )
            finally:
                server.GENERATION.release()

        self.assertEqual(status, 200)
        self.assertEqual(events[-1]["type"], "done")
        mock_ensure.assert_not_called()
        self.assertFalse(self.chat_requests[0]["kwargs"].get("cancelable"))

    def test_think_only_sent_for_thinking_models_and_settings_persist(self):
        # 1. Non-thinking model with think=True -> think omitted from Ollama payload
        tid1 = self.create_thread(model="qwen3-vl:4b")["id"]
        status, _, _ = self.post_ndjson(
            f"/api/quickask/{tid1}/ask", {"question": "Hi", "think": True}
        )
        self.assertEqual(status, 200)
        self.assertNotIn("think", self.chat_requests[-1]["body"])

        # Settings saved
        saved = self.read_settings()
        self.assertEqual(saved["quick_ask_model"], "qwen3-vl:4b")
        self.assertIs(saved["quick_ask_think"], True)

        # 2. Thinking model with think omitted -> inherits saved quick_ask_think=True
        self.chat_handler = lambda payload: (
            FakeOllamaConn(),
            FakeOllamaResponse(
                lines=[
                    assistant_delta(content="", thinking="Let me "),
                    assistant_delta(content="", thinking="check."),
                    assistant_delta(content="Result: 7"),
                    assistant_done(),
                ]
            ),
        )
        tid2 = self.create_thread(model="qwen3-vl:8b")["id"]
        status, _, events = self.post_ndjson(
            f"/api/quickask/{tid2}/ask", {"question": "Compute"}
        )
        self.assertEqual(status, 200)
        self.assertIs(self.chat_requests[-1]["body"]["think"], True)

        # Answering status arrives on first thinking token and only once
        status_vals = [e["value"] for e in events if e["type"] == "status"]
        self.assertEqual(status_vals.count("answering"), 1)
        idx_answering = next(
            i for i, e in enumerate(events) if e == {"type": "status", "value": "answering"}
        )
        idx_first_thinking = next(
            i for i, e in enumerate(events) if e["type"] == "thinking"
        )
        self.assertLess(idx_answering, idx_first_thinking)

        thinking_text = "".join(e["content"] for e in events if e["type"] == "thinking")
        self.assertEqual(thinking_text, "Let me check.")
        self.assertEqual(events[-1]["message"]["thinking"], "Let me check.")

        # Settings persisted with new model and preserved think=True
        saved = self.read_settings()
        self.assertEqual(saved["quick_ask_model"], "qwen3-vl:8b")
        self.assertIs(saved["quick_ask_think"], True)

        # 3. Thinking model with think=False -> sends think: False and updates setting
        status, _, _ = self.post_ndjson(
            f"/api/quickask/{tid2}/ask", {"question": "Again", "think": False}
        )
        self.assertEqual(status, 200)
        self.assertIs(self.chat_requests[-1]["body"]["think"], False)
        self.assertIs(self.read_settings()["quick_ask_think"], False)


class TestAskErrorsAndConcurrency(_QuickAskTestCase):
    """AC 6, 7: busy 409, empty follow-up 400, memory_critical 503, not_vision 422, offline 503."""

    def test_second_ask_while_generating_returns_409_busy(self):
        started = threading.Event()
        release = threading.Event()

        def slow_iter():
            started.set()
            release.wait(timeout=5)
            yield assistant_delta("done")
            yield assistant_done()

        self.chat_handler = lambda payload: (
            FakeOllamaConn(),
            FakeOllamaResponse(line_iter=slow_iter),
        )
        tid = self.create_thread()["id"]

        result1 = {}

        def run_first():
            result1["resp"] = self.post_ndjson(
                f"/api/quickask/{tid}/ask", {"question": "First"}
            )

        t1 = threading.Thread(target=run_first)
        t1.start()
        try:
            self.assertTrue(started.wait(timeout=5), "First /ask did not start")
            status2, _, body2 = self.post_json(
                f"/api/quickask/{tid}/ask", {"question": "Second"}
            )
            self.assertError(status2, body2, 409, "busy")
        finally:
            release.set()
            t1.join(timeout=5)

        self.assertEqual(result1["resp"][0], 200)
        self.assertEqual(result1["resp"][2][-1]["type"], "done")

    def test_empty_followup_question_returns_400_invalid(self):
        tid = self.create_thread()["id"]
        status, _, _ = self.post_ndjson(f"/api/quickask/{tid}/ask", {"question": ""})
        self.assertEqual(status, 200)

        status2, _, body2 = self.post_json(f"/api/quickask/{tid}/ask", {"question": ""})
        self.assertError(status2, body2, 400, "invalid")

        # Thread messages unchanged (still 2 messages)
        _, _, thread = self.get_json(f"/api/quickask/{tid}")
        self.assertEqual(len(thread["messages"]), 2)

    def test_ask_validation_and_prestream_errors_do_not_mutate_thread(self):
        tid = self.create_thread()["id"]

        # Bad bodies -> 400 invalid
        bad_bodies = [
            {},  # missing question
            {"question": 123},
            {"question": "x" * 4001},
            {"question": "ok", "think": "yes"},
            {"question": "ok", "think": 1},
            {"question": "ok", "model": ""},
            {"question": "ok", "model": 99},
        ]
        for bad in bad_bodies:
            with self.subTest(bad=bad):
                status, _, body = self.post_json(f"/api/quickask/{tid}/ask", bad)
                self.assertError(status, body, 400, "invalid")

        # Model lacks vision -> 422 not_vision
        status, _, body = self.post_json(
            f"/api/quickask/{tid}/ask", {"question": "hi", "model": "llama3.2:3b"}
        )
        self.assertError(status, body, 422, "not_vision")

        # Model not installed -> 422 not_vision
        status, _, body = self.post_json(
            f"/api/quickask/{tid}/ask", {"question": "hi", "model": "nonexistent:1b"}
        )
        self.assertError(status, body, 422, "not_vision")

        # Ollama unreachable -> 503 ollama_offline
        self.ollama_offline = True
        status, _, body = self.post_json(f"/api/quickask/{tid}/ask", {"question": "hi"})
        self.assertError(status, body, 503, "ollama_offline")
        self.ollama_offline = False

        # Unknown valid-hex id -> 404 not_found
        status, _, body = self.post_json(
            f"/api/quickask/{'0' * 32}/ask", {"question": "hi"}
        )
        self.assertError(status, body, 404, "not_found")

        # None of the failed requests called /api/chat or added messages
        self.assertEqual(self.chat_requests, [])
        _, _, thread = self.get_json(f"/api/quickask/{tid}")
        self.assertEqual(thread["messages"], [])

        # Boundary: 4000-char question accepted
        status, _, events = self.post_ndjson(
            f"/api/quickask/{tid}/ask", {"question": "q" * 4000}
        )
        self.assertEqual(status, 200)
        self.assertEqual(events[-1]["type"], "done")

    def test_memory_critical_blocks_unloaded_model_but_allows_running_model(self):
        tid = self.create_thread(model="qwen3-vl:4b")["id"]
        self.pressure = "critical"
        self.running = []

        status, _, body = self.post_json(
            f"/api/quickask/{tid}/ask", {"question": "Analyze"}
        )
        self.assertError(status, body, 503, "memory_critical")
        self.assertEqual(self.chat_requests, [])
        _, _, thread = self.get_json(f"/api/quickask/{tid}")
        self.assertEqual(thread["messages"], [])

        # When model is already running, memory_pressure == "critical" is allowed
        self.running = ["qwen3-vl:4b"]
        status2, _, events = self.post_ndjson(
            f"/api/quickask/{tid}/ask", {"question": "Analyze"}
        )
        self.assertEqual(status2, 200)
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(len(self.chat_requests), 1)


class TestStopAndDisconnect(_QuickAskTestCase):
    """AC 8: /stop behavior, partial saves, Ollama error, and client disconnect."""

    def test_stop_idle_thread_and_unknown_thread(self):
        tid = self.create_thread()["id"]
        status, _, body = self.post_json(f"/api/quickask/{tid}/stop", {})
        self.assertEqual(status, 200)
        self.assertEqual(body, {"stopped": False})

        status404, _, body404 = self.post_json(f"/api/quickask/{'f' * 32}/stop", {})
        self.assertError(status404, body404, 404)

    def test_stop_mid_stream_ends_with_stopped_error_and_saves_partial_answer(self):
        first_sent = threading.Event()
        stopped_evt = threading.Event()

        def handler(payload):
            def lines():
                yield assistant_delta("Partial ")
                yield assistant_delta("answer")
                first_sent.set()
                stopped_evt.wait(timeout=5)
                raise OSError("connection closed")

            conn = FakeOllamaConn(on_close=stopped_evt.set)
            resp = FakeOllamaResponse(line_iter=lines, on_close=stopped_evt.set)
            return conn, resp

        self.chat_handler = handler
        tid = self.create_thread()["id"]
        ask_result = {}

        def run_ask():
            ask_result["resp"] = self.post_ndjson(
                f"/api/quickask/{tid}/ask", {"question": "Explain everything"}
            )

        t = threading.Thread(target=run_ask)
        t.start()
        try:
            self.assertTrue(first_sent.wait(timeout=5))
            s_status, _, s_body = self.post_json(f"/api/quickask/{tid}/stop", {})
            self.assertEqual(s_status, 200)
            self.assertEqual(s_body, {"stopped": True})
        finally:
            stopped_evt.set()
            t.join(timeout=5)

        status, _, events = ask_result["resp"]
        self.assertEqual(status, 200)
        last = events[-1]
        self.assertEqual(last["type"], "error")
        self.assertEqual(last["code"], "stopped")
        self.assertIsInstance(last["message"], dict)
        self.assertTrue(last["message"]["stopped"])
        self.assertEqual(last["message"]["content"], "Partial answer")

        _, _, thread = self.get_json(f"/api/quickask/{tid}")
        self.assertEqual(len(thread["messages"]), 2)
        self.assertEqual(thread["messages"][1]["content"], "Partial answer")
        self.assertTrue(thread["messages"][1]["stopped"])

    def test_stop_before_any_tokens_saves_no_assistant_message(self):
        started = threading.Event()
        stopped_evt = threading.Event()

        def handler(payload):
            def lines():
                started.set()
                stopped_evt.wait(timeout=5)
                raise OSError("connection closed")
                yield b""  # pragma: no cover

            conn = FakeOllamaConn(on_close=stopped_evt.set)
            resp = FakeOllamaResponse(line_iter=lines, on_close=stopped_evt.set)
            return conn, resp

        self.chat_handler = handler
        tid = self.create_thread()["id"]
        ask_result = {}

        t = threading.Thread(
            target=lambda: ask_result.setdefault(
                "resp", self.post_ndjson(f"/api/quickask/{tid}/ask", {"question": ""})
            )
        )
        t.start()
        try:
            self.assertTrue(started.wait(timeout=5))
            s_status, _, s_body = self.post_json(f"/api/quickask/{tid}/stop", {})
            self.assertEqual(s_status, 200)
            self.assertEqual(s_body, {"stopped": True})
        finally:
            stopped_evt.set()
            t.join(timeout=5)

        status, _, events = ask_result["resp"]
        self.assertEqual(status, 200)
        last = events[-1]
        self.assertEqual(last["type"], "error")
        self.assertEqual(last["code"], "stopped")
        self.assertIsNone(last["message"])

        _, _, thread = self.get_json(f"/api/quickask/{tid}")
        self.assertEqual(len(thread["messages"]), 1)
        self.assertEqual(thread["messages"][0]["role"], "user")
        self.assertEqual(thread["title"], "Quick Ask")

    def test_ollama_mid_stream_failure_emits_ollama_error(self):
        def failing_lines():
            yield assistant_delta("Start")
            raise OSError("upstream reset")

        self.chat_handler = lambda payload: (
            FakeOllamaConn(),
            FakeOllamaResponse(line_iter=failing_lines),
        )
        tid = self.create_thread()["id"]
        status, _, events = self.post_ndjson(
            f"/api/quickask/{tid}/ask", {"question": "Hi"}
        )
        self.assertEqual(status, 200)
        last = events[-1]
        self.assertEqual(last["type"], "error")
        self.assertEqual(last["code"], "ollama_error")
        self.assertIsInstance(last["message"], dict)
        self.assertTrue(last["message"]["stopped"])
        self.assertEqual(last["message"]["content"], "Start")

    def test_client_disconnect_mid_stream_stops_generation(self):
        ollama_conn_holder = {}

        def handler(payload):
            conn = FakeOllamaConn()
            ollama_conn_holder["conn"] = conn

            def lines():
                for i in range(200):
                    if conn.closed:
                        raise OSError("closed")
                    yield assistant_delta(f"chunk-{i} ")
                    time.sleep(0.01)
                yield assistant_done()

            return conn, FakeOllamaResponse(line_iter=lines)

        self.chat_handler = handler
        tid = self.create_thread()["id"]

        client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        body = json.dumps({"question": "Stream"}).encode("utf-8")
        client.request(
            "POST",
            f"/api/quickask/{tid}/ask",
            body=body,
            headers={
                "Content-Type": "application/json",
                "Origin": self._origin(),
            },
        )
        resp = client.getresponse()
        self.assertEqual(resp.status, 200)
        # Read at least one line, then drop the client connection abruptly
        first_line = resp.readline()
        self.assertTrue(first_line)
        # Close the response too: it holds its own reference to the socket, so closing only the client sends no FIN.
        resp.close()
        client.close()

        # Server should detect disconnect, close Ollama conn, and clear busy state
        self.assertTrue(
            wait_until(
                lambda: ollama_conn_holder.get("conn") is not None
                and ollama_conn_holder["conn"].closed,
                timeout=3.0,
            ),
            "Ollama connection was not closed after client disconnect",
        )
        # Thread must no longer be busy
        self.chat_handler = self._default_chat_handler
        self.assertTrue(
            wait_until(
                lambda: self.post_json(f"/api/quickask/{tid}/stop", {})[2]
                == {"stopped": False},
                timeout=3.0,
            )
        )
        status, _, events = self.post_ndjson(
            f"/api/quickask/{tid}/ask", {"question": "Follow up"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(events[-1]["type"], "done")


class TestResidencyAndUnload(_QuickAskTestCase):
    """AC 9: Unload rules across /open, /close, /close-all, main window, multi-thread, pending, switch."""

    def test_close_unloads_unused_running_model_and_is_idempotent(self):
        tid = self.create_thread(model="qwen3-vl:4b")["id"]
        status, _, _ = self.post_ndjson(f"/api/quickask/{tid}/ask", {"question": "Hi"})
        self.assertEqual(status, 200)
        self.assertIn("qwen3-vl:4b", self.running)

        c_status, _, c_body = self.post_json(f"/api/quickask/{tid}/close", {})
        self.assertEqual(c_status, 200)
        self.assertEqual(c_body, {"unloaded": True, "reason": "unloaded"})
        self.assertEqual(self.residency_calls, [(0, "qwen3-vl:4b", 8192)])

        # Closing an already-closed thread is fine and sees model not_loaded
        c_status2, _, c_body2 = self.post_json(f"/api/quickask/{tid}/close", {})
        self.assertEqual(c_status2, 200)
        self.assertEqual(c_body2, {"unloaded": False, "reason": "not_loaded"})
        self.assertEqual(len(self.residency_calls), 1)

    def test_close_unknown_and_open_unknown_return_404(self):
        unknown = "a" * 32
        s1, _, b1 = self.post_json(f"/api/quickask/{unknown}/open", {})
        self.assertError(s1, b1, 404)
        s2, _, b2 = self.post_json(f"/api/quickask/{unknown}/close", {})
        self.assertError(s2, b2, 404)

    def test_close_does_not_unload_when_in_use_by_main_loaded_key_case_insensitive(self):
        tid = self.create_thread(model="qwen3-vl:4b")["id"]
        self.post_ndjson(f"/api/quickask/{tid}/ask", {"question": "Hi"})
        server.SESSIONS.loaded_key = ("QWEN3-VL:4B", 4096)

        self.assertTrue(server.SESSIONS.is_model_in_use("qwen3-vl:4b"))
        status, _, body = self.post_json(f"/api/quickask/{tid}/close", {})
        self.assertEqual(status, 200)
        self.assertEqual(body, {"unloaded": False, "reason": "in_use_by_main"})
        self.assertEqual(self.residency_calls, [])

    def test_close_does_not_unload_when_main_is_generating_with_model(self):
        tid = self.create_thread(model="qwen3-vl:4b")["id"]
        self.post_ndjson(f"/api/quickask/{tid}/ask", {"question": "Hi"})
        server.SESSIONS.loaded_key = None

        with patch.object(server, "current", return_value={"model": "QWEN3-VL:4B"}):
            # When GENERATION is NOT locked, stale current() does not count as in-use
            self.assertFalse(server.SESSIONS.is_model_in_use("qwen3-vl:4b"))

            self.assertTrue(server.GENERATION.acquire(blocking=False))
            try:
                self.assertTrue(server.SESSIONS.is_model_in_use("qwen3-vl:4b"))
                status, _, body = self.post_json(f"/api/quickask/{tid}/close", {})
            finally:
                server.GENERATION.release()

        self.assertEqual(status, 200)
        self.assertEqual(body, {"unloaded": False, "reason": "in_use_by_main"})
        self.assertEqual(self.residency_calls, [])

    def test_close_waits_for_other_open_thread_then_unloads_when_last_closes(self):
        tid1 = self.create_thread(model="qwen3-vl:4b")["id"]
        tid2 = self.create_thread(model="qwen3-vl:4b")["id"]
        self.post_ndjson(f"/api/quickask/{tid1}/ask", {"question": "One"})
        self.post_ndjson(f"/api/quickask/{tid2}/ask", {"question": "Two"})

        s1, _, b1 = self.post_json(f"/api/quickask/{tid1}/close", {})
        self.assertEqual(s1, 200)
        self.assertEqual(b1, {"unloaded": False, "reason": "in_use_by_other"})
        self.assertEqual(self.residency_calls, [])

        s2, _, b2 = self.post_json(f"/api/quickask/{tid2}/close", {})
        self.assertEqual(s2, 200)
        self.assertEqual(b2, {"unloaded": True, "reason": "unloaded"})
        self.assertEqual(self.residency_calls, [(0, "qwen3-vl:4b", 8192)])

    def test_close_during_load_returns_pending_then_unloads_on_unwind(self):
        started = threading.Event()
        allow_unwind = threading.Event()
        close_called = threading.Event()

        def handler(payload):
            def lines():
                started.set()
                allow_unwind.wait(timeout=5)
                raise OSError("aborted")
                yield b""  # pragma: no cover

            conn = FakeOllamaConn(on_close=close_called.set)
            resp = FakeOllamaResponse(line_iter=lines)
            return conn, resp

        self.chat_handler = handler
        tid = self.create_thread(model="qwen3-vl:4b")["id"]
        t = threading.Thread(
            target=lambda: self.post_ndjson(
                f"/api/quickask/{tid}/ask", {"question": "Slow load"}
            )
        )
        t.start()
        try:
            self.assertTrue(started.wait(timeout=5))
            c_status, _, c_body = self.post_json(f"/api/quickask/{tid}/close", {})
            self.assertEqual(c_status, 200)
            self.assertEqual(c_body, {"unloaded": False, "reason": "pending"})
            self.assertTrue(close_called.is_set())
            self.assertEqual(self.residency_calls, [])
        finally:
            allow_unwind.set()
            t.join(timeout=5)

        self.assertTrue(
            wait_until(lambda: len(self.residency_calls) == 1, timeout=3.0),
            "Pending unload did not fire once generation unwound",
        )
        self.assertEqual(self.residency_calls, [(0, "qwen3-vl:4b", 8192)])

    def test_pending_unload_cancelled_if_main_or_other_thread_uses_model_before_unwind(self):
        started = threading.Event()
        allow_unwind = threading.Event()

        def handler(payload):
            def lines():
                started.set()
                allow_unwind.wait(timeout=5)
                raise OSError("aborted")
                yield b""  # pragma: no cover

            return FakeOllamaConn(), FakeOllamaResponse(line_iter=lines)

        self.chat_handler = handler
        tid = self.create_thread(model="qwen3-vl:4b")["id"]
        t = threading.Thread(
            target=lambda: self.post_ndjson(
                f"/api/quickask/{tid}/ask", {"question": "Slow load"}
            )
        )
        t.start()
        try:
            self.assertTrue(started.wait(timeout=5))
            _, _, c_body = self.post_json(f"/api/quickask/{tid}/close", {})
            self.assertEqual(c_body, {"unloaded": False, "reason": "pending"})
            # Main window starts using the model before unwind finishes
            server.SESSIONS.loaded_key = ("qwen3-vl:4b", 4096)
        finally:
            allow_unwind.set()
            t.join(timeout=5)

        self.assertEqual(self.residency_calls, [])

    def test_switching_model_on_ask_unloads_previous_model(self):
        tid = self.create_thread(model="qwen3-vl:4b")["id"]
        status1, _, _ = self.post_ndjson(f"/api/quickask/{tid}/ask", {"question": "One"})
        self.assertEqual(status1, 200)
        self.assertIn("qwen3-vl:4b", self.running)

        status2, _, _ = self.post_ndjson(
            f"/api/quickask/{tid}/ask", {"question": "Two", "model": "llava:7b"}
        )
        self.assertEqual(status2, 200)
        self.assertIn((0, "qwen3-vl:4b", 8192), self.residency_calls)

        _, _, thread = self.get_json(f"/api/quickask/{tid}")
        self.assertEqual(thread["model"], "llava:7b")

        c_status, _, c_body = self.post_json(f"/api/quickask/{tid}/close", {})
        self.assertEqual(c_status, 200)
        self.assertEqual(c_body, {"unloaded": True, "reason": "unloaded"})
        self.assertIn((0, "llava:7b", 8192), self.residency_calls)


class TestHistoryMediaDeleteAndCap(_QuickAskTestCase):
    """AC 10: history, get, image, thumb, delete, 200 cap, corrupt threads."""

    def _seed_thread(
        self,
        tid: str,
        updated: int,
        title: str = "Seeded",
        model: str = "qwen3-vl:4b",
        messages: list | None = None,
    ):
        tdir = self.root / tid
        tdir.mkdir(parents=True, exist_ok=True)
        (tdir / "image.jpg").write_bytes(VALID_JPEG_BYTES)
        (tdir / "thumb.jpg").write_bytes(VALID_THUMB_BYTES)
        data = {
            "id": tid,
            "created": updated - 1000,
            "updated": updated,
            "model": model,
            "title": title,
            "width": 640,
            "height": 420,
            "messages": messages or [],
        }
        (tdir / "thread.json").write_text(json.dumps(data), encoding="utf-8")

    def test_empty_history(self):
        status, _, body = self.get_json("/api/quickask/history")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"items": []})

    def test_history_ordering_fields_turns_and_preview_truncation(self):
        long_reply = "  Line one\n\twith   spaces  " + ("z" * 200)
        t1 = uuid.uuid4().hex
        t2 = uuid.uuid4().hex
        self._seed_thread(
            t1,
            updated=1_700_000_001_000,
            title="Older",
            messages=[
                {"role": "user", "content": "Q1", "auto": False, "ts": 1_700_000_000_100},
                {"role": "assistant", "content": "First reply", "model": "qwen3-vl:4b", "ts": 1_700_000_000_200, "stopped": False},
                {"role": "user", "content": "Q2", "auto": False, "ts": 1_700_000_000_300},
                {"role": "assistant", "content": long_reply, "model": "qwen3-vl:4b", "ts": 1_700_000_000_400, "stopped": False},
            ],
        )
        self._seed_thread(t2, updated=1_700_000_009_000, title="Newer", messages=[])

        status, _, body = self.get_json("/api/quickask/history")
        self.assertEqual(status, 200)
        items = body["items"]
        self.assertEqual([it["id"] for it in items], [t2, t1])

        newer, older = items
        self.assertEqual(newer["turns"], 0)
        self.assertEqual(newer["preview"], "")
        self.assertEqual(newer["title"], "Newer")
        self.assertEqual(newer["model"], "qwen3-vl:4b")
        self.assertEqual(newer["updated"], 1_700_000_009_000)

        self.assertEqual(older["turns"], 2)
        self.assertLessEqual(len(older["preview"]), 140)
        self.assertTrue(older["preview"].startswith("Line one with spaces "))
        self.assertNotIn("\n", older["preview"])
        self.assertNotIn("  ", older["preview"])

    def test_get_image_thumb_and_delete(self):
        tid = self.create_thread(model="qwen3-vl:4b")["id"]
        self.post_ndjson(f"/api/quickask/{tid}/ask", {"question": "Check"})

        # GET thread
        st, _, thread = self.get_json(f"/api/quickask/{tid}")
        self.assertEqual(st, 200)
        self.assertEqual(thread["id"], tid)
        self.assertNotIn("image", thread)

        # GET image and thumb
        ist, ihdrs, ibytes = self.get(f"/api/quickask/{tid}/image")
        self.assertEqual(ist, 200)
        self.assertIn(
            "image/jpeg",
            next((v for k, v in ihdrs.items() if k.lower() == "content-type"), "").lower(),
        )
        self.assertEqual(ibytes, VALID_JPEG_BYTES)

        tst, thdrs, tbytes = self.get(f"/api/quickask/{tid}/thumb")
        self.assertEqual(tst, 200)
        self.assertIn(
            "image/jpeg",
            next((v for k, v in thdrs.items() if k.lower() == "content-type"), "").lower(),
        )
        self.assertEqual(tbytes, VALID_THUMB_BYTES)

        # POST delete closes (unloads unused model) and removes folder
        dst, _, dbody = self.post_json(f"/api/quickask/{tid}/delete", {})
        self.assertEqual(dst, 200)
        self.assertEqual(dbody, {"ok": True})
        self.assertEqual(self.residency_calls, [(0, "qwen3-vl:4b", 8192)])
        self.assertFalse((self.root / tid).exists())

        # Gone from GETs and history
        st404, _, body404 = self.get_json(f"/api/quickask/{tid}")
        self.assertError(st404, body404, 404, "not_found")
        self.assertEqual(self.get(f"/api/quickask/{tid}/image")[0], 404)
        self.assertEqual(self.get(f"/api/quickask/{tid}/thumb")[0], 404)
        self.assertEqual(self.get_json("/api/quickask/history")[2]["items"], [])

        # Deleting unknown id -> 404
        dst2, _, dbody2 = self.post_json(f"/api/quickask/{tid}/delete", {})
        self.assertError(dst2, dbody2, 404)

    def test_cap_200_prunes_oldest_and_never_deletes_open_thread(self):
        ids = [f"{i:032x}" for i in range(200)]
        base_ts = 1_700_000_000_000
        for i, tid in enumerate(ids):
            self._seed_thread(tid, updated=base_ts + i * 1000, title=f"Thread {i}")

        # Mark the very oldest thread (ids[0]) as open
        ost, _, obody = self.post_json(f"/api/quickask/{ids[0]}/open", {})
        self.assertEqual(ost, 200)
        self.assertEqual(obody, {"ok": True})

        # Create 201st thread -> should prune ids[1], NOT open ids[0]
        new_id = self.create_thread()["id"]

        self.assertEqual(self.get_json(f"/api/quickask/{new_id}")[0], 200)
        self.assertEqual(self.get_json(f"/api/quickask/{ids[0]}")[0], 200)
        st_pruned, _, body_pruned = self.get_json(f"/api/quickask/{ids[1]}")
        self.assertError(st_pruned, body_pruned, 404, "not_found")

        _, _, hist = self.get_json("/api/quickask/history")
        self.assertEqual(len(hist["items"]), 200)

    def test_corrupt_thread_json_skipped_in_history_and_404_on_get(self):
        good_id = self.create_thread()["id"]
        corrupt_id = "c" * 32
        cdir = self.root / corrupt_id
        cdir.mkdir(parents=True, exist_ok=True)
        (cdir / "thread.json").write_text("{corrupt json", encoding="utf-8")

        st, _, hist = self.get_json("/api/quickask/history")
        self.assertEqual(st, 200)
        self.assertEqual([it["id"] for it in hist["items"]], [good_id])

        gst, _, gbody = self.get_json(f"/api/quickask/{corrupt_id}")
        self.assertError(gst, gbody, 404, "not_found")


class TestHoldAndCloseAll(_QuickAskTestCase):
    """AC 11: Server hold reference counting and close-all."""

    def test_hold_reference_counting_never_negative_and_validates_body(self):
        s1, _, b1 = self.post_json("/api/quickask/hold", {"hold": True})
        self.assertEqual(s1, 200)
        self.assertEqual(b1, {"holds": 1})

        s2, _, b2 = self.post_json("/api/quickask/hold", {"hold": True})
        self.assertEqual(s2, 200)
        self.assertEqual(b2, {"holds": 2})

        s3, _, b3 = self.post_json("/api/quickask/hold", {"hold": False})
        self.assertEqual(s3, 200)
        self.assertEqual(b3, {"holds": 1})

        s4, _, b4 = self.post_json("/api/quickask/hold", {"hold": False})
        self.assertEqual(s4, 200)
        self.assertEqual(b4, {"holds": 0})

        # Extra release must not go negative
        s5, _, b5 = self.post_json("/api/quickask/hold", {"hold": False})
        self.assertEqual(s5, 200)
        self.assertEqual(b5, {"holds": 0})

        for bad in ({}, {"hold": "true"}, {"hold": 1}, {"hold": 0}):
            with self.subTest(bad=bad):
                st, _, body = self.post_json("/api/quickask/hold", bad)
                self.assertError(st, body, 400, "invalid")

    def test_sessions_hold_and_release_methods(self):
        server.SESSIONS.hold()
        self.assertEqual(server.SESSIONS.holds, 1)
        server.SESSIONS.release()
        self.assertEqual(server.SESSIONS.holds, 0)
        server.SESSIONS.release()
        self.assertEqual(server.SESSIONS.holds, 0)

    def test_close_all_closes_all_open_threads_and_unloads_models(self):
        tid1 = self.create_thread(model="qwen3-vl:4b")["id"]
        tid2 = self.create_thread(model="llava:7b")["id"]
        self.post_ndjson(f"/api/quickask/{tid1}/ask", {"question": "A"})
        self.post_ndjson(f"/api/quickask/{tid2}/ask", {"question": "B"})

        st, _, body = self.post_json("/api/quickask/close-all", {})
        self.assertEqual(st, 200)
        self.assertEqual(body, {"closed": 2})
        unloaded_models = {call[1] for call in self.residency_calls if call[0] == 0}
        self.assertEqual(unloaded_models, {"qwen3-vl:4b", "llava:7b"})

        # Idempotent second close-all
        st2, _, body2 = self.post_json("/api/quickask/close-all", {})
        self.assertEqual(st2, 200)
        self.assertEqual(body2, {"closed": 0})


class TestSecurityAndIds(_QuickAskTestCase):
    """AC 12: Cross-origin POST 403, Host check, Content-Type gate, no DELETE, bad IDs."""

    def test_cross_origin_and_sec_fetch_site_posts_return_403(self):
        tid = self.create_thread()["id"]
        endpoints = [
            ("/api/quickask", {"image": VALID_JPEG_B64, "thumbnail": VALID_THUMB_B64, "width": 10, "height": 10, "model": "qwen3-vl:4b"}),
            (f"/api/quickask/{tid}/ask", {"question": "hi"}),
            (f"/api/quickask/{tid}/stop", {}),
            (f"/api/quickask/{tid}/open", {}),
            (f"/api/quickask/{tid}/close", {}),
            ("/api/quickask/close-all", {}),
            ("/api/quickask/hold", {"hold": True}),
            (f"/api/quickask/{tid}/delete", {}),
        ]
        for path, payload in endpoints:
            raw = json.dumps(payload).encode("utf-8")
            with self.subTest(case="wrong_origin", path=path):
                st, _, _ = self.post_raw(
                    path,
                    raw,
                    headers={
                        "Content-Type": "application/json",
                        "Origin": "https://evil.example",
                    },
                    include_default_headers=False,
                )
                self.assertEqual(st, 403)

            with self.subTest(case="missing_origin", path=path):
                st, _, _ = self.post_raw(
                    path,
                    raw,
                    headers={"Content-Type": "application/json"},
                    include_default_headers=False,
                )
                self.assertEqual(st, 403)

            with self.subTest(case="sec_fetch_site_cross_site", path=path):
                st, _, _ = self.post_raw(
                    path,
                    raw,
                    headers={"Sec-Fetch-Site": "cross-site"},
                )
                self.assertEqual(st, 403)

        # Same-origin Sec-Fetch-Site is permitted
        st, _, body = self.post_json(
            "/api/quickask/hold",
            {"hold": True},
            headers={"Sec-Fetch-Site": "same-origin"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(body, {"holds": 1})

    def test_bad_host_on_get_and_bad_content_type_on_post_rejected(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.putrequest("GET", "/api/quickask/models", skip_host=True)
            conn.putheader("Host", "evil.example")
            conn.endheaders()
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 403)
        finally:
            conn.close()

        st, _, _ = self.post_raw(
            "/api/quickask/hold",
            b'{"hold": true}',
            headers={"Content-Type": "text/plain", "Origin": self._origin()},
            include_default_headers=False,
        )
        self.assertGreaterEqual(st, 400)
        self.assertLess(st, 500)

    def test_delete_http_verb_not_supported(self):
        tid = self.create_thread()["id"]
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("DELETE", f"/api/quickask/{tid}")
            resp = conn.getresponse()
            resp.read()
            self.assertGreaterEqual(resp.status, 400)
        finally:
            conn.close()
        # Thread still exists
        self.assertEqual(self.get_json(f"/api/quickask/{tid}")[0], 200)

    def test_bad_ids_return_404_for_get_and_400_for_post(self):
        bad_ids = [
            "A" * 32,          # uppercase hex
            "a" * 31,          # too short
            "a" * 33,          # too long
            "g" * 32,          # non-hex
            "not-a-valid-id",  # dashes / wrong length
        ]
        for bad in bad_ids:
            with self.subTest(bad_id=bad):
                gst, _, gbody = self.get_json(f"/api/quickask/{bad}")
                self.assertError(gst, gbody, 404, "not_found")
                self.assertEqual(self.get(f"/api/quickask/{bad}/image")[0], 404)
                self.assertEqual(self.get(f"/api/quickask/{bad}/thumb")[0], 404)

                for suffix, payload in (
                    ("ask", {"question": "hi"}),
                    ("stop", {}),
                    ("open", {}),
                    ("close", {}),
                    ("delete", {}),
                ):
                    pst, _, pbody = self.post_json(
                        f"/api/quickask/{bad}/{suffix}", payload
                    )
                    self.assertError(pst, pbody, 400, "invalid")


if __name__ == "__main__":
    unittest.main()
