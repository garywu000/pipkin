"""Quick Ask HTTP, screenshot storage, Ollama streams, and server holds."""

import base64
from contextlib import closing
import http.client
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import socket
import stat
import sys
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread
import time
import unittest
from unittest.mock import Mock, patch

import quickask
import server


VISION = "qwen3-vl:4b"
THINKER = "a-vision-thinker"
IMAGE = b"\xff\xd8\xffscreenshot"
THUMB = b"\xff\xd8\xffthumbnail"
CAPTURE = dict(image=base64.b64encode(IMAGE).decode(), thumbnail=base64.b64encode(THUMB).decode(),
               width=640, height=420, model=VISION)
NOT_FOUND = "0" * 32


class OllamaResponse:
    status = 200

    def __init__(self, packets):
        self.packets = packets

    def __iter__(self):
        for packet in self.packets:
            yield json.dumps(packet).encode() + b"\n"

    def close(self):
        pass


def reply(content="Answer"):
    return [{"message": {"content": content}}, {"done": True, "prompt_eval_count": 10, "eval_count": 3}]


class QuickAskTest(unittest.TestCase):
    def replace(self, name, **kwargs):
        patcher = patch.object(server, name, **kwargs)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.store = self.replace("QUICK_ASK_STORE", new=quickask.Store(root / "quickask"))
        self.replace("SETTINGS_FILE", new=root / "settings.json")
        self.replace("USAGE_FILE", new=root / "usage.sqlite3")
        self.sessions = self.replace("SESSIONS", new=server.BrowserSessions())
        self.residency = self.replace("QUICK_ASK", new=server.new_quick_ask_residency())
        self.replace("_QUICK_ASK_CAPABILITIES", new={})
        self.generation_lock = self.replace("GENERATION", new=Lock())
        self.ensure_loaded = patch.object(self.sessions, "ensure_loaded", side_effect=AssertionError("Main model load"))
        self.addCleanup(self.ensure_loaded.stop)
        self.ensure_loaded.start()
        self.tags = [
            dict(name=VISION, digest="vision", size=3_300_000_000),
            dict(name=THINKER, digest="thinking", size=1),
            dict(name="text", digest="text", size=5),
            dict(name="cloud:cloud", size=5),
            dict(name="remote", remote_model="some-model", size=5),
            dict(name="hosted", remote_host="some-host", size=5),
            dict(name="missing-size"),
        ]
        self.installed = self.replace("installed_models", return_value=self.tags)
        self.capabilities = self.replace("model_capabilities", side_effect={
            VISION: ["vision"], THINKER: ["vision", "thinking"], "text": ["completion"],
        }.__getitem__)
        self.running = set()
        self.replace("running_models", side_effect=lambda: [{"name": name} for name in self.running])
        self.pressure = self.replace("memory_pressure", return_value="normal")
        self.unload = self.replace("set_residency", side_effect=self.unload_model)
        self.packets = lambda: reply()
        self.real_ollama_request = server.ollama_request
        self.ollama = self.replace("ollama_request", side_effect=self.chat)
        self.tcp = True
        try:
            self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
        except PermissionError:
            # Exercise the same HTTP parser, handler, and streaming I/O on sandboxes that prohibit bind().
            self.tcp = False
            self.httpd = ThreadingHTTPServer(("127.0.0.1", 8765), server.ChatHandler, bind_and_activate=False)
            self.httpd.server_port = 8765
        self.addCleanup(self.httpd.server_close)
        if self.tcp:
            thread = Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            self.addCleanup(thread.join, 2)
            self.addCleanup(self.httpd.shutdown)
        self.port = self.httpd.server_port

    def unload_model(self, keep_alive, model, num_ctx):
        self.running.discard(model)
        return True

    def chat(self, method, path, body, timeout):
        self.assertEqual((method, path), ("POST", "/api/chat"))
        self.running.add(json.loads(body)["model"])
        return Mock(sock=None), OllamaResponse(self.packets())

    def connection(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=4)
        self.addCleanup(connection.close)
        if not self.tcp:
            client, peer = socket.socketpair()
            client.settimeout(4)
            connection.sock = client
            self.httpd.process_request(peer, ("127.0.0.1", 12345))
        return connection

    def request(self, path="", payload=None, *, headers=None, raw=None):
        connection = self.connection()
        headers = dict(headers or {})
        if payload is None and raw is None:
            connection.request("GET", "/api/quickask" + path, headers=headers)
        else:
            headers.setdefault("Origin", f"http://127.0.0.1:{self.port}")
            headers.setdefault("Content-Type", "application/json")
            connection.request("POST", "/api/quickask" + path,
                               json.dumps(payload) if raw is None else raw, headers)
        return connection, connection.getresponse()

    def json(self, path="", payload=None, status=200, **kwargs):
        connection, response = self.request(path, payload, **kwargs)
        with closing(connection), response:
            self.assertEqual(response.status, status)
            return json.load(response)

    def error(self, status, code, path="", payload=None, **kwargs):
        result = self.json(path, payload, status, **kwargs)
        self.assertEqual(set(result), {"error", "code"})
        self.assertEqual(result["code"], code)
        self.assertTrue(result["error"].endswith("."))

    def create(self, **changes):
        result = self.json(payload=dict(CAPTURE, **changes))
        self.assertEqual(result["id"], result["thread"]["id"])
        return "/" + result["id"]

    def ask(self, path, **payload):
        connection, response = self.request(path + "/ask", payload)
        with closing(connection), response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader("Content-Type"), "application/x-ndjson; charset=utf-8")
            return [json.loads(line) for line in response]

    def test_models_filters_local_vision_and_caches_by_digest(self):
        result = self.json("/models")
        self.assertEqual(result, dict(ollama="ready", default=VISION, think=False, brief=False, models=[
            dict(name=THINKER, size=1, thinking=True), dict(name=VISION, size=3_300_000_000, thinking=False),
        ]))
        self.assertEqual(self.capabilities.call_count, 3)
        server.update_settings_file(quick_ask_model=THINKER, quick_ask_think=True)
        self.assertEqual(self.json("/models")["default"], THINKER)
        self.assertEqual(self.capabilities.call_count, 3)
        self.tags[0]["digest"] = "updated"
        self.json("/models")
        self.assertEqual(self.capabilities.call_count, 4)
        server.update_settings_file(quick_ask_model="unknown")
        self.tags.pop(0)
        self.assertEqual(self.json("/models")["default"], THINKER)
        self.installed.side_effect = ConnectionRefusedError
        self.assertEqual(self.json("/models"), dict(ollama="offline", models=[], default=None, think=False))

    def test_capture_validation_and_private_storage(self):
        for part in ("image", "thumbnail"):
            limit = server.MAX_IMAGE_LENGTH if part == "image" else 200_000
            for bad in ("!!!!", "YWJj", None, CAPTURE[part] + "=", "A" * (limit + 1)):
                with self.subTest(part=part, length=len(bad) if isinstance(bad, str) else None):
                    self.error(400, "invalid", payload=dict(CAPTURE, **{part: bad}))
        for bad in (dict(width=True), dict(height=0), dict(width=20_001), dict(height=2.2),
                    dict(model=""), dict(model="x" * 201), dict(model=None)):
            self.error(400, "invalid", payload=dict(CAPTURE, **bad))
        self.error(400, "invalid", payload={key: value for key, value in CAPTURE.items() if key != "model"})
        self.error(400, "invalid", raw=b"{}", headers={
            "Content-Length": str(server.QUICK_ASK_REQUEST_LIMIT + 1),
        })
        path = self.create()
        folder = self.store.root / path[1:]
        self.assertEqual({item.name for item in folder.iterdir()}, {"image.jpg", "thumb.jpg", "thread.json"})
        if sys.platform != "win32":
            for private_dir in (self.store.root, folder):
                self.assertEqual(stat.S_IMODE(private_dir.stat().st_mode), 0o700)
            for item in folder.iterdir():
                self.assertEqual(stat.S_IMODE(item.stat().st_mode), 0o600)

    def test_auto_question_stream_and_history_while_agent_holds_generation(self):
        path = self.create()
        self.packets = lambda: reply("# **Result**\nThe next line.")
        with self.generation_lock:
            stream = self.ask(path, question="")
        self.assertEqual(stream[:3], [
            {"type": "status", "value": "loading"}, {"type": "status", "value": "answering"},
            {"type": "delta", "content": "# **Result**\nThe next line."},
        ])
        model_body = json.loads(self.ollama.call_args.args[2])
        self.assertEqual(model_body, dict(model=VISION, stream=True, keep_alive="10m", options={"num_ctx": quickask.CONTEXT},
                                         messages=[dict(role="system", content=quickask.QUICK_ASK_SYSTEM),
                                                   dict(role="user", content=quickask.DEFAULT_QUESTION,
                                                        images=[CAPTURE["image"]])]))
        thread = self.json(path)
        user, assistant = thread["messages"]
        self.assertEqual((user["role"], user["content"], user["auto"]), ("user", "", True))
        self.assertEqual(thread["title"], "Result")
        self.assertEqual(stream[3], dict(type="done", message=assistant, title="Result", usage=dict(input=10, output=3)))
        self.assertEqual(server.token_usage(), {"input": 10, "output": 3})
        self.assertIsNone(self.sessions.active_socket)
        self.assertFalse(assistant["stopped"])
        self.error(400, "invalid", path + "/ask", {"question": ""})
        self.ask(path, question="And?")
        sent = json.loads(self.ollama.call_args.args[2])["messages"]
        self.assertEqual(len(sent), 4)
        self.assertIn("images", sent[1])
        self.assertNotIn("images", sent[3])

    def test_auto_title_skips_fences_and_keeps_currency(self):
        for answer, expected in (("```\nMeeting moved to Thursday\n```", "Meeting moved to Thursday"),
                                 ("Revenue rose from $12k to $31k.", "Revenue rose from $12k to $31k."),
                                 ("We need $x$ such that $2x = 8$.", "We need x such that 2x = 8."),
                                 ("```\n```", "Quick Ask")):
            path = self.create()
            self.packets = lambda answer=answer: reply(answer)
            self.ask(path, question="")
            self.assertEqual(self.json(path)["title"], expected)

    def test_think_settings_persist_and_switch_unloads_previous_model(self):
        path = self.create()
        question = "  Explain   " + "x" * 100
        self.ask(path, question=question, think=True)
        self.assertNotIn("think", json.loads(self.ollama.call_args.args[2]))
        self.packets = lambda: [{"message": {"thinking": "Plan", "content": "Answer"}, "done": True}]
        stream = self.ask(path, model=THINKER, question="More?")
        self.assertTrue(json.loads(self.ollama.call_args.args[2])["think"])
        self.assertIn(dict(type="thinking", content="Plan"), stream)
        self.assertEqual(stream[-1]["message"]["thinking"], "Plan")
        self.assertEqual(stream[-1]["title"], "Explain " + "x" * 71 + "…")
        self.unload.assert_called_once_with(0, VISION, quickask.CONTEXT)
        saved = json.loads(server.SETTINGS_FILE.read_text())
        self.assertEqual((saved["quick_ask_model"], saved["quick_ask_think"]), (THINKER, True))
        self.assertEqual(self.json(path)["model"], THINKER)
        self.assertEqual(self.json("/models")["default"], THINKER)

    def test_preflight_errors_and_critical_memory_only_blocks_loads(self):
        path = self.create()
        for payload in ({}, {"question": "x" * 4001}, {"question": "a", "think": 0}, {"question": "a", "model": False}):
            self.error(400, "invalid", path + "/ask", payload)
        self.error(422, "not_vision", path + "/ask", {"question": "a", "model": "text"})
        self.pressure.return_value = "critical"
        self.error(503, "memory_critical", path + "/ask", {"question": "a"})
        self.ollama.assert_not_called()
        self.assertEqual(self.json(path)["messages"], [])
        self.running.add(VISION)
        self.assertEqual(self.ask(path, question="a")[0], {"type": "status", "value": "answering"})
        self.installed.side_effect = ConnectionRefusedError
        self.error(503, "ollama_offline", path + "/ask", {"question": "a"})

    def start_partial(self, path):
        stopped = Event()
        self.addCleanup(stopped.set)

        def packets():
            yield {"message": {"content": "Partial"}}
            if not stopped.wait(4):
                raise AssertionError("The Ollama connection did not close.")

        self.ollama.side_effect = lambda *args, **kwargs: (
            Mock(sock=None, **{"close.side_effect": stopped.set}), OllamaResponse(packets()),
        )
        connection, response = self.request(path + "/ask", {"question": "Question"})
        self.addCleanup(response.close)
        self.assertEqual(response.status, 200)
        for expected in ("status", "status", "delta"):
            self.assertEqual(json.loads(response.readline())["type"], expected)
        return connection, response, stopped

    def test_retry_replaces_the_last_answer_and_keeps_the_question(self):
        path = self.create()
        self.ask(path, question="Solve it")
        self.error(400, "invalid", path + "/ask", {"question": "", "retry": "yes"})
        self.packets = lambda: reply("Second answer")
        events = self.ask(path, question="", retry=True)
        self.assertEqual(events[-1]["type"], "done")
        messages = self.json(path)["messages"]
        self.assertEqual([(m["role"], m["content"]) for m in messages],
                         [("user", "Solve it"), ("assistant", "Second answer")])
        sent = json.loads(self.ollama.call_args.args[2])["messages"]
        self.assertEqual([m["role"] for m in sent], ["system", "user"])

    def test_retry_keeps_the_old_answer_until_a_new_one_arrives(self):
        path = self.create()
        self.ask(path, question="Solve it")
        self.error(400, "invalid", path + "/ask", {"question": "Other", "retry": True})
        self.packets = lambda: [{"done": True}]  # The retry produces nothing.
        events = self.ask(path, question="", retry=True)
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual([(m["role"], m["content"]) for m in self.json(path)["messages"]],
                         [("user", "Solve it"), ("assistant", "Answer")])

    def test_close_after_first_tokens_keeps_the_partial_answer(self):
        path = self.create()
        connection, response, _ = self.start_partial(path)
        self.json(path + "/close", {})
        with closing(connection), response:
            terminal, = [json.loads(line) for line in response]
        self.assertEqual(terminal["code"], "stopped")
        self.assertEqual(self.json(path)["messages"][-1]["content"], "Partial")

    def test_failed_capability_lookup_is_not_cached(self):
        self.capabilities.side_effect = lambda name: server.FailedLookup()
        self.assertEqual(self.json("/models")["models"], [])
        self.capabilities.side_effect = {VISION: ["vision"], THINKER: ["vision", "thinking"], "text": []}.__getitem__
        self.assertEqual([m["name"] for m in self.json("/models")["models"]], [THINKER, VISION])

    def test_main_chat_leaves_a_model_quick_ask_is_using(self):
        path = self.create()
        self.json(path + "/open", {})
        self.sessions.loaded_key = (VISION, 4096)
        self.assertTrue(self.sessions.unload())
        self.unload.assert_not_called()
        self.assertIsNone(self.sessions.loaded_key)
        self.json(path + "/close", {})
        self.unload.assert_not_called()  # Not loaded in this fake Ollama, so nothing to unload.

    def test_stopped_retry_keeps_the_finished_answer(self):
        path = self.create()
        self.ask(path, question="Solve it")
        connection, response, _ = self.start_partial_retry(path)
        self.assertEqual(self.json(path + "/stop", {}), {"stopped": True})
        with closing(connection), response:
            [json.loads(line) for line in response]
        self.assertEqual([m["content"] for m in self.json(path)["messages"]], ["Solve it", "Answer"])

    def start_partial_retry(self, path):
        stopped = Event()
        self.addCleanup(stopped.set)

        def packets():
            yield {"message": {"content": "Part"}}
            stopped.wait(4)

        self.ollama.side_effect = lambda *args, **kwargs: (
            Mock(sock=None, **{"close.side_effect": stopped.set}), OllamaResponse(packets()))
        connection, response = self.request(path + "/ask", {"question": "", "retry": True})
        self.addCleanup(response.close)
        while json.loads(response.readline())["type"] != "delta":
            pass
        return connection, response, stopped

    def test_close_while_checking_models_cancels_the_ask(self):
        path = self.create()
        self.ask(path, question="First")
        self.json(path + "/open", {})
        real = server.quick_ask_models_starting_ollama

        def slow_models(*args, **kwargs):
            self.json(path + "/close", {})  # The card closes while models are being checked.
            return real(*args, **kwargs)

        self.replace("quick_ask_models_starting_ollama", side_effect=slow_models)
        self.error(409, "closed", path + "/ask", {"question": "Second"})
        self.assertEqual(len(self.json(path)["messages"]), 2)
        self.assertNotIn(path[1:], self.residency.open_threads)

    def test_stop_while_checking_models_cancels_the_ask(self):
        path = self.create()
        real = server.quick_ask_models_starting_ollama

        def slow_models(*args, **kwargs):
            self.json(path + "/stop", {})  # Stop is pressed before the reply has started.
            return real(*args, **kwargs)

        self.replace("quick_ask_models_starting_ollama", side_effect=slow_models)
        self.error(409, "stopped", path + "/ask", {"question": "First"})
        self.assertEqual(self.json(path)["messages"], [])

    def test_full_context_is_reported_as_cut_off(self):
        path = self.create()
        self.packets = lambda: [{"message": {"content": "Half an"}}, {"done": True, "done_reason": "length"}]
        events = self.ask(path, question="Solve")
        self.assertEqual((events[-1]["type"], events[-1]["code"]), ("error", "too_long"))
        saved = self.json(path)["messages"][-1]
        self.assertEqual((saved["content"], saved["stopped"]), ("Half an", True))

    def test_thinking_models_get_a_bigger_context(self):
        self.ask(self.create(model=THINKER), question="Solve", model=THINKER)
        self.assertEqual(json.loads(self.ollama.call_args.args[2])["options"]["num_ctx"], quickask.THINKING_CONTEXT)

    def test_brief_mode_adds_the_short_answer_instruction_and_is_remembered(self):
        path = self.create()
        self.ask(path, question="Solve", brief=True)
        system = json.loads(self.ollama.call_args.args[2])["messages"][0]["content"]
        self.assertTrue(system.endswith(quickask.QUICK_ASK_BRIEF))
        self.assertIs(json.loads(server.SETTINGS_FILE.read_text())["quick_ask_brief"], True)
        self.ask(path, question="Why?")   # no flag: the saved choice applies
        self.assertIn(quickask.QUICK_ASK_BRIEF, json.loads(self.ollama.call_args.args[2])["messages"][0]["content"])
        self.ask(path, question="More", brief=False)
        self.assertEqual(json.loads(self.ollama.call_args.args[2])["messages"][0]["content"], quickask.QUICK_ASK_SYSTEM)
        self.error(400, "invalid", path + "/ask", {"question": "x", "brief": "yes"})

    def test_retry_needs_a_question_to_repeat(self):
        path = self.create()
        self.error(400, "invalid", path + "/ask", {"question": "", "retry": True})

    def test_busy_and_stop_saves_partial_message(self):
        path = self.create()
        connection, response, _ = self.start_partial(path)
        self.error(409, "busy", path + "/ask", {"question": "Again"})
        self.assertEqual(self.json(path + "/stop", {}), {"stopped": True})
        with closing(connection), response:
            terminal, = [json.loads(line) for line in response]
        self.assertEqual((terminal["type"], terminal["code"]), ("error", "stopped"))
        self.assertEqual(terminal["message"], self.json(path)["messages"][-1])
        self.assertEqual((terminal["message"]["content"], terminal["message"]["stopped"]), ("Partial", True))
        self.assertEqual(self.json(path + "/stop", {}), {"stopped": False})

    def test_disconnect_interrupts_ollama_during_a_token_gap(self):
        path = self.create()
        connection, response, stopped = self.start_partial(path)
        response.close()
        connection.close()
        self.assertTrue(stopped.wait(2))
        with self.residency.lock:
            self.assertTrue(self.residency.lock.wait_for(lambda: not self.residency.active, timeout=2))
        self.assertTrue(self.json(path)["messages"][-1]["stopped"])

    def test_ollama_errors_stream_one_terminal_and_keep_partial(self):
        path = self.create()
        self.packets = lambda: [{"message": {"thinking": "Plan"}}, {"error": "failed to compute"}]
        stream = self.ask(path, question="Explain")
        self.assertEqual([line["type"] for line in stream], ["status", "status", "thinking", "error"])
        self.assertEqual(stream[-1]["code"], "model_glitch")
        self.assertEqual(stream[-1]["message"]["thinking"], "Plan")
        self.assertTrue(stream[-1]["message"]["stopped"])
        self.packets = lambda: [{"error": "Failed"}]
        stream = self.ask(path, question="Again")
        self.assertEqual(stream[-1]["code"], "ollama_error")
        self.assertIsNone(stream[-1]["message"])
        self.assertEqual(len(self.json(path)["messages"]), 3)

    def test_unload_respects_main_and_other_open_threads(self):
        first, second = self.create(), self.create()
        self.ask(first, question="One")
        self.ask(second, question="Two")
        self.assertEqual(self.json(first + "/close", {}), dict(unloaded=False, reason="in_use_by_other"))
        self.sessions.loaded_key = (VISION.upper(), 8192)
        self.assertEqual(self.json(second + "/close", {}), dict(unloaded=False, reason="in_use_by_main"))
        self.sessions.loaded_key = None
        with self.generation_lock, patch.object(server, "current", return_value={"model": VISION.upper()}):
            self.assertEqual(self.json(second + "/close", {}), dict(unloaded=False, reason="in_use_by_main"))
        self.unload.assert_not_called()
        self.assertEqual(self.json(second + "/close", {}), dict(unloaded=True, reason="unloaded"))
        self.unload.assert_called_once_with(0, VISION, quickask.CONTEXT)
        self.assertEqual(self.json(second + "/close", {}), dict(unloaded=False, reason="not_loaded"))

    def test_last_open_view_can_release_deferred_unload_without_a_send(self):
        first, second = self.create(), self.create()
        self.ask(first, question="One")
        self.json(second + "/open", {})
        self.assertEqual(self.json(first + "/close", {})["reason"], "in_use_by_other")
        self.assertEqual(self.json(second + "/close", {})["reason"], "unloaded")
        self.unload.assert_called_once_with(0, VISION, quickask.CONTEXT)

    def test_close_during_load_defers_unload_until_generation_unwinds(self):
        path = self.create()
        loading, unwind = Event(), Event()
        self.addCleanup(unwind.set)

        def chat(*args, **kwargs):
            loading.set()
            unwind.wait(4)
            return self.chat(*args, **kwargs)

        self.ollama.side_effect = chat
        connection, response = self.request(path + "/ask", {"question": "Question"})
        with closing(connection), response:
            self.assertEqual(json.loads(response.readline()), {"type": "status", "value": "loading"})
            self.assertTrue(loading.wait(2))
            self.assertEqual(self.json(path + "/close", {}), dict(unloaded=False, reason="pending"))
            self.unload.assert_not_called()
            unwind.set()
            terminal, = [json.loads(line) for line in response]
            self.assertEqual(terminal["code"], "stopped")
        self.unload.assert_called_once_with(0, VISION, quickask.CONTEXT)
        # Closed before any answer: the empty capture is not kept in history.
        self.error(404, "not_found", path)

    @unittest.skipIf(sys.platform == "win32", "Quick Ask is Mac-only; Windows doesn't wake a blocked recv on shutdown")
    def test_stop_interrupts_socket_before_ollama_response_headers(self):
        path = self.create()
        ollama, peer = socket.socketpair()
        self.addCleanup(ollama.close)
        self.addCleanup(peer.close)
        waiting = Event()
        # Use the real helper with a fake Ollama socket and a load that never sends headers.
        self.ollama.side_effect = self.real_ollama_request
        client = Mock(sock=ollama)

        def getresponse():
            waiting.set()
            self.assertEqual(ollama.recv(1), b"")
            raise http.client.RemoteDisconnected()

        client.getresponse.side_effect = getresponse
        with patch.object(server.http.client, "HTTPConnection", side_effect=[http.client.HTTPConnection(
                "127.0.0.1", self.port, timeout=4), client]):
            connection, response = self.request(path + "/ask", {"question": "Question"})
            self.assertTrue(waiting.wait(2))
        with closing(connection), response:
            self.assertEqual(self.json(path + "/stop", {}), {"stopped": True})
            self.assertEqual([line["code"] for line in map(json.loads, response) if line["type"] == "error"],
                             ["stopped"])
        client.close.assert_called()

    def test_history_images_cap_and_corrupt_threads(self):
        with patch.object(quickask, "now_ms", side_effect=range(quickask.THREAD_CAP)):
            oldest = self.create()
            self.json(oldest + "/open", {})
            for _ in range(1, quickask.THREAD_CAP):
                self.store.create(IMAGE, THUMB, 1, 1, VISION, server.write_private_file)
        items = self.json("/history")["items"]
        self.assertEqual(len(items), quickask.THREAD_CAP)
        oldest_closed = next(item["id"] for item in reversed(items) if item["id"] != oldest[1:])
        latest = self.create()
        self.ask(latest, question="Name   this")
        self.assertEqual(len(self.json("/history")["items"]), quickask.THREAD_CAP)
        self.error(404, "not_found", "/" + oldest_closed)
        self.assertEqual(self.json(oldest)["id"], oldest[1:])
        thread = self.json(latest)
        self.assertEqual(self.json("/history")["items"][0],
                         dict(id=thread["id"], title="Name this", model=VISION, created=thread["created"],
                              updated=thread["updated"], turns=1, preview="Answer"))
        for name, expected in (("image", IMAGE), ("thumb", THUMB)):
            connection, response = self.request(latest + "/" + name)
            with closing(connection), response:
                self.assertEqual(response.getheader("Content-Type"), "image/jpeg")
                self.assertEqual(response.read(), expected)
        self.json(oldest + "/close", {})
        self.error(404, "not_found", oldest)  # Never answered: dropped when closed.
        victim = "/" + self.json("/history")["items"][1]["id"]
        (self.store.root / victim[1:] / "thread.json").write_text('{"messages": [}')
        self.error(404, "not_found", victim)
        self.error(404, "not_found", victim + "/thumb")
        self.assertEqual(len(self.json("/history")["items"]), quickask.THREAD_CAP - 2)
        self.assertEqual(self.json(latest + "/delete", {}), {"ok": True})
        self.unload.assert_called_once_with(0, VISION, quickask.CONTEXT)
        self.assertFalse((self.store.root / latest[1:]).exists())

    def test_hold_and_close_all_keep_manager_idle_until_last_release(self):
        self.assertEqual(self.json("/hold", {"hold": True}), {"holds": 1})
        self.assertEqual(self.json("/hold", {"hold": True}), {"holds": 2})
        self.sessions.last_close = time.monotonic() - 100
        shutdown = Event()
        worker = Thread(target=self.sessions.manage_model, args=(shutdown.set,), daemon=True)
        worker.start()
        with patch.object(server, "model_status") as status:
            self.assertFalse(shutdown.wait(0.1))
            path = self.create()
            self.ask(path, question="Question")
            self.assertEqual(self.json("/hold", {"hold": False}), {"holds": 1})
            self.assertEqual(self.json("/hold", {"hold": False}), {"holds": 0})
            self.assertEqual(self.json("/hold", {"hold": False}), {"holds": 0})
            self.assertFalse(shutdown.wait(0.1))
            self.assertEqual(self.json("/close-all", {}), {"closed": 1})
            self.assertEqual(self.json("/close-all", {}), {"closed": 0})
            self.assertLess(time.monotonic() - self.sessions.last_close, 1)
            self.assertFalse(shutdown.wait(0.1))
            with self.sessions.changed:
                self.sessions.last_close -= 100
                self.sessions.changed.notify_all()
            self.assertTrue(shutdown.wait(2))
            status.assert_not_called()
        worker.join(2)
        self.unload.assert_called_once_with(0, VISION, quickask.CONTEXT)

    def test_shutdown_closes_open_threads_and_stops_streams(self):
        path = self.create()
        connection, response, stopped = self.start_partial(path)
        with closing(connection), response:
            self.assertEqual(self.residency.close_all(shutdown=True), 1)
            self.assertTrue(stopped.is_set())
            self.assertEqual(json.loads(response.readline())["code"], "stopped")
        self.assertEqual(self.sessions.quick_ask_holds, 0)

    def test_origin_host_body_gate_and_id_errors(self):
        for header, value in (("Origin", "https://example.com"), ("Sec-Fetch-Site", "cross-site"),
                              ("Host", "localhost:8765"), ("Content-Type", "text/plain")):
            self.error(403, "forbidden", "/hold", {"hold": True}, headers={header: value})
        self.error(403, "forbidden", "/models", headers={"Host": "localhost:8765"})
        self.error(400, "invalid", "/hold", raw=b"{")
        self.error(400, "invalid", "/hold", {"hold": 1})
        for name in ("../settings.json", "1234", "A" * 32):
            self.error(404, "not_found", "/" + name)
            self.error(400, "invalid", "/" + name + "/open", {})
        for action in ("ask", "open", "close", "stop", "delete"):
            self.error(404, "not_found", "/" + NOT_FOUND + "/" + action, {"question": ""} if action == "ask" else {})

    def test_post_requires_one_numeric_content_length(self):
        for lengths in ((), ("2", "2"), ("+2",), ("2, 2",)):
            with closing(self.connection()) as connection:
                connection.putrequest("POST", "/api/quickask/hold")
                connection.putheader("Origin", f"http://127.0.0.1:{self.port}")
                connection.putheader("Content-Type", "application/json")
                for length in lengths:
                    connection.putheader("Content-Length", length)
                connection.endheaders()
                with connection.getresponse() as response:
                    self.assertEqual(response.status, 400)
                    self.assertEqual(json.load(response)["code"], "invalid")


class ResidencyTest(unittest.TestCase):
    def make(self, running, set_residency, **kwargs):
        return quickask.Residency(running, set_residency, lambda model: False, Mock(), Mock(), **kwargs)

    def test_unload_does_not_hold_the_lock_while_ollama_answers(self):
        entered, release = Event(), Event()

        def slow_unload(*args):
            entered.set()
            release.wait(4)
            return True

        residency = self.make(lambda: [{"name": VISION}], slow_unload)
        worker = Thread(target=residency.unload, args=(VISION,))
        worker.start()
        self.assertTrue(entered.wait(2))
        self.assertTrue(residency.lock.acquire(timeout=1))  # /stop for another thread is not blocked.
        residency.lock.release()
        release.set()
        worker.join(2)

    def test_cancelled_load_is_unloaded_when_it_appears(self):
        listed = []
        unloaded = Event()
        residency = self.make(lambda: listed, lambda *args: unloaded.set() or True, recheck_delays=(0.05, 0.05))
        generation, _ = residency.start("t", VISION, VISION)
        self.assertEqual(residency.close("t"), "pending")  # Closed during the load.
        residency.finish("t", generation)  # Deferred unload: Ollama doesn't list the model yet.
        self.assertFalse(unloaded.is_set())
        listed.append({"name": VISION})  # Ollama finishes the load a moment later.
        self.assertTrue(unloaded.wait(2))

    def test_recheck_gives_up_when_the_model_is_used_again(self):
        listed = []
        unloaded = Event()
        residency = self.make(lambda: listed, lambda *args: unloaded.set() or True, recheck_delays=(0.05,))
        generation, _ = residency.start("t", VISION, VISION)
        residency.close("t")
        residency.finish("t", generation)
        residency.start("u", VISION, VISION)
        listed.append({"name": VISION})
        self.assertFalse(unloaded.wait(0.3))

    def test_old_recheck_leaves_a_newer_deferred_unload(self):
        listed, unloaded = [], []
        residency = self.make(lambda: listed, lambda *args: unloaded.append(args) or True, recheck_delays=(0.05,) * 6)
        first, _ = residency.start("t", VISION, VISION)
        residency.close("t")
        residency.finish("t", first)          # recheck job starts
        second, _ = residency.start("u", VISION, VISION)
        residency.close("u")                  # deferred: "u" is still answering
        time.sleep(0.2)                       # the old job looks while "u" unwinds
        listed.append({"name": VISION})
        residency.finish("u", second)         # the newer owner's unload still happens
        self.assertTrue(unloaded)
