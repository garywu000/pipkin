"""Acceptance tests for v3.0.0 beta: Markup hooks (A3), Layouts (C1, C4), Run event (C2), Studio canvas static checks (C3)."""

from __future__ import annotations

import ast
import json
import re
import subprocess
import unittest
from pathlib import Path

from test_v3_acceptance_tokens_and_motion import (
    _Node,
    extract_js_object_literal,
    parse_css,
    parse_html,
    strip_css_comments,
)

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"


def strip_js_comments(src: str) -> str:
    out: list[str] = []
    i = 0
    n = len(src)
    quote: str | None = None
    while i < n:
        ch = src[i]
        if quote:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                i += 1
                out.append(src[i])
            elif ch == quote:
                quote = None
            i += 1
            continue
        if ch in ('"', "'", "`"):
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and src[i + 1] == "/":
            nl = src.find("\n", i + 2)
            if nl == -1:
                break
            out.append("\n")
            i = nl + 1
            continue
        if ch == "/" and i + 1 < n and src[i + 1] == "*":
            end = src.find("*/", i + 2)
            if end == -1:
                break
            out.append(" ")
            i = end + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def extract_js_function(source: str, name: str) -> str | None:
    # Parameters may hold one level of parentheses, e.g. a default value such as `now = new Date()`.
    m = re.search(rf"\bfunction\s+{re.escape(name)}\s*\((?:[^()]|\([^()]*\))*\)\s*\{{", source)
    if not m:
        m = re.search(
            rf"\b(?:const|let|var)\s+{re.escape(name)}\s*=\s*(?:function\s*)?\([^)]*\)\s*(?:=>)?\s*\{{",
            source,
        )
    if not m:
        return None
    i = m.end() - 1
    depth = 0
    quote: str | None = None
    while i < len(source):
        ch = source[i]
        if quote:
            if ch == "\\" and i + 1 < len(source):
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in ('"', "'", "`"):
            quote = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return source[m.start() : i + 1]
        i += 1
    return None


def parse_static_files_from_server() -> dict[str, tuple[str, str]]:
    tree = ast.parse((ROOT / "server.py").read_text(encoding="utf-8"), filename="server.py")
    mapping: dict[str, tuple[str, str]] = {}
    for node in tree.body:
        target_is_static = False
        value_node = None
        if isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id == "STATIC_FILES":
                    target_is_static = True
                    value_node = node.value
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id == "STATIC_FILES":
            target_is_static = True
            value_node = node.value
        if target_is_static and isinstance(value_node, ast.Dict):
            for k, v in zip(value_node.keys, value_node.values):
                if isinstance(k, ast.Constant) and isinstance(k.value, str):
                    if isinstance(v, ast.Tuple) and len(v.elts) >= 2:
                        e0, e1 = v.elts[0], v.elts[1]
                        if (
                            isinstance(e0, ast.Constant)
                            and isinstance(e0.value, str)
                            and isinstance(e1, ast.Constant)
                            and isinstance(e1.value, str)
                        ):
                            mapping[k.value] = (e0.value, e1.value)
    return mapping


def find_by_class(root: _Node, cls: str) -> list[_Node]:
    return [n for n in root.iter_nodes() if cls in n.attrs.get("class", "").split()]


class TestA3MarkupAndHooks(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.html_text = (DIST / "index.html").read_text(encoding="utf-8")
        cls.dom = parse_html(cls.html_text)
        cls.css_text = (DIST / "style.css").read_text(encoding="utf-8")
        cls.css_rules, _ = parse_css(cls.css_text)
        cls.chat_js = (DIST / "chat.js").read_text(encoding="utf-8")
        cls.skills_js = (DIST / "skills.js").read_text(encoding="utf-8")
        cls.panels_js = (DIST / "panels.js").read_text(encoding="utf-8")
        cls.static_files = parse_static_files_from_server()

    def test_app_mode_sliding_indicator_stays_pseudo_element(self) -> None:
        app_mode = self.dom.find_by_id("app-mode")
        self.assertIsNotNone(app_mode, "#app-mode must exist in dist/index.html")
        has_before = any(
            # #app-mode is the element with class mode-switch; either selector names the same pseudo-element.
            any(s in r.selector for s in ("#app-mode::before", "#app-mode:before", ".mode-switch::before"))
            for r in self.css_rules
        )
        self.assertTrue(has_before, "Sliding indicator must remain #app-mode::before in dist/style.css")

    def test_topbar_labels_and_chat_context_title(self) -> None:
        term = self.dom.find_by_id("toggle-terminal")
        self.assertIsNotNone(term, "#toggle-terminal must exist")
        assert term is not None
        term_labels = [n for n in find_by_class(term, "topbar-label") if n.tag == "span"]
        self.assertEqual([n.text_content() for n in term_labels], ["Terminal"])

        ctx = self.dom.find_by_id("chat-context")
        self.assertIsNotNone(ctx, "#chat-context must exist")
        assert ctx is not None
        ctx_labels = [n for n in find_by_class(ctx, "topbar-label") if n.tag == "span"]
        self.assertEqual([n.text_content() for n in ctx_labels], ["Notes"])
        self.assertEqual(ctx.attrs.get("title"), "Chat goal & notes")

        export_btn = self.dom.find_by_id("topbar-export")
        self.assertIsNotNone(export_btn, "#topbar-export must exist")
        assert export_btn is not None
        self.assertEqual(
            find_by_class(export_btn, "topbar-label"),
            [],
            "#topbar-export must have no .topbar-label",
        )

    def test_permission_button_mode_class_and_icons(self) -> None:
        btn = self.dom.find_by_id("permission-button")
        self.assertIsNotNone(btn, "#permission-button must exist")
        assert btn is not None
        classes = btn.attrs.get("class", "").split()
        self.assertIn("perm-badge", classes, "#permission-button must have class perm-badge")

        expected_icons = {
            "read": "#i-eye",
            "ask": "#i-shield",
            "auto": "#i-edit",
            "turbo": "#i-alert",
        }
        mode = btn.attrs.get("data-mode")
        self.assertIn(mode, expected_icons, f"#permission-button data-mode must be read|ask|auto|turbo, got {mode!r}")

        uses = [n for n in btn.iter_nodes() if n.tag == "use"]
        self.assertTrue(uses, "#permission-button must contain a <use> icon")
        href = uses[0].attrs.get("href") or uses[0].attrs.get("xlink:href")
        self.assertEqual(href, expected_icons[mode], f"Initial #permission-button icon must match data-mode={mode!r}")

        all_js = "\n".join(p.read_text(encoding="utf-8") for p in sorted(DIST.glob("*.js")))
        for mode_name, icon_ref in expected_icons.items():
            self.assertIn(icon_ref, all_js, f"JS must map permission mode {mode_name!r} to {icon_ref!r}")
        self.assertTrue(
            "data-mode" in all_js or "dataset.mode" in all_js,
            "JS must update data-mode on #permission-button",
        )

    def test_welcome_mascot_eyebrow_and_greeting_boundaries(self) -> None:
        # Revision 3: start page = monochrome mark + one personal question (no mascot image, no eyebrow).
        welcomes = find_by_class(self.dom, "welcome")
        self.assertTrue(welcomes, ".welcome container must exist in dist/index.html")
        welcome = welcomes[0]
        marks = [n for n in find_by_class(welcome, "welcome-mark") if n.tag == "svg"]
        self.assertTrue(marks, '.welcome must contain <svg class="welcome-mark">')
        self.assertIsNotNone(welcome.find_by_id("welcome-heading"))
        self.assertIsNone(self.dom.find_by_id("welcome-eyebrow"), "the eyebrow was folded into the heading")
        self.assertIsNotNone(self.dom.find_by_id("suggestions"))
        self.assertIsNotNone(self.dom.find_by_id("setting-name"), "Personalization asks what to call the user")
        question = extract_js_function(self.chat_js, "welcomeQuestion")
        self.assertIsNotNone(question, "dist/chat.js must define welcomeQuestion(agent, now)")

        fn_src = extract_js_function(self.chat_js, "greeting")
        self.assertIsNotNone(fn_src, "dist/chat.js must define greeting(date)")
        assert fn_src is not None

        script = (
            f"{fn_src}\n"
            "const cases = [\n"
            "  [0, 0, 'Good evening'],\n"
            "  [4, 59, 'Good evening'],\n"
            "  [5, 0, 'Good morning'],\n"
            "  [11, 59, 'Good morning'],\n"
            "  [12, 0, 'Good afternoon'],\n"
            "  [17, 59, 'Good afternoon'],\n"
            "  [18, 0, 'Good evening'],\n"
            "  [23, 59, 'Good evening'],\n"
            "];\n"
            "const out = cases.map(([h, m, exp]) => ({ h, m, exp, got: greeting(new Date(2026, 0, 1, h, m)) }));\n"
            "const fallback = greeting();\n"
            "console.log(JSON.stringify({ out, fallback }));\n"
        )
        proc = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, f"greeting(date) execution failed: {proc.stderr}")
        payload = json.loads(proc.stdout)
        for row in payload["out"]:
            self.assertEqual(
                row["got"],
                row["exp"],
                f"greeting({row['h']:02d}:{row['m']:02d}) expected {row['exp']!r}, got {row['got']!r}",
            )
        self.assertIn(payload["fallback"], {"Good morning", "Good afternoon", "Good evening"})

    def test_sprig_png_exists_and_served(self) -> None:
        sprig = DIST / "sprig.png"
        self.assertTrue(sprig.is_file(), "dist/sprig.png must exist")
        data = sprig.read_bytes()
        self.assertTrue(data.startswith(b"\x89PNG\r\n\x1a\n"), "dist/sprig.png must be a valid PNG file")
        self.assertIn("/sprig.png", self.static_files, "server.py STATIC_FILES must include /sprig.png")
        self.assertEqual(self.static_files["/sprig.png"][0], "sprig.png")

    def test_skills_mentions_includes_drive(self) -> None:
        self.assertIn("mentions", self.skills_js, "dist/skills.js must define mentions")
        self.assertRegex(
            self.skills_js,
            r'name\s*:\s*["\']drive["\']',
            'dist/skills.js mentions must include { name: "drive", ... }',
        )

    def test_panels_js_rethemes_xterm_on_theme_or_palette(self) -> None:
        self.assertIn("data-theme", self.panels_js, "dist/panels.js must watch data-theme")
        self.assertIn("data-palette", self.panels_js, "dist/panels.js must watch data-palette")


class TestC1C2C3C4LayoutsAndStudio(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.html_text = (DIST / "index.html").read_text(encoding="utf-8")
        cls.dom = parse_html(cls.html_text)
        cls.css_text = (DIST / "style.css").read_text(encoding="utf-8")
        cls.css_rules, _ = parse_css(cls.css_text)
        cls.chat_js = (DIST / "chat.js").read_text(encoding="utf-8")
        cls.agent_view_js = (DIST / "agent-view.js").read_text(encoding="utf-8")
        cls.studio_path = DIST / "studio-canvas.js"
        cls.studio_js = cls.studio_path.read_text(encoding="utf-8") if cls.studio_path.is_file() else ""
        cls.static_files = parse_static_files_from_server()

    def test_c1_layout_setting_default_and_radiogroup(self) -> None:
        defaults_obj = extract_js_object_literal(self.chat_js, "defaultSettings")
        self.assertIsNotNone(defaults_obj, "defaultSettings not found in dist/chat.js")
        assert defaults_obj is not None
        self.assertRegex(
            defaults_obj,
            r'\blayout\s*:\s*["\']deck["\']',
            'defaultSettings.layout must be "deck"',
        )
        self.assertRegex(self.chat_js, r"\bapplyLayout\s*\(", "dist/chat.js must define and invoke applyLayout()")
        self.assertTrue(
            "data-layout" in self.chat_js or "dataset.layout" in self.chat_js,
            "applyLayout() must set data-layout on <html>",
        )
        apply_theme_fn = extract_js_function(self.chat_js, "applyTheme")
        if apply_theme_fn is not None:
            self.assertIn("applyLayout", apply_theme_fn, "applyTheme() must call applyLayout() at startup")

        group = self.dom.find_by_id("layout-choice")
        self.assertIsNotNone(group, "Missing #layout-choice in dist/index.html")
        assert group is not None
        self.assertEqual(group.attrs.get("role"), "radiogroup")
        radios = [
            n for n in group.iter_nodes()
            if n.tag == "input" and n.attrs.get("type") == "radio" and n.attrs.get("name") == "layout"
        ]
        self.assertEqual({r.attrs.get("value") for r in radios}, {"deck", "studio"})
        self.assertEqual(len(radios), 2)
        group_text = group.text_content()
        self.assertIn("Command Deck", group_text)
        self.assertIn("Studio", group_text)

        hint = self.dom.find_by_id("hint-layout")
        self.assertIsNotNone(hint, "Missing #hint-layout in dist/index.html")
        assert hint is not None
        self.assertEqual(
            hint.text_content(),
            "Command Deck keeps a slim icon rail and one capsule for model and mode. Studio keeps the full sidebar and adds a live canvas for Agent work.",
        )

    def test_c2_agent_view_dispatches_pipkin_run_event(self) -> None:
        self.assertRegex(
            self.agent_view_js,
            r'new\s+CustomEvent\(\s*["\']pipkin-run["\']',
            'dist/agent-view.js must dispatch CustomEvent("pipkin-run", ...)',
        )
        self.assertIn("dispatchEvent", self.agent_view_js)
        for phase in ("update", "finish", "show"):
            self.assertRegex(
                self.agent_view_js,
                rf'["\']{phase}["\']',
                f'dist/agent-view.js must emit pipkin-run phase {phase!r}',
            )
        self.assertIn("PipkinAgent", self.agent_view_js, "Existing PipkinAgent API must remain intact")

    def test_c3_studio_canvas_js_contract_and_safety(self) -> None:
        self.assertTrue(self.studio_path.is_file(), "dist/studio-canvas.js must exist")
        clean_js = strip_js_comments(self.studio_js)

        self.assertRegex(clean_js, r'["\']use strict["\']', 'dist/studio-canvas.js must use "use strict"')
        self.assertNotRegex(
            clean_js,
            r"(?m)^\s*(?:import|export)\s+",
            "dist/studio-canvas.js must be a classic script (no ES module import/export)",
        )
        for forbidden in ("innerHTML", "insertAdjacentHTML", "outerHTML"):
            self.assertNotRegex(
                clean_js,
                rf"\b{forbidden}\b",
                f"dist/studio-canvas.js must not use {forbidden}",
            )

        for required in [
            "PipkinStudio",
            "module.exports",
            "pipkin-run",
            "studio-canvas",
            "Agent canvas",
            "studio-tabs",
            "tablist",
            "tabpanel",
            "aria-selected",
            "ArrowLeft",
            "ArrowRight",
            "studio-tab-ink",
            "studio-progress",
            "scaleX",
            "studio-enter",
            "harness-panel",
            "requestAnimationFrame",
            "DOMContentLoaded",
            "Plans appear here while Pipkin works in Agent mode.",
            "File edits show here as diffs, ready to review.",
            "Saved files and pages show here.",
        ]:
            self.assertIn(required, self.studio_js, f"dist/studio-canvas.js missing required contract hook {required!r}")

        self.assertTrue(
            "data-studio-view" in self.studio_js or "studioView" in self.studio_js,
            "dist/studio-canvas.js must toggle data-studio-view on #harness-panel",
        )

    def test_c3_studio_canvas_script_tag_and_server_registration(self) -> None:
        scripts = [n for n in self.dom.iter_nodes() if n.tag == "script"]
        srcs = [s.attrs.get("src", "") for s in scripts]
        agent_idx = next((i for i, src in enumerate(srcs) if src.endswith("/agent-view.js")), None)
        self.assertIsNotNone(agent_idx, "Expected /agent-view.js script tag in dist/index.html")
        assert agent_idx is not None
        self.assertLess(agent_idx + 1, len(scripts), "studio-canvas.js must follow agent-view.js")
        next_script = scripts[agent_idx + 1]
        self.assertEqual(
            next_script.attrs.get("src"),
            "/studio-canvas.js",
            "dist/index.html must load /studio-canvas.js directly after agent-view.js",
        )
        self.assertIn("defer", next_script.attrs, "/studio-canvas.js script tag must have defer attribute")

        self.assertIn("/studio-canvas.js", self.static_files, "server.py STATIC_FILES must register /studio-canvas.js")
        fname, ctype = self.static_files["/studio-canvas.js"]
        self.assertEqual(fname, "studio-canvas.js")
        js_ctypes = {ct for path, (_, ct) in self.static_files.items() if path.endswith(".js") and path != "/studio-canvas.js"}
        if js_ctypes:
            self.assertIn(ctype, js_ctypes, f"/studio-canvas.js content-type {ctype!r} must match existing JS entries {js_ctypes}")

    def test_c3_studio_canvas_css_section_scoping_and_tokens(self) -> None:
        header_match = re.search(r"/\*\s*-+\s*Studio canvas\s*-+\s*\*/", self.css_text, flags=re.IGNORECASE)
        self.assertIsNotNone(header_match, "dist/style.css must end with /* ---------- Studio canvas ---------- */ section")
        assert header_match is not None

        studio_section = self.css_text[header_match.end() :]
        studio_rules, _ = parse_css(studio_section)
        self.assertTrue(studio_rules, "Studio canvas CSS section must not be empty")

        # Every rule in the Studio canvas section must be scoped under .studio-canvas or [data-layout="studio"]
        for rule in studio_rules:
            self.assertTrue(
                ".studio-canvas" in rule.selector or '[data-layout="studio"]' in rule.selector,
                f"Unscoped selector in Studio canvas CSS section: {rule.selector!r}",
            )

        # Every var(--...) in Studio section must be declared in dist/style.css, and no raw color literals
        all_declared_vars = {k for r in self.css_rules for k in r.custom_props}
        clean_studio = strip_css_comments(studio_section)
        used_vars = set(re.findall(r"var\(\s*(--[\w-]+)", clean_studio))
        undeclared = sorted(v for v in used_vars if v not in all_declared_vars)
        self.assertEqual(undeclared, [], f"Studio canvas CSS uses undeclared tokens: {undeclared}")

        for rule in studio_rules:
            for prop, val in rule.decls:
                self.assertNotRegex(
                    val,
                    r"#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|lab|lch)\s*\(",
                    f"Studio canvas CSS must not introduce raw colors ({prop}: {val} in {rule.selector!r})",
                )

        # Required rules from C3
        self.assertTrue(
            any(
                ':root[data-layout="studio"]' in r.selector
                and "body[data-harness-open]" in r.selector
                # 400px on wide windows; narrower windows give the chat column room (was a fixed 400px).
                and r.custom_props.get("--harness-width", "").replace(" ", "") in ("400px", "clamp(288px,28vw,400px)")
                for r in studio_rules
            ),
            "Missing :root[data-layout=\"studio\"] body[data-harness-open] { --harness-width: clamp(288px, 28vw, 400px); }",
        )
        self.assertTrue(
            any(
                ':root:not([data-layout="studio"])' in r.selector
                and ".studio-canvas" in r.selector
                and r.prop_map.get("display") == "none"
                for r in studio_rules
            ),
            "Missing :root:not([data-layout=\"studio\"]) .studio-canvas { display: none; }",
        )
        self.assertTrue(
            any(
                ':root[data-layout="studio"]' in r.selector
                and ':not([data-studio-view="tools"])' in r.selector
                and "#hp-home" in r.selector
                and r.prop_map.get("display") == "none"
                for r in studio_rules
            ),
            "Studio layout must hide #hp-home when not in tools view",
        )
        self.assertTrue(
            any(
                ':root[data-layout="studio"]' in r.selector
                and ':not([data-studio-view="tools"])' in r.selector
                and "#hp-sub" in r.selector
                and r.prop_map.get("display") == "none"
                for r in studio_rules
            ),
            "Studio layout must hide #hp-sub when not in tools view",
        )
        self.assertTrue(
            any(
                ':root[data-layout="studio"]' in r.selector
                and '[data-studio-view="tools"]' in r.selector
                and ".studio-panel" in r.selector
                and r.prop_map.get("display") == "none"
                for r in studio_rules
            ),
            "Studio layout must hide .studio-panel when in tools view",
        )
        self.assertTrue(
            any(
                ".studio-tab-ink" in r.selector
                and "transform" in r.prop_map.get("transition", "")
                and "360ms" in r.prop_map.get("transition", "")
                and "var(--ease-spring)" in r.prop_map.get("transition", "")
                for r in studio_rules
            ),
            ".studio-tab-ink must transition transform 360ms var(--ease-spring)",
        )
        self.assertTrue(
            any(
                ".studio-enter" in r.selector
                and "message-in" in r.prop_map.get("animation", "")
                and "var(--dur-3)" in r.prop_map.get("animation", "")
                and "var(--ease-emphasized)" in r.prop_map.get("animation", "")
                for r in studio_rules
            ),
            ".studio-enter must animate with message-in var(--dur-3) var(--ease-emphasized)",
        )
        self.assertTrue(
            any("var(--font-display)" in v for r in studio_rules for _, v in r.decls),
            "Studio canvas headings must use --font-display",
        )

    def test_c4_command_deck_css_and_js_hooks(self) -> None:
        deck_rules = [r for r in self.css_rules if '[data-layout="deck"]' in r.selector]
        self.assertTrue(deck_rules, 'dist/style.css must contain :root[data-layout="deck"] rules')

        self.assertTrue(
            any("64px" in v for r in deck_rules for _, v in r.decls),
            "Command Deck must style the sidebar as a 64px icon rail",
        )
        self.assertTrue(
            any("[data-rail-open]" in r.selector for r in self.css_rules),
            "Command Deck must style body[data-rail-open] floating sidebar",
        )
        self.assertTrue(
            any(".deck-capsule" in r.selector for r in self.css_rules),
            "Command Deck must style .deck-capsule",
        )
        self.assertIn("deck-capsule", self.chat_js, "dist/chat.js must manage .deck-capsule nodes")
        self.assertTrue(
            "data-rail-open" in self.chat_js or "railOpen" in self.chat_js,
            "dist/chat.js must toggle data-rail-open for the rail floating panel",
        )
        # Revision 3 (user, 2026-12-01): the composer stays docked on the start page (Antigravity-style),
        # so the lifted command bar (data-deck-empty) was removed. Nothing may still depend on it.
        self.assertNotIn("data-deck-empty", self.chat_js, "The lifted command bar was removed in revision 3")
        self.assertTrue(
            any(
                ".stats" in r.selector
                and any("1180px" in at for at in r.at_rules)
                for r in self.css_rules
            ),
            "Command Deck must place .stats in a right margin column at >= 1180px",
        )


if __name__ == "__main__":
    unittest.main()
