"""Chat's web rounds: reading linked PDFs, and ending a message cleanly when the tool rounds run out.

A model that is still told it has web tools, on the round where they are withheld, writes its tool call as ordinary
text. Nothing parses it, so the markup used to reach the page as the whole reply.
"""
from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import agent
import server

PAGES = "## PDF page 1\nSeed in 500 uL.\n\n## PDF page 2\nDNA 250 ng.\n\n## PDF page 3\nDNA 0.5 ug."


def reply_stream(*packets):
    response = BytesIO(b"".join(json.dumps(packet).encode() + b"\n" for packet in packets))
    response.status = 200
    return Mock(), response


class LinkedPdfTest(unittest.TestCase):
    def fetch(self, text, body=b"%PDF-1.7 sample", **kwargs):
        with patch.object(agent, "http_get", return_value=("https://example.test/doc.pdf", "application/pdf", "utf-8", body)), \
             patch.object(agent, "DOCUMENT_READER", lambda kind, data: text):
            return agent.web_fetch("https://example.test/doc.pdf", **kwargs)

    def test_pdf_is_read_with_its_page_markers(self):
        text = self.fetch(PAGES, limit=3500)
        for marker in ("## PDF page 1", "## PDF page 2", "## PDF page 3"):
            self.assertIn(marker, text)
        self.assertIn("0.5 ug", text)

    def test_a_linked_pdf_keeps_its_last_page_at_chat_s_shorter_limit(self):
        long_pdf = "## PDF page 1\n" + "filler words " * 340 + "\n\n## PDF page 2\nThe closing fact."
        self.assertGreater(len(long_pdf), 3500)
        self.assertLess(len(long_pdf), agent.PDF_FETCH_LIMIT)
        self.assertIn("The closing fact.", self.fetch(long_pdf, limit=3500))

    def test_pdf_served_as_octet_stream_with_pdf_magic_is_read(self):
        with patch.object(agent, "http_get",
                          return_value=("https://example.test/doc.pdf", "application/octet-stream", "utf-8", b"%PDF-1.7 sample")), \
             patch.object(agent, "DOCUMENT_READER", lambda kind, data: PAGES):
            text = agent.web_fetch("https://example.test/doc.pdf", limit=3500)
        self.assertIn("## PDF page 3", text)
        self.assertIn("0.5 ug", text)

    def test_empty_scanned_pdf_raises_helpful_error(self):
        with self.assertRaisesRegex(ValueError, "scanned"):
            self.fetch("   \n  ")

    def test_an_oversized_pdf_is_refused_instead_of_read_truncated(self):
        with self.assertRaisesRegex(ValueError, "larger than"):
            self.fetch(PAGES, body=b"%PDF-" + b"x" * agent.PDF_WEB_LIMIT)

    def test_an_unreadable_type_is_still_refused(self):
        with patch.object(agent, "http_get", return_value=("https://example.test/a.zip", "application/zip", "utf-8", b"PK")):
            with self.assertRaisesRegex(ValueError, "Unsupported content type"):
                agent.web_fetch("https://example.test/a.zip")


class WebRoundsTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        usage_file = patch.object(server, "USAGE_FILE", Path(folder.name) / "usage.sqlite3")
        usage_file.start()
        self.addCleanup(usage_file.stop)
        self.handler = server.ChatHandler.__new__(server.ChatHandler)
        self.handler.headers_for = Mock()
        self.handler.wfile = BytesIO()

    def run_chat(self, *streams):
        bodies = []
        pending = list(streams)

        def request(_method, _path, body, **_kwargs):
            bodies.append(json.loads(body))
            return pending.pop(0)

        with patch.object(server, "ollama_request", side_effect=request), \
             patch.object(server, "web_search", return_value="A result"):
            self.handler.relay_chat_with_web([{"role": "user", "content": "Check this"}], False, "", None, "on")
        return bodies, self.handler.wfile.getvalue().decode()

    def test_the_last_round_withdraws_the_tools_and_says_so(self):
        call = {"function": {"name": "web_search", "arguments": {"query": "q"}}}
        searching = [reply_stream({"message": {"tool_calls": [call]}}, {"done": True}) for _ in range(3)]
        bodies, page = self.run_chat(*searching, reply_stream({"message": {"content": "The answer."}}, {"done": True}))
        self.assertEqual(len(bodies), 4)
        for body in bodies[:3]:
            self.assertIn("tools", body)
            self.assertNotIn(server.LAST_ROUND_NOTE, body["messages"][0]["content"])
        self.assertNotIn("tools", bodies[3])
        self.assertIn(server.LAST_ROUND_NOTE, bodies[3]["messages"][0]["content"])
        self.assertIn("The answer.", page)

    def test_a_tool_call_written_as_text_never_reaches_the_page(self):
        leak = "<tool_call>\n<function=web_fetch>\n<parameter=url>https://example.test/a.pdf</parameter>\n</function>\n</tool_call>"
        _, page = self.run_chat(reply_stream({"message": {"content": leak}}, {"done": True}))
        self.assertNotIn("<tool_call", page)
        self.assertNotIn("<function=", page)
        self.assertIn(server.TOOL_LEAK_NOTE, page)

    def test_split_token_tool_markup_and_short_preamble_never_leak_partial_tag(self):
        # Mirrors Qwen's exact failure: a short preamble followed by token-by-token <tool_call> markup.
        stream = reply_stream(
            {"message": {"content": "I'll pull the full protocol text before answering.\n\n"}},
            {"message": {"content": "<"}},
            {"message": {"content": "tool"}},
            {"message": {"content": "_call>\n<function=web_fetch>"}},
            {"message": {"content": "</tool_call>"}},
            {"done": True},
        )
        _, page = self.run_chat(stream)
        text = "".join(json.loads(line).get("message", {}).get("content", "") for line in page.splitlines())
        self.assertNotIn("<tool", text)
        self.assertNotIn("<function", text)
        self.assertNotIn("<", text)
        self.assertIn(server.TOOL_LEAK_NOTE, text)

    def test_chat_web_fetch_preserves_full_multipage_pdf_beyond_4000_chars(self):
        long_pdf = "## PDF page 1\n" + ("Method line.\n" * 400) + "\n## PDF page 2\nDNA 250 ng.\n\n## PDF page 3\nDNA 0.5 ug final row."
        self.assertGreater(len(long_pdf), 4200)
        call = {"function": {"name": "web_fetch", "arguments": {"url": "https://example.test/sop.pdf"}}}
        with patch.object(agent, "http_get",
                          return_value=("https://example.test/sop.pdf", "application/pdf", "utf-8", b"%PDF-1.7 sop")), \
             patch.object(agent, "DOCUMENT_READER", lambda kind, data: long_pdf):
            bodies, page = self.run_chat(
                reply_stream({"message": {"tool_calls": [call]}}, {"done": True}),
                reply_stream({"message": {"content": "Page 2 uses 250 ng; Page 3 uses 0.5 ug."}}, {"done": True}),
            )
        tool_messages = [m for m in bodies[1]["messages"] if m.get("role") == "tool"]
        self.assertEqual(len(tool_messages), 1)
        self.assertIn("## PDF page 3", tool_messages[0]["content"])
        self.assertIn("DNA 0.5 ug final row.", tool_messages[0]["content"])
        self.assertIn("Page 2 uses 250 ng", page)

    def test_an_ordinary_reply_is_untouched(self):
        stream = reply_stream(
            {"message": {"content": "Plain prose about <"}},
            {"message": {"content": "angle> brackets and a <"}},
            {"done": True},
        )
        _, page = self.run_chat(stream)
        text = "".join(json.loads(line).get("message", {}).get("content", "") for line in page.splitlines())
        self.assertEqual(text, "Plain prose about <angle> brackets and a <")
        self.assertNotIn(server.TOOL_LEAK_NOTE, text)


if __name__ == "__main__":
    unittest.main()
