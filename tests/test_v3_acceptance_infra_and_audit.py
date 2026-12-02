"""Acceptance tests for v3.0.0 beta: Infra, offline audit, syntax checks, notarization (B1-B4, Acceptance 1-2, 8)."""

from __future__ import annotations

import ast
import re
import subprocess
import unittest
from pathlib import Path

from test_v3_acceptance_markup_and_layouts import parse_static_files_from_server
from test_v3_acceptance_tokens_and_motion import parse_html, strip_css_comments

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"


class TestDistOfflineAuditAndSyntax(unittest.TestCase):
    def test_node_check_passes_for_every_dist_js(self) -> None:
        js_files = sorted(p for p in DIST.glob("*.js") if p.is_file())
        self.assertTrue(js_files, "Expected JS files in dist/")
        for js_file in js_files:
            with self.subTest(file=js_file.name):
                proc = subprocess.run(
                    ["node", "--check", str(js_file)],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, f"node --check failed for {js_file.name}:\n{proc.stderr}")

    def test_index_html_no_inline_scripts_and_same_origin_urls(self) -> None:
        dom = parse_html((DIST / "index.html").read_text(encoding="utf-8"))
        for node in dom.iter_nodes():
            if node.tag == "script":
                src = node.attrs.get("src", "").strip()
                self.assertTrue(src, "Found <script> without src in dist/index.html")
            for attr in ("src", "href"):
                if attr in node.attrs:
                    val = node.attrs[attr].strip()
                    low = val.lower()
                    self.assertFalse(
                        low.startswith(("http:", "https:", "//")),
                        f"External URL not allowed in dist/index.html <{node.tag} {attr}={val!r}>",
                    )

    def test_dist_css_no_external_urls(self) -> None:
        css_files = sorted(p for p in DIST.glob("*.css") if p.is_file())
        self.assertTrue(css_files, "Expected CSS files in dist/")
        for css_file in css_files:
            clean = strip_css_comments(css_file.read_text(encoding="utf-8"))
            self.assertNotRegex(
                clean,
                r"url\(\s*['\"]?\s*https?://",
                f"External url() not allowed in {css_file.name}",
            )
            self.assertNotRegex(
                clean,
                r"@import\s+(?:url\(\s*)?['\"]?\s*https?://",
                f"External @import not allowed in {css_file.name}",
            )

    def test_index_assets_and_static_files_exist_on_disk(self) -> None:
        dom = parse_html((DIST / "index.html").read_text(encoding="utf-8"))
        for node in dom.iter_nodes():
            ref: str | None = None
            if node.tag == "script":
                ref = node.attrs.get("src")
            elif node.tag == "link":
                ref = node.attrs.get("href")
            elif node.tag == "img":
                ref = node.attrs.get("src")
            if not ref:
                continue
            ref = ref.strip()
            if ref.startswith(("#", "data:")):
                continue
            clean_path = ref.split("?", 1)[0].split("#", 1)[0].lstrip("/")
            if clean_path:
                self.assertTrue(
                    (DIST / clean_path).is_file(),
                    f"Asset referenced in dist/index.html does not exist on disk: dist/{clean_path}",
                )

        static_files = parse_static_files_from_server()
        self.assertTrue(static_files, "Could not parse STATIC_FILES dict in server.py")
        for route, (fname, _) in static_files.items():
            target = DIST / fname
            self.assertTrue(
                target.is_file(),
                f"server.py STATIC_FILES[{route!r}] points to missing file: {target}",
            )


class TestB1ToB4DeliverablesAndPackaging(unittest.TestCase):
    def test_contract_backend_test_files_exist_and_parse(self) -> None:
        expected_py = [
            ROOT / "tests" / "test_release_safety.py",
            ROOT / "tests" / "test_dist_audit.py",
            ROOT / "tests" / "test_css_tokens.py",
            ROOT / "tests" / "test_package_script.py",
        ]
        for path in expected_py:
            with self.subTest(file=str(path.relative_to(ROOT))):
                self.assertTrue(path.is_file(), f"Missing contract test file: {path.relative_to(ROOT)}")
                ast.parse(path.read_text(encoding="utf-8"), filename=str(path))

        studio_js_test = ROOT / "tests" / "js" / "studio-canvas.test.cjs"
        self.assertTrue(studio_js_test.is_file(), "Missing tests/js/studio-canvas.test.cjs")

    def test_package_sh_syntax_and_notarization_contract(self) -> None:
        script_path = ROOT / "shell" / "package.sh"
        self.assertTrue(script_path.is_file(), "shell/package.sh must exist")

        proc = subprocess.run(["sh", "-n", str(script_path)], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, f"sh -n shell/package.sh failed:\n{proc.stderr}")

        text = script_path.read_text(encoding="utf-8")
        # Ad-hoc default signing preserved
        self.assertRegex(
            text,
            r'codesign\b[^\n]*(?:--sign|-s)\s+["\']?-(?:["\']|\s|$)',
            "shell/package.sh must preserve ad-hoc signing path",
        )
        # Opt-in gate & required env vars
        self.assertIn("PIPKIN_NOTARIZE", text)
        self.assertRegex(text, r"PIPKIN_NOTARIZE[^\n]*1", "Notarization path must be gated on PIPKIN_NOTARIZE=1")
        self.assertIn("PIPKIN_SIGN_IDENTITY", text)
        self.assertIn("PIPKIN_NOTARY_PROFILE", text)

        # Hardened runtime codesign, notarytool submit --wait, stapler staple, ditto, spctl
        self.assertIn("--options runtime", text)
        self.assertIn("--timestamp", text)
        self.assertRegex(text, r"notarytool\s+submit\b[^\n]*--wait", "Must run xcrun notarytool submit ... --wait")
        self.assertIn("--keychain-profile", text)
        self.assertRegex(text, r"stapler\s+staple\b", "Must run xcrun stapler staple")
        self.assertIn("ditto", text)
        self.assertRegex(text, r"spctl\s+--assess\b[^\n]*--type\s+execute", "Must assess app with spctl --assess --type execute")

    def test_pipkin_md_documents_notarization_env_vars_under_releasing(self) -> None:
        doc_path = ROOT / "PIPKIN.md"
        self.assertTrue(doc_path.is_file(), "PIPKIN.md must exist")
        doc = doc_path.read_text(encoding="utf-8")
        m = re.search(r"(?m)^(#{1,6})\s+Releasing\b.*$", doc)
        self.assertIsNotNone(m, 'PIPKIN.md must have a "Releasing" heading')
        assert m is not None
        level = len(m.group(1))
        rest = doc[m.end() :]
        next_heading = re.search(rf"(?m)^#{{1,{level}}}\s+", rest)
        section = rest[: next_heading.start()] if next_heading else rest
        for var in ("PIPKIN_NOTARIZE", "PIPKIN_SIGN_IDENTITY", "PIPKIN_NOTARY_PROFILE"):
            self.assertIn(var, section, f'PIPKIN.md "Releasing" section must document {var}')

    def test_studio_canvas_acceptance_node_suite_passes(self) -> None:
        test_file = ROOT / "tests" / "acceptance" / "studio-canvas-api.test.cjs"
        if not test_file.is_file():
            self.skipTest("tests/acceptance/studio-canvas-api.test.cjs not present")
        proc = subprocess.run(
            ["node", "--test", str(test_file)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"Node studio-canvas acceptance suite failed:\n{proc.stdout}\n{proc.stderr}",
        )


if __name__ == "__main__":
    unittest.main()
