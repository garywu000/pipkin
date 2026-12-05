"""First Pipkin 3 launch over 2.x data keeps a private snapshot of chats and settings (last 3 kept)."""
from io import BytesIO
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import server


class UpgradeSnapshotTest(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory(prefix="pipkin-snapshot-test-")
        self.addCleanup(self.tmp.cleanup)
        p = patch.object(server, "SETTINGS_FILE", Path(self.tmp.name) / "settings.json")
        p.start()
        self.addCleanup(p.stop)

    def post(self, body):
        handler = SimpleNamespace(headers={"Content-Length": str(len(body))}, rfile=BytesIO(body), send_json=Mock())
        server.ChatHandler.save_upgrade_snapshot(handler)
        return handler.send_json.call_args.args

    def test_saves_private_snapshot_and_keeps_three(self):
        body = json.dumps({"app": "pipkin", "stores": {"chats": [{"id": "a"}]}}).encode()
        folder = Path(self.tmp.name) / "upgrade-snapshots"
        for index in range(5):
            with patch.object(server.datetime, "datetime") as clock:
                clock.now.return_value.strftime.return_value = f"20261202-00000{index}"
                status, payload = self.post(body)
            self.assertEqual(status, 200)
            self.assertTrue(payload["ok"])
        files = sorted(folder.glob("before-*.json"))
        self.assertEqual(len(files), 3)
        self.assertEqual(json.loads(files[-1].read_text())["stores"]["chats"][0]["id"], "a")
        if sys.platform != "win32":
            self.assertEqual(os.stat(files[-1]).st_mode & 0o777, 0o600)

    def test_two_snapshots_in_the_same_second_both_survive(self):
        folder = Path(self.tmp.name) / "upgrade-snapshots"
        for name in ("first", "second"):
            body = json.dumps({"app": "pipkin", "stores": {"chats": [{"id": name}]}}).encode()
            with patch.object(server.datetime, "datetime") as clock:
                clock.now.return_value.strftime.return_value = "20261204-120000"
                self.assertEqual(self.post(body)[0], 200)
        saved = {json.loads(path.read_text())["stores"]["chats"][0]["id"] for path in folder.glob("before-*.json")}
        self.assertEqual(saved, {"first", "second"})

    def test_rejects_non_pipkin_payloads(self):
        self.assertEqual(self.post(b'{"hello": 1}')[0], 400)
        self.assertEqual(self.post(b"")[0], 400)


if __name__ == "__main__":
    unittest.main()
