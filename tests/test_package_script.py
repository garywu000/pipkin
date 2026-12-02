from pathlib import Path
import re
import subprocess
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "shell" / "package.sh"
NOTARIZE_GATE = re.escape('if [ "${PIPKIN_NOTARIZE:-0}" = "1" ]; then')


class PackageScriptTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.script = SCRIPT.read_text(encoding="utf-8")

    def test_shell_syntax(self):
        result = subprocess.run(["sh", "-n", str(SCRIPT)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_notarization_requires_both_credentials_before_building(self):
        preflight = self.script.split('if [ "$(uname -s)"', 1)[0]
        block = re.search(NOTARIZE_GATE + r"\n(.*?)\nfi", preflight, re.S)
        self.assertIsNotNone(block, "Missing opt-in preflight")
        for variable in ("PIPKIN_SIGN_IDENTITY", "PIPKIN_NOTARY_PROFILE"):
            with self.subTest(variable=variable):
                self.assertRegex(block[1], r'\$\{' + variable + r':\?[^}]+\}')

    def test_signing_keeps_ad_hoc_default_and_opts_into_hardened_runtime(self):
        self.assertRegex(
            self.script,
            NOTARIZE_GATE
            + r'\n\s*/usr/bin/codesign --force --options runtime --timestamp'
            + r' --sign "\$PIPKIN_SIGN_IDENTITY" "\$1"'
            + r'\n\s*else\n\s*/usr/bin/codesign --force --sign - "\$1"',
        )

    def test_submission_stapling_rezip_and_assessment_are_opt_in(self):
        block = re.search(
            NOTARIZE_GATE + r'\n(\s*xcrun notarytool submit\b.*?)\nfi',
            self.script,
            re.S,
        )
        self.assertIsNotNone(block, "Missing opt-in notarization block")
        self.assertRegex(
            block[1],
            r'(?s)xcrun notarytool submit "\$scratch/\$archive"'
            r' --keychain-profile "\$PIPKIN_NOTARY_PROFILE" --wait\n'
            r'\s*xcrun stapler staple "\$app"\n'
            r'.*?/usr/bin/ditto -c -k --norsrc --keepParent "\$app" "\$scratch/\$archive"\n'
            r'\s*spctl --assess --type execute -v "\$app"',
        )


class EntitlementsTest(unittest.TestCase):
    def test_notarized_app_declares_audio_input(self):
        root = Path(__file__).resolve().parent.parent
        script = (root / "shell" / "package.sh").read_text(encoding="utf-8")
        self.assertIn('--entitlements "$2"', script)
        self.assertIn('sign_code "$app" "$here/Pipkin.entitlements"', script)
        plist = (root / "shell" / "Pipkin.entitlements").read_text(encoding="utf-8")
        self.assertIn("<key>com.apple.security.device.audio-input</key>", plist)
        self.assertRegex(plist, r"audio-input</key>\s*<true/>")

