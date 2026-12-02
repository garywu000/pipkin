from collections import Counter
from html.parser import HTMLParser
from http.server import HTTPServer
from io import BytesIO
from pathlib import Path
import re
import unittest
from unittest.mock import Mock, patch
from urllib.parse import unquote, urlsplit

import server


DIST = Path(__file__).resolve().parents[1] / "dist"

# Entries are (file name, exact source line), with one entry per sink.
HTML_SINK_ALLOWLIST = ()
DYNAMIC_ID_ALLOWLIST = {
    ("chat.js", "hp-sub-"),  # byId("hp-sub-" + key) selects the harness sub-view.
}

HTML_SINK = re.compile(
    r"\.\s*(?:innerHTML|outerHTML)\s*=(?!=|>)|\binsertAdjacentHTML\s*\("
)
EXTERNAL_CSS_URL = re.compile(r"""(?:\burl\(\s*['"]?|@import\s+['"])\s*https?://""", re.I)
DIRECT_ID = re.compile(r"""\b(?:byId|getElementById)\s*\(\s*(["'\x60])([\w-]+)\1""")
SELECTOR_ID = re.compile(r"""\bquerySelector(?:All)?\s*\(\s*["'\x60]#([\w-]+)""")
CREATED_ID = re.compile(
    r"""(?:\bel\s*\(\s*["'][^"']+["']\s*,\s*\{[^{}]*?\bid\s*:|\.\s*id\s*=(?!=|>))"""
    r"""\s*(["'\x60])([\w-]+)\1(?!\s*\+)""",
)


class IndexMarkup(HTMLParser):
    def __init__(self, markup):
        super().__init__()
        self.ids = set()
        self.urls = []
        self.inline_scripts = []
        self.feed(markup)
        self.close()

    def handle_starttag(self, tag, attrs):
        line, _ = self.getpos()
        if tag == "script" and not any(name == "src" and value for name, value in attrs):
            self.inline_scripts.append(line)
        for name, value in attrs:
            if name == "id":
                self.ids.add(value)
            if name in ("src", "href"):
                self.urls.append((line, tag, name, value or ""))

    def assets(self):
        for line, tag, name, value in self.urls:
            if (tag, name) in {("script", "src"), ("link", "href"), ("img", "src")}:
                yield line, value


def normalize_url(value):
    # Account for whitespace and slash forms that browsers normalize before loading.
    return value.strip().translate(str.maketrans({"\\": "/", "\t": "", "\r": "", "\n": ""}))


class DistAuditTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.index = IndexMarkup((DIST / "index.html").read_text(encoding="utf-8"))
        cls.scripts = {
            path.name: path.read_text(encoding="utf-8")
            for path in sorted(DIST.glob("*.js"))
        }

    def test_index_uses_external_scripts_and_same_origin_urls(self):
        self.assertEqual(self.index.inline_scripts, [], "Inline scripts at index.html lines")
        for line, tag, name, value in self.index.urls:
            with self.subTest(line=line, tag=tag, attribute=name, url=value):
                url = normalize_url(value)
                self.assertFalse(url.startswith("//") or urlsplit(url).scheme)

    def test_css_does_not_load_http_urls(self):
        for path in sorted(DIST.glob("*.css")):
            css = re.sub(r"/\*.*?\*/", " ", path.read_text(encoding="utf-8"), flags=re.S)
            with self.subTest(file=path.name):
                self.assertIsNone(EXTERNAL_CSS_URL.search(css))

    def test_html_sinks_match_exact_allowlist(self):
        actual = Counter()
        for name, source in self.scripts.items():
            for match in HTML_SINK.finditer(source):
                start = source.rfind("\n", 0, match.start()) + 1
                end = source.find("\n", match.start())
                line = source[start:] if end == -1 else source[start:end]
                actual[name, line] += 1
        self.assertEqual(actual, Counter(HTML_SINK_ALLOWLIST))

    def test_literal_js_id_references_have_targets(self):
        created = {
            match[2] for source in self.scripts.values() for match in CREATED_ID.finditer(source)
        }
        known = self.index.ids | created
        for name, source in self.scripts.items():
            referenced = {match[2] for match in DIRECT_ID.finditer(source)}
            referenced.update(SELECTOR_ID.findall(source))
            missing = {
                target for target in referenced - known
                if (name, target) not in DYNAMIC_ID_ALLOWLIST
            }
            with self.subTest(file=name):
                self.assertEqual(missing, set())

    def test_index_and_static_routes_reference_existing_files(self):
        for line, url in self.index.assets():
            with self.subTest(index_line=line, url=url):
                path = (DIST / unquote(urlsplit(normalize_url(url)).path).lstrip("/")).resolve()
                self.assertTrue(path.is_relative_to(DIST) and path.is_file(), str(path))
        for route, (name, _) in server.STATIC_FILES.items():
            with self.subTest(route=route, file=name):
                self.assertTrue((DIST / name).is_file())

    def test_server_serves_index_without_opening_a_port(self):
        request = Mock()
        request.makefile.return_value = BytesIO(b"GET / HTTP/1.0\r\nHost: 127.0.0.1:8767\r\n\r\n")
        # Run the real HTTP server and handler with in-memory request I/O.
        with patch("socketserver.socket.socket"):
            with HTTPServer((server.HOST, 8767), server.ChatHandler, bind_and_activate=False) as httpd:
                httpd.server_port = 8767
                httpd.finish_request(request, (server.HOST, 12345))
        response = b"".join(call.args[0] for call in request.sendall.call_args_list)
        headers, body = response.split(b"\r\n\r\n", 1)
        self.assertTrue(headers.startswith(b"HTTP/1.0 200 "))
        self.assertEqual(body, (DIST / "index.html").read_bytes())
