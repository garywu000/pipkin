"""Regression checks for Codex review round 2 (v3.0.0 beta).

The live-chat restore runs inside selectChat(), which needs the full page, so these are static checks;
the behaviour was verified in the browser (see the task's 08-review-codex-r2.md response table)."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parent.parent
CHAT = (ROOT / "dist" / "chat.js").read_text(encoding="utf-8")
CSS = (ROOT / "dist" / "style.css").read_text(encoding="utf-8")


class ReviewRound2Regressions(unittest.TestCase):
    def test_live_chat_restore_republishes_the_stashed_run(self):
        # The current turn joins history only when it finishes, so the stash must carry the live run itself.
        self.assertIn("run: window.PipkinStudio?.shownRun?.() ?? null", CHAT)
        self.assertRegex(CHAT, r"const liveRun = stashedLiveRun\.run \?\?")
        self.assertRegex(CHAT, r'detail: \{ run: liveRun, phase: "show" \}')

    def test_focus_on_the_chats_trigger_does_not_open_the_rail(self):
        self.assertIn('event.target.id !== "rail-chats"', CHAT)
        self.assertNotRegex(CSS, r'#rail-chats\s*\{\s*display:\s*none')

    def test_inline_plan_hides_only_while_the_plan_tab_is_visible(self):
        rule = re.search(r'[^}]*\.agent-run :is\(\.plan-strip, \.plan-pin, \.plan-card\) \{ display: none; \}', CSS)
        self.assertIsNotNone(rule)
        self.assertIn('[data-tab="plan"][aria-selected="true"]', rule.group(0))
        self.assertIn('data-studio-view="tools"', rule.group(0))

    def test_reduced_motion_turns_launcher_and_subview_slides_into_fades(self):
        block = CSS[CSS.index("Reduced motion: every entrance or slide"):]
        block = block[:block.index("}")]
        for selector in (".hp-home", ".hp-sub-shell", ".ob-step", ".menu", "dialog[open]"):
            self.assertIn(selector, block)
        self.assertIn("animation-name: fade-in !important", CSS[CSS.index("Reduced motion: every entrance or slide"):])


class V301PolishRegressions(unittest.TestCase):
    def test_command_deck_has_pin_toggle_default_unpinned_and_no_ghost_text(self):
        html = (ROOT / "dist" / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="pin-rail"', html)
        self.assertRegex(CHAT, r"\bdeckPinned\s*:\s*false\b")
        self.assertIn("data-rail-pinned", CHAT)
        self.assertIn('event.target.id !== "pin-rail"', CHAT)
        self.assertIn("body[data-rail-pinned]", CSS)
        self.assertIn("visibility: hidden", CSS)
        self.assertIn("overflow-x: clip", CSS)

    def test_native_browser_receives_v3_design_tokens_and_sheet_framing(self):
        browser_h = (ROOT / "shell" / "PipkinBrowser.h").read_text(encoding="utf-8")
        browser_m = (ROOT / "shell" / "PipkinBrowser.m").read_text(encoding="utf-8")
        app_m = (ROOT / "shell" / "PipkinApp.m").read_text(encoding="utf-8")
        self.assertIn("applyThemeColors:", browser_h)
        self.assertIn("PipkinBrowserSheet", browser_m)
        self.assertIn("PipkinIconButton", browser_m)
        self.assertIn("PipkinProgressLine", browser_m)
        self.assertIn("PipkinSplitView", app_m)
        self.assertIn("applyThemeColors:", app_m)
        self.assertIn("resolveTokenColor", CHAT)


if __name__ == "__main__":
    unittest.main()
