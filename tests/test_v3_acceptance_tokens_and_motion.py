"""Acceptance tests for v3.0.0 beta: CSS tokens (A1, A3, B3) and reduced motion (A2)."""

from __future__ import annotations

import re
import unittest
from dataclasses import dataclass
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"

THEME_DEPENDENT_TOKENS = [
    "--surface-canvas",
    "--surface-sheet",
    "--surface-raised",
    "--surface-inset",
    "--surface-overlay",
    "--border-hairline",
    "--border-strong",
    "--ring-focus",
    "--shadow-sheet",
    "--shadow-card",
    "--shadow-composer",
    "--shadow-popover",
    "--status-read-bg",
    "--status-read-fg",
    "--status-ask-bg",
    "--status-ask-fg",
    "--status-auto-bg",
    "--status-auto-fg",
    "--status-turbo-bg",
    "--status-turbo-fg",
]

THEME_INDEPENDENT_TOKENS = [
    *(f"--fs-{i}" for i in range(1, 7)),
    *(f"--space-{i}" for i in range(1, 9)),
    "--radius-sm",
    "--radius-md",
    "--radius-lg",
    "--radius-xl",
    "--radius-pill",
    *(f"--dur-{i}" for i in range(1, 5)),
    "--dur-fade",
    "--ease-standard",
    "--ease-emphasized",
    "--ease-exit",
    "--ease-spring",
]

HEX6_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
VOID_TAGS = {
    "area", "base", "br", "col", "embed", "hr", "img",
    "input", "link", "meta", "param", "source", "track", "wbr",
}


@dataclass
class CssRule:
    at_rules: tuple[str, ...]
    selector: str
    decls: list[tuple[str, str]]

    @property
    def custom_props(self) -> dict[str, str]:
        return {k: v for k, v in self.decls if k.startswith("--")}

    @property
    def prop_map(self) -> dict[str, str]:
        return {k.lower(): v for k, v in self.decls}


def strip_css_comments(css: str) -> str:
    out: list[str] = []
    i = 0
    n = len(css)
    quote: str | None = None
    while i < n:
        ch = css[i]
        if quote:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                i += 1
                out.append(css[i])
            elif ch == quote:
                quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and css[i + 1] == "*":
            end = css.find("*/", i + 2)
            if end == -1:
                break
            i = end + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def split_top_level(text: str, sep: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    paren = 0
    bracket = 0
    brace = 0
    quote: str | None = None
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if quote:
            buf.append(ch)
            if ch == "\\" and i + 1 < n:
                i += 1
                buf.append(text[i])
            elif ch == quote:
                quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            buf.append(ch)
        elif ch == "(":
            paren += 1
            buf.append(ch)
        elif ch == ")":
            paren = max(0, paren - 1)
            buf.append(ch)
        elif ch == "[":
            bracket += 1
            buf.append(ch)
        elif ch == "]":
            bracket = max(0, bracket - 1)
            buf.append(ch)
        elif ch == "{":
            brace += 1
            buf.append(ch)
        elif ch == "}":
            brace = max(0, brace - 1)
            buf.append(ch)
        elif ch == sep and paren == 0 and bracket == 0 and brace == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
        i += 1
    if buf:
        parts.append("".join(buf))
    return parts


def parse_declarations(body: str) -> list[tuple[str, str]]:
    decls: list[tuple[str, str]] = []
    for raw in split_top_level(body, ";"):
        item = raw.strip()
        if not item or "{" in item or ":" not in item:
            continue
        prop, val = item.split(":", 1)
        prop = prop.strip()
        val = re.sub(r"\s+", " ", val.strip())
        if prop:
            decls.append((prop, val))
    return decls


def normalize_selector(sel: str) -> str:
    s = re.sub(r"\s+", " ", sel.strip()).replace("'", '"')
    s = re.sub(r"\(\s+", "(", s)
    s = re.sub(r"\s+\)", ")", s)
    s = re.sub(r"\[\s+", "[", s)
    s = re.sub(r"\s+\]", "]", s)
    s = re.sub(r"\s*=\s*", "=", s)
    return s


def parse_css(css: str) -> tuple[list[CssRule], set[str]]:
    clean = strip_css_comments(css)
    rules: list[CssRule] = []
    keyframes: set[str] = set()

    def _walk(text: str, at_rules: tuple[str, ...]) -> None:
        i = 0
        n = len(text)
        while i < n:
            while i < n and text[i].isspace():
                i += 1
            if i >= n:
                break
            start = i
            quote: str | None = None
            paren = 0
            while i < n:
                ch = text[i]
                if quote:
                    if ch == "\\" and i + 1 < n:
                        i += 2
                        continue
                    if ch == quote:
                        quote = None
                    i += 1
                    continue
                if ch in ('"', "'"):
                    quote = ch
                elif ch == "(":
                    paren += 1
                elif ch == ")":
                    paren = max(0, paren - 1)
                elif ch in ("{", ";") and paren == 0:
                    break
                i += 1
            if i >= n:
                break
            header = text[start:i].strip()
            if text[i] == ";":
                i += 1
                continue
            # Match balanced { ... }
            depth = 1
            body_start = i + 1
            i += 1
            quote = None
            while i < n and depth > 0:
                ch = text[i]
                if quote:
                    if ch == "\\" and i + 1 < n:
                        i += 2
                        continue
                    if ch == quote:
                        quote = None
                elif ch in ('"', "'"):
                    quote = ch
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                i += 1
            body = text[body_start : i - 1]
            if header.startswith("@"):
                parts = header.split(None, 1)
                at_kw = parts[0].lower()
                if at_kw in ("@media", "@supports", "@container", "@layer"):
                    _walk(body, at_rules + (re.sub(r"\s+", " ", header),))
                elif at_kw.endswith("keyframes") and len(parts) > 1:
                    keyframes.add(parts[1].strip())
            else:
                decls = parse_declarations(body)
                for sel in split_top_level(header, ","):
                    norm = normalize_selector(sel)
                    if norm:
                        rules.append(CssRule(at_rules, norm, decls))

    _walk(clean, ())
    return rules, keyframes


def is_dark_media(at_rules: tuple[str, ...]) -> bool:
    for rule in at_rules:
        low = rule.lower()
        if low.startswith("@media") and "prefers-color-scheme" in low and "dark" in low:
            return True
    return False


def match_palette_selector(sel: str, *, dark_media: bool = False, dark_attr: bool = False) -> str | None:
    if dark_media:
        m1 = re.fullmatch(
            r':root:not\(\[data-theme="light"\]\)\[data-palette="([^"]+)"\]', sel
        )
        m2 = re.fullmatch(
            r':root\[data-palette="([^"]+)"\]:not\(\[data-theme="light"\]\)', sel
        )
        m = m1 or m2
        return m.group(1) if m else None
    if dark_attr:
        m1 = re.fullmatch(r':root\[data-theme="dark"\]\[data-palette="([^"]+)"\]', sel)
        m2 = re.fullmatch(r':root\[data-palette="([^"]+)"\]\[data-theme="dark"\]', sel)
        m = m1 or m2
        return m.group(1) if m else None
    m = re.fullmatch(r':root\[data-palette="([^"]+)"\]', sel)
    return m.group(1) if m else None


def is_opaque_color(val: str) -> bool:
    v = val.strip().lower()
    if v in ("", "transparent", "none", "initial", "unset"):
        return False
    if re.fullmatch(r"#[0-9a-f]{3}|#[0-9a-f]{6}", v):
        return True
    m4 = re.fullmatch(r"#([0-9a-f]{4})", v)
    if m4:
        return m4.group(1)[3] == "f"
    m8 = re.fullmatch(r"#([0-9a-f]{8})", v)
    if m8:
        return m8.group(1)[6:8] == "ff"
    if re.match(r"^(?:rgb|hsl)\([^/]+\)$", v):
        return True
    m_alpha = re.search(r"(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,\s*([0-9.]+%?)\s*\)", v)
    if m_alpha:
        a = m_alpha.group(1)
        return float(a[:-1]) >= 100.0 if a.endswith("%") else float(a) >= 1.0
    m_slash = re.search(r"/\s*([0-9.]+%?)\s*\)", v)
    if m_slash:
        a = m_slash.group(1)
        return float(a[:-1]) >= 100.0 if a.endswith("%") else float(a) >= 1.0
    return True


def extract_js_object_literal(source: str, ident: str) -> str | None:
    m = re.search(rf"\b{re.escape(ident)}\s*=\s*\{{", source)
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
                return source[m.end() - 1 : i + 1]
        i += 1
    return None


class _Node:
    def __init__(self, tag: str, attrs: dict[str, str]) -> None:
        self.tag = tag
        self.attrs = attrs
        self.children: list[_Node | str] = []

    def iter_nodes(self):
        yield self
        for c in self.children:
            if isinstance(c, _Node):
                yield from c.iter_nodes()

    def find_by_id(self, target: str) -> _Node | None:
        for node in self.iter_nodes():
            if node.attrs.get("id") == target:
                return node
        return None

    def text_content(self) -> str:
        parts: list[str] = []
        for c in self.children:
            parts.append(c if isinstance(c, str) else c.text_content())
        return re.sub(r"\s+", " ", "".join(parts)).strip()


class _DomBuilder(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _Node("document", {})
        self._stack = [self.root]

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        node = _Node(t, {k.lower(): ("" if v is None else v) for k, v in attrs})
        self._stack[-1].children.append(node)
        if t not in VOID_TAGS:
            self._stack.append(node)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        node = _Node(t, {k.lower(): ("" if v is None else v) for k, v in attrs})
        self._stack[-1].children.append(node)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        for idx in range(len(self._stack) - 1, 0, -1):
            if self._stack[idx].tag == t:
                del self._stack[idx:]
                break

    def handle_data(self, data: str) -> None:
        self._stack[-1].children.append(data)


def parse_html(text: str) -> _Node:
    parser = _DomBuilder()
    parser.feed(text)
    parser.close()
    return parser.root


class TestCssTokensAcceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.css_text = (DIST / "style.css").read_text(encoding="utf-8")
        cls.rules, cls.keyframes = parse_css(cls.css_text)

        cls.light_root: dict[str, str] = {}
        cls.media_dark_root: dict[str, str] = {}
        cls.explicit_dark_root: dict[str, str] = {}

        for rule in cls.rules:
            if not rule.at_rules and rule.selector == ":root":
                cls.light_root.update(rule.custom_props)
            elif is_dark_media(rule.at_rules) and rule.selector == ':root:not([data-theme="light"])':
                cls.media_dark_root.update(rule.custom_props)
            elif not rule.at_rules and rule.selector == ':root[data-theme="dark"]':
                cls.explicit_dark_root.update(rule.custom_props)

    def test_theme_dependent_tokens_in_all_three_blocks(self) -> None:
        for block_name, props in [
            ("light :root", self.light_root),
            ("@media dark :root:not([data-theme=\"light\"])", self.media_dark_root),
            (':root[data-theme="dark"]', self.explicit_dark_root),
        ]:
            missing = [t for t in THEME_DEPENDENT_TOKENS if t not in props]
            self.assertEqual(missing, [], f"Missing theme-dependent tokens in {block_name}: {missing}")

    def test_theme_independent_tokens_declared_in_root_only(self) -> None:
        missing_root = [t for t in THEME_INDEPENDENT_TOKENS if t not in self.light_root]
        self.assertEqual(missing_root, [], f"Missing theme-independent tokens in :root: {missing_root}")

        dup_media = [t for t in THEME_INDEPENDENT_TOKENS if t in self.media_dark_root]
        dup_dark = [t for t in THEME_INDEPENDENT_TOKENS if t in self.explicit_dark_root]
        self.assertEqual(dup_media, [], f"Theme-independent tokens must not be redeclared in media dark: {dup_media}")
        self.assertEqual(dup_dark, [], f"Theme-independent tokens must not be redeclared in [data-theme=dark]: {dup_dark}")

    def test_dark_blocks_have_identical_property_sets(self) -> None:
        self.assertTrue(self.media_dark_root, "Media-query dark :root block not found")
        self.assertTrue(self.explicit_dark_root, ':root[data-theme="dark"] block not found')
        self.assertEqual(
            set(self.media_dark_root.keys()),
            set(self.explicit_dark_root.keys()),
            "Media-query dark block and :root[data-theme=\"dark\"] must declare identical token sets",
        )

    def test_palette_dark_blocks_stay_in_sync(self) -> None:
        light_palettes: dict[str, dict[str, str]] = {}
        media_palettes: dict[str, dict[str, str]] = {}
        explicit_palettes: dict[str, dict[str, str]] = {}

        for rule in self.rules:
            if not rule.at_rules:
                p = match_palette_selector(rule.selector)
                if p:
                    light_palettes.setdefault(p, {}).update(rule.custom_props)
                pd = match_palette_selector(rule.selector, dark_attr=True)
                if pd:
                    explicit_palettes.setdefault(pd, {}).update(rule.custom_props)
            elif is_dark_media(rule.at_rules):
                pm = match_palette_selector(rule.selector, dark_media=True)
                if pm:
                    media_palettes.setdefault(pm, {}).update(rule.custom_props)

        self.assertTrue(light_palettes, "Expected at least one :root[data-palette=\"...\"] rule")
        self.assertEqual(
            set(light_palettes.keys()),
            set(media_palettes.keys()),
            "Light palettes and media-dark palettes must match",
        )
        self.assertEqual(
            set(light_palettes.keys()),
            set(explicit_palettes.keys()),
            "Light palettes and [data-theme=\"dark\"] palettes must match",
        )
        for palette in sorted(light_palettes):
            self.assertTrue(media_palettes[palette], f"Palette {palette!r} media-dark rule is empty")
            self.assertEqual(
                set(media_palettes[palette].keys()),
                set(explicit_palettes[palette].keys()),
                f"Palette {palette!r} dark rules must declare identical property sets",
            )

    def test_accent_tokens_are_six_digit_hex_everywhere(self) -> None:
        found = 0
        for rule in self.rules:
            for prop, val in rule.decls:
                if prop in ("--accent", "--accent-2"):
                    found += 1
                    self.assertRegex(
                        val,
                        HEX6_RE,
                        f"{prop} in {rule.selector!r} ({rule.at_rules}) must be #RRGGBB hex, got {val!r}",
                    )
        self.assertGreaterEqual(found, 6, "Expected --accent and --accent-2 in light and both dark blocks")

    def test_dialog_out_keyframes_preserved(self) -> None:
        self.assertIn("dialog-out", self.keyframes, "@keyframes dialog-out must keep its name")

    def test_body_background_stays_opaque(self) -> None:
        body_bg_vals: list[str] = []
        for rule in self.rules:
            if not rule.at_rules and rule.selector == "body":
                pm = rule.prop_map
                if "background-color" in pm:
                    body_bg_vals.append(pm["background-color"])
                elif "background" in pm:
                    body_bg_vals.append(pm["background"])
        self.assertTrue(body_bg_vals, "Expected body rule with background or background-color")
        raw_val = body_bg_vals[-1]
        var_match = re.search(r"var\(\s*(--[\w-]+)", raw_val)
        if var_match:
            token = var_match.group(1)
            for label, block in [
                ("light", self.light_root),
                ("media dark", self.media_dark_root),
                ("explicit dark", self.explicit_dark_root),
            ]:
                resolved = block.get(token, self.light_root.get(token, ""))
                self.assertTrue(
                    is_opaque_color(resolved),
                    f"body background {token} in {label} resolved to non-opaque {resolved!r}",
                )
        else:
            first_token = raw_val.split()[0]
            self.assertTrue(
                is_opaque_color(first_token),
                f"body background must stay opaque, got {raw_val!r}",
            )

    def test_a3_badge_tokens_mono_and_dark_amber_tint(self) -> None:
        self.assertEqual(
            self.light_root.get("--status-auto-fg", "").lower(),
            "#854d0e",
            "Light --status-auto-fg must be #854d0e",
        )
        self.assertEqual(
            self.light_root.get("--status-turbo-fg", "").lower(),
            "#a52a1e",
            "Light --status-turbo-fg must be #a52a1e",
        )
        self.assertIn("--mono", self.light_root, ":root must declare --mono")

        media_amber: dict[str, str] = {}
        explicit_amber: dict[str, str] = {}
        for rule in self.rules:
            if is_dark_media(rule.at_rules) and match_palette_selector(rule.selector, dark_media=True) == "amber":
                media_amber.update(rule.custom_props)
            if not rule.at_rules and match_palette_selector(rule.selector, dark_attr=True) == "amber":
                explicit_amber.update(rule.custom_props)

        self.assertEqual(media_amber.get("--tint"), "5%", "Media dark amber rule must declare --tint: 5%")
        self.assertEqual(explicit_amber.get("--tint"), "5%", 'Explicit dark amber rule must declare --tint: 5%')


class TestReducedMotionAcceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.css_rules, _ = parse_css((DIST / "style.css").read_text(encoding="utf-8"))
        cls.html_dom = parse_html((DIST / "index.html").read_text(encoding="utf-8"))
        cls.chat_js = (DIST / "chat.js").read_text(encoding="utf-8")
        cls.ui_js = (DIST / "ui.js").read_text(encoding="utf-8")

    def test_css_reduced_motion_durations(self) -> None:
        reduce_props: dict[str, str] = {}
        for rule in self.css_rules:
            if not rule.at_rules and rule.selector == ':root[data-motion="reduce"]':
                reduce_props.update(rule.custom_props)
        self.assertTrue(reduce_props, 'Missing :root[data-motion="reduce"] rule in dist/style.css')
        for i in range(1, 5):
            self.assertEqual(
                reduce_props.get(f"--dur-{i}"),
                "0.01ms",
                f':root[data-motion="reduce"] must set --dur-{i} to 0.01ms',
            )
        self.assertEqual(
            reduce_props.get("--dur-fade"),
            "150ms",
            ':root[data-motion="reduce"] must keep --dur-fade: 150ms',
        )

    def test_settings_motion_radiogroup_markup(self) -> None:
        group = self.html_dom.find_by_id("motion-choice")
        self.assertIsNotNone(group, "Missing #motion-choice in dist/index.html")
        assert group is not None
        self.assertEqual(group.attrs.get("role"), "radiogroup", '#motion-choice must have role="radiogroup"')

        radios = [
            n for n in group.iter_nodes()
            if n.tag == "input" and n.attrs.get("type") == "radio" and n.attrs.get("name") == "motion"
        ]
        values = [r.attrs.get("value") for r in radios]
        self.assertEqual(set(values), {"system", "on"}, f"Expected motion radio values system|on only, got {values}")
        self.assertEqual(len(values), 2, "Expected exactly 2 motion radios (no 'Full' option)")

        text = group.text_content()
        self.assertIn("System", text)
        self.assertIn("Reduced", text)
        self.assertNotIn("Full", text, '"Full" motion option must not exist')

    def test_chat_js_reduce_motion_default_and_logic(self) -> None:
        defaults_obj = extract_js_object_literal(self.chat_js, "defaultSettings")
        self.assertIsNotNone(defaults_obj, "Could not locate defaultSettings object in dist/chat.js")
        assert defaults_obj is not None
        self.assertRegex(
            defaults_obj,
            r'reduceMotion\s*:\s*["\']system["\']',
            'defaultSettings.reduceMotion must default to "system"',
        )
        self.assertRegex(
            self.chat_js,
            r"prefers-reduced-motion\s*:\s*reduce",
            "dist/chat.js must check matchMedia('(prefers-reduced-motion: reduce)')",
        )
        self.assertTrue(
            'data-motion' in self.chat_js or "dataset.motion" in self.chat_js,
            "dist/chat.js must toggle data-motion on <html>",
        )
        self.assertIn("reduce", self.chat_js)

    def test_ui_js_reduced_motion_helper(self) -> None:
        self.assertRegex(
            self.ui_js,
            r"\breducedMotion\b",
            "dist/ui.js must expose PipkinUI.reducedMotion()",
        )
        self.assertTrue(
            "dataset.motion" in self.ui_js or "data-motion" in self.ui_js,
            "PipkinUI.reducedMotion() must check documentElement data-motion",
        )
        self.assertRegex(
            self.ui_js,
            r"prefers-reduced-motion\s*:\s*reduce",
            "PipkinUI.reducedMotion() must also check OS prefers-reduced-motion media query",
        )


if __name__ == "__main__":
    unittest.main()
