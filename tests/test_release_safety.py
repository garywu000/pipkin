from io import BytesIO
import json
import unittest
from unittest.mock import Mock, patch

import server
import updater


class ReleaseSafetyTest(unittest.TestCase):
    def check_release(self, *, prerelease, beta_updates):
        releases = [
            {"tag_name": "v3.0.0", "prerelease": prerelease},
            {"tag_name": "v2.8.1", "prerelease": False},
        ]
        opener = Mock(return_value=BytesIO(json.dumps(releases).encode("utf-8")))
        cache = {"checked_at": 0.0, "ttl": 0.0, "payload": None, "release": None}
        with patch.object(server, "APP_VERSION", "2.8.1"), \
                patch.object(server, "update_check_enabled", return_value=True), \
                patch.object(server, "beta_updates_enabled", return_value=beta_updates), \
                patch.object(server, "_UPDATE_CACHE", cache), \
                patch.object(updater, "install_blocker", return_value=None):
            result = server.check_latest_release(force=True, opener=opener)
        opener.assert_called_once()
        self.assertIs(result["checked"], True)
        return result

    def test_major_prerelease_is_offered_without_blocking(self):
        result = self.check_release(prerelease=True, beta_updates=True)
        self.assertEqual((result["latest"], result["channel"]), ("3.0.0", "beta"))
        self.assertIs(result["available"], True)
        self.assertIs(result["required"], False)

    def test_official_major_release_without_assets_never_locks_users_out(self):
        # Since v2.9.0 a forced update needs a signed manifest and a download for this platform (see
        # tests/test_update_check.py for the asset-backed required case); a bare release is offered, not forced.
        result = self.check_release(prerelease=False, beta_updates=True)
        self.assertEqual(result["latest"], "3.0.0")
        self.assertIs(result["required"], False)
        self.assertNotIn("requiredVersion", result)

    def test_beta_tags_use_plain_numeric_versions(self):
        self.assertIsNone(server.parse_semver("3.0.0-beta.1"))
        self.assertIsNone(updater.VERSION_RE.match("3.0.0-beta.1"))

    def test_prerelease_is_hidden_when_beta_updates_are_off(self):
        result = self.check_release(prerelease=True, beta_updates=False)
        self.assertEqual((result["latest"], result["channel"]), ("2.8.1", "stable"))
        self.assertIs(result["available"], False)
        self.assertIs(result["required"], False)
