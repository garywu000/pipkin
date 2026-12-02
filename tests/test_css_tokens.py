from pathlib import Path
import re
import unittest


DIST = Path(__file__).resolve().parents[1] / "dist"
DARK_MEDIA = "@media (prefers-color-scheme: dark)"
SYSTEM_DARK = ':root:not([data-theme="light"])'
EXPLICIT_DARK = ':root[data-theme="dark"]'

RUNTIME_PROPERTIES = {
    "--sw-a", "--sw-b", "--sw-bg",  # chat.js and onboarding.js palette swatches
    "--mx", "--my", "--usage-input-share",  # chat.js hover coordinates and usage bar
    "--sx", "--sy", "--sr", "--delay",  # onboarding.js animation
    "--progress",  # dictation.js and voice.js download progress
    "--deck-lift", "--deck-bar-space",  # chat.js Command Deck: command bar position on the empty screen
}

# Skip strings when finding rule boundaries, so quoted braces stay inside the rule.
CSS_BOUNDARY = re.compile(r"""(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|([{};])""")
DECLARATION = re.compile(r"(?:^|(?<=[{;]))\s*(--[\w-]+)\s*:\s*([^;}]+)")
VAR_REFERENCE = re.compile(r"\bvar\(\s*(--[\w-]+)\s*[,)]")
LIGHT_PALETTE = re.compile(r':root\[data-palette="([^"]+)"\]')


def css_rules(css):
    start = 0
    stack = []
    for token in CSS_BOUNDARY.finditer(css):
        boundary = token[1]
        if boundary == "{":
            selector = css[start:token.start()].strip()
            stack.append((selector, token.end()))
        elif boundary == "}":
            selector, body_start = stack.pop()
            scope = tuple(parent for parent, _ in stack)
            yield scope, selector, css[body_start:token.start()]
        if boundary:
            start = token.end()


class CssTokensTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        css = (DIST / "style.css").read_text(encoding="utf-8")
        cls.css = re.sub(r"/\*.*?\*/", " ", css, flags=re.S)
        cls.rules = {}
        for scope, selector, body in css_rules(cls.css):
            if selector.startswith(":root"):
                cls.rules.setdefault(
                    (scope, selector), {name for name, _ in DECLARATION.findall(body)}
                )

    def properties(self, scope, selector):
        key = (scope, selector)
        self.assertIn(key, self.rules, f"Missing rule {selector} in {scope or 'top level'}")
        return self.rules[key]

    def test_dark_root_rules_declare_the_same_properties(self):
        light = self.properties((), ":root")
        self.assertTrue(light, "The first light root rule must declare custom properties")
        system = self.properties((DARK_MEDIA,), SYSTEM_DARK)
        explicit = self.properties((), EXPLICIT_DARK)
        self.assertSetEqual(system, explicit, "System dark versus explicit dark")

    def test_palettes_declare_the_same_properties_in_all_themes(self):
        for scope, selector in self.rules:
            palette = LIGHT_PALETTE.fullmatch(selector)
            if scope or not palette:
                continue
            light = self.properties((), selector)
            with self.subTest(palette=palette[1], variant="system dark"):
                system = self.properties((DARK_MEDIA,), f'{selector}:not([data-theme="light"])')
                self.assertSetEqual(light, system, "Light versus system dark")
            with self.subTest(palette=palette[1], variant="explicit dark"):
                explicit = self.properties((), f'{EXPLICIT_DARK}[data-palette="{palette[1]}"]')
                self.assertSetEqual(light, explicit, "Light versus explicit dark")

    def test_var_references_are_declared_or_set_at_runtime(self):
        declared = {name for name, _ in DECLARATION.findall(self.css)} | RUNTIME_PROPERTIES
        sources = {"style.css": self.css}
        sources.update({
            path.name: path.read_text(encoding="utf-8")
            for path in sorted(DIST.glob("*.js"))
        })
        for name, source in sources.items():
            with self.subTest(file=name):
                self.assertSetEqual(set(VAR_REFERENCE.findall(source)) - declared, set())

    def test_accent_values_are_six_digit_hex_literals(self):
        accents = {"--accent", "--accent-2"}
        seen = set()
        for name, value in DECLARATION.findall(self.css):
            if name in accents:
                seen.add(name)
                with self.subTest(property=name, value=value.strip()):
                    self.assertRegex(value.strip(), r"\A#[0-9a-fA-F]{6}\Z")
        self.assertEqual(seen, accents)
