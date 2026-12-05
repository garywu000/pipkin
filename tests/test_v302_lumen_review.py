"""Regressions from the v3.0.2 Lumen review (Codex round 1)."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VIEW = (ROOT / "dist" / "agent-view.js").read_text(encoding="utf-8")
CSS = (ROOT / "dist" / "style.css").read_text(encoding="utf-8")


class LumenReviewRegressions(unittest.TestCase):
    def test_escape_on_an_approval_button_denies_instead_of_stopping_the_run(self):
        start = VIEW.index('card.addEventListener("keydown"')
        handler = VIEW[start:VIEW.index("});", start)]
        # Buttons are skipped only for Enter (native activation); Escape is handled and stopped here.
        self.assertIn('if (event.key === "Enter" && event.target.closest("button, a")) return;', handler)
        self.assertNotRegex(handler, r'closest\("[^"]*button[^"]*"\)\s*\|\|')
        self.assertIn("event.stopPropagation()", handler)

    def test_reduced_motion_rules_keep_pseudo_elements_outside_is(self):
        self.assertNotRegex(CSS, r':is\([^)]*::(?:before|after)')
        self.assertIn(':root[data-motion="reduce"] .chat-row[aria-current="true"]::before', CSS)
        self.assertIn(':root[data-motion="reduce"] .composer[data-busy="true"] .composer-box::after', CSS)

    def test_expanded_plan_steps_wrap(self):
        rule = re.search(r'\.plan-list \.text \{([^}]*)\}', CSS)
        self.assertIsNotNone(rule)
        self.assertNotIn("nowrap", rule.group(1))


    def test_onboarding_offers_turbo_permission(self):
        onboarding = (ROOT / "dist" / "onboarding.js").read_text(encoding="utf-8")
        self.assertIn('turbo: "Turbo"', onboarding)
        self.assertIn('draft.permission = "turbo"', onboarding)
        self.assertIn('className: "ob-choice-grid two" },\n      choiceCard(draft.permission === "ask"', onboarding)

    def test_mac_window_is_native_and_flush(self):
        shell = (ROOT / "shell" / "PipkinApp.m").read_text(encoding="utf-8")
        self.assertIn("NSWindowStyleMaskFullSizeContentView", shell)
        self.assertIn("NSVisualEffectBlendingModeBehindWindow", shell)
        self.assertIn("performWindowDragWithEvent:press", shell)
        chat = (ROOT / "dist" / "chat.js").read_text(encoding="utf-8")
        self.assertIn('notifyShell({ type: "window", action: "drag" })', chat)
        mac = CSS[CSS.index("/* ---------- macOS window"):CSS.index("/* ---------- Studio canvas ---------- */")]
        self.assertIn("border-radius: 0; box-shadow: none", mac)
        self.assertIn("--rail-width: 80px", mac)


if __name__ == "__main__":
    unittest.main()
