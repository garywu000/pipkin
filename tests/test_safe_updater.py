"""Offline release selection, signing, staged status and rollback regressions."""
from contextlib import redirect_stdout
from email.message import Message
import errno
from http.server import ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

import server
import updater
from test_updater import PUBLIC, SECRET, FakeResponse, mac_app, win_app


class ReleaseSelectionTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.data = Path(directory.name)
        self.job = updater.Updater(self.data, root=self.data, public_hex=PUBLIC, platform_name="win32")
        self.pages = {}
        self.manifests = {}
        self.requests = []
        for name, value in {
            "APP_VERSION": "2.8.1", "UPDATER": self.job, "SETTINGS_FILE": self.data / "settings.json",
            "_UPDATE_CACHE": {"payload": None, "release": None, "ttl": 0, "checked_at": 0},
        }.items():
            context = patch.object(server, name, value)
            context.start()
            self.addCleanup(context.stop)

    def release(self, version, *, beta=False, platform="windows-x64", **metadata):
        release = {"tag_name": f"v{version}", "prerelease": beta, "assets": []}
        if not platform:
            return release
        archive = self.data / f"Pipkin-{platform}.zip"
        archive.write_bytes(b"fixture")
        manifest = updater.make_manifest(version, {platform: archive}, SECRET, **metadata)
        prefix = updater.DOWNLOAD_PREFIX + f"v{version}/"
        self.manifests[prefix + updater.MANIFEST_NAME] = json.dumps(manifest).encode()
        release["assets"] = [{"name": name, "browser_download_url": prefix + name}
                             for name in (updater.MANIFEST_NAME, archive.name)]
        return release

    def opener(self, request, timeout):
        self.assertEqual(timeout, 4)
        url = request.full_url
        self.requests.append(url)
        if url.startswith(server.RELEASE_API_URL):
            query = parse_qs(urlsplit(url).query)
            self.assertEqual(query["per_page"], ["100"])
            page = int(query.get("page", ["1"])[0])
            raw = json.dumps(self.pages.get(page, [])).encode()
        else:
            raw = self.manifests.get(url)
            if raw is None:
                raise OSError("manifest unavailable")
        return FakeResponse(raw, url)

    def check(self):
        return server.check_latest_release(opener=self.opener)

    def test_official_and_own_release_beyond_first_page(self):
        server.update_settings_file(beta_updates=True)
        self.pages[1] = [self.release(f"3.0.{number}", beta=True, platform=None)
                         for number in range(130, 30, -1)]
        self.pages[2] = [self.release(f"3.0.{number}", beta=True, platform=None)
                         for number in range(30, 0, -1)]
        self.pages[2] += [self.release("2.9.0"), self.release("2.8.1", beta=True, platform=None)]
        offered = self.check()
        self.assertEqual((offered["latest"], offered["channel"], offered["currentChannel"]),
                         ("3.0.130", "beta", "beta"))
        server.update_settings_file(beta_updates=False)
        offered = self.check()
        self.assertEqual((offered["latest"], offered["channel"], offered["currentChannel"]),
                         ("2.9.0", "stable", "beta"))
        self.assertTrue(offered["available"])
        self.assertFalse(offered["required"])

    def test_page_limit_and_early_stop(self):
        page = [self.release("3.0.0", beta=True, platform=None)] * 100
        self.pages.update({number: page for number in range(1, 7)})
        self.assertFalse(self.check()["available"])
        self.assertEqual(len(self.requests), 5)
        self.requests.clear()
        server.update_settings_file(beta_updates=True)
        self.pages[1] = [self.release("2.8.1", platform=None)] + [
            self.release("2.8.0", beta=True, platform=None)] * 99
        self.assertFalse(self.check()["available"])
        self.assertEqual(len(self.requests), 1)

    def test_required_official_supplies_every_install_field_even_with_newer_beta(self):
        server.update_settings_file(beta_updates=True)
        official = self.release("3.0.2", summary="x" * 281)
        self.pages[1] = [self.release("3.0.3", beta=True), official]
        result = self.check()
        self.assertTrue(result["required"])
        self.assertTrue(result["installable"])
        self.assertTrue(result["backupRecommended"])
        self.assertEqual(result["releaseSummary"], "x" * 280)
        self.assertEqual((result["latest"], result["channel"], result["requiredVersion"]),
                         ("3.0.2", "stable", "3.0.2"))
        self.assertEqual(result["url"], server.RELEASE_URL_PREFIX + "tag/v3.0.2")
        self.assertEqual(server._UPDATE_CACHE["release"], {
            "version": "3.0.2", "assets": {asset["name"]: asset["browser_download_url"] for asset in official["assets"]},
        })
        self.assertEqual(self.requests, [server.RELEASE_API_URL, official["assets"][0]["browser_download_url"]])

    def test_signed_required_and_optional_override_major_rule(self):
        for version, required in (("2.9.0", True), ("3.0.2", False)):
            with self.subTest(version=version):
                server._UPDATE_CACHE["payload"] = None
                self.pages[1] = [self.release(version, required=required, summary="Changes", backup_recommended=False)]
                result = self.check()
                self.assertEqual(result["required"], required)
                self.assertTrue(result["installable"])
                self.assertEqual(result["releaseSummary"], "Changes")
                self.assertFalse(result["backupRecommended"])

    def test_major_ahead_without_any_assets_is_never_required(self):
        self.pages[1] = [self.release("3.0.2", platform=None)]
        result = self.check()
        self.assertTrue(result["available"])
        self.assertFalse(result["required"])
        self.assertFalse(result["installable"])
        self.assertNotIn("requiredVersion", result)
        self.assertEqual(self.requests, [server.RELEASE_API_URL])

    def test_missing_platform_or_failed_manifest_leaves_manual_update_available(self):
        other_platform = self.release("3.0.2", platform="macos-arm64", required=True)
        omitted_archive = self.release("3.0.3", required=True)
        omitted_archive["assets"].pop()
        wrong_version = self.release("3.0.4", required=True)
        wrong_url = wrong_version["assets"][0]["browser_download_url"]
        self.manifests[wrong_url] = self.manifests[omitted_archive["assets"][0]["browser_download_url"]]
        valid = self.release("3.0.5", required=True)
        failed_url = valid["assets"][0]["browser_download_url"]
        for item in (other_platform, omitted_archive, wrong_version, valid):
            with self.subTest(tag=item["tag_name"]):
                self.manifests.pop(failed_url, None)
                server._UPDATE_CACHE["payload"] = None
                self.pages[1] = [item]
                result = self.check()
                self.assertTrue(result["available"])
                self.assertFalse(result["installable"])
                self.assertFalse(result["required"])

    def test_optional_official_leaves_newer_beta_as_candidate(self):
        server.update_settings_file(beta_updates=True)
        self.pages[1] = [self.release("3.0.3", beta=True, required=True, summary="Beta changes"),
                         self.release("3.0.2", required=False)]
        result = self.check()
        self.assertEqual((result["latest"], result["channel"]), ("3.0.3", "beta"))
        self.assertFalse(result["required"])
        self.assertEqual(result["releaseSummary"], "Beta changes")

    def test_rollback_cooldown_and_result_are_read_on_cache_hits(self):
        self.pages[1] = [self.release("3.0.2")]
        self.assertTrue(self.check()["required"])
        self.job.dir.mkdir()
        path = self.job.dir / "result.json"
        updater._write_result(path, "rolled_back", "2.8.1", "3.0.1", "Different version")
        self.assertTrue(self.check()["required"])
        updater._write_result(path, "rolled_back", "2.8.1", "3.0.2", "Failed health check")
        self.assertIn("lastResult", self.job.status())  # legacy endpoint must not consume the persisted result
        result = self.check()
        self.assertFalse(result["required"])
        self.assertFalse(result["backupRecommended"])
        self.assertNotIn("requiredVersion", result)
        self.assertEqual(result["lastResult"],
                         {"status": "rolled_back", "from": "2.8.1", "to": "3.0.2", "reason": "Failed health check"})
        updater._write_result(path, "error", "2.8.1", "3.0.2", "Retry interrupted")
        self.assertFalse(self.check()["required"])
        with patch.object(updater.time, "time", return_value=time.time() + 86400):
            self.assertTrue(self.check()["required"])
        self.assertEqual(len(self.requests), 2)

    def test_staged_and_helper_ready_follow_files_even_when_checks_are_disabled(self):
        server.update_settings_file(check_updates=False)
        staging = self.job.dir / "staged-3.0.2"
        win_app(staging, "3.0.2")
        (staging / "ready").write_text("2.8.1")
        (staging / "apply.py").touch()
        result = self.check()
        self.assertTrue(result["staged"])
        self.assertFalse(result["helperReady"])
        self.job.helper_path.touch()
        self.assertTrue(self.check()["helperReady"])
        self.job.helper_path.unlink()
        self.assertFalse(self.check()["helperReady"])
        (staging / "ready").unlink()
        self.assertFalse(self.check()["staged"])
        self.assertEqual(self.requests, [])

    @unittest.skipIf(sys.platform == "win32", "Windows launches PowerShell scripts by reading them")
    def test_non_executable_mac_helper_is_not_ready(self):
        self.job.platform = "darwin"
        staging = self.job.dir / "staged-3.0.2"
        mac_app(staging, "3.0.2")
        (staging / "ready").write_text("2.8.1")
        (staging / "apply.py").touch()
        self.job.helper_path.touch(mode=0o600)
        self.assertEqual(self.job.staged_status("3.0.2"), {"staged": True, "helperReady": False})
        self.job.helper_path.chmod(0o700)
        self.assertEqual(self.job.staged_status("3.0.2"), {"staged": True, "helperReady": True})


class SigningTest(unittest.TestCase):
    def test_sign_flags_use_same_manifest_format_as_2_8_1(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            mac, win = root / "mac.zip", root / "win.zip"
            for archive in (mac, win):
                archive.write_bytes(b"fixture")
            options = [([], None, True), (["--required", "--summary", "A" * 281], True, True),
                       (["--optional", "--no-backup-hint"], False, False)]
            for flags, required, backup in options:
                with self.subTest(flags=flags), patch.object(updater, "_keychain_secret", return_value=SECRET), \
                        patch.object(updater, "UPDATE_PUBLIC_KEY", PUBLIC), redirect_stdout(io.StringIO()):
                    updater._main(["sign", "3.0.2", str(mac), str(win), *flags])
                    raw = (root / updater.MANIFEST_NAME).read_bytes()
                    # verify_manifest is unchanged from v2.8.1, including verification of the full payload.
                    payload = updater.verify_manifest(raw, PUBLIC)
                    self.assertEqual(set(payload["assets"]), {"macos-arm64", "windows-x64"})
                    self.assertIs(payload["backupRecommended"], backup)
                    if required is None:
                        self.assertNotIn("required", payload)
                    else:
                        self.assertIs(payload["required"], required)
                    if "--summary" in flags:
                        self.assertEqual(payload["summary"], "A" * 280)


class ApplyUpdateTest(unittest.TestCase):
    def build(self, base, windows):
        make = win_app if windows else mac_app
        (base / "install").mkdir()
        root = make(base / "install", "2.8.1")
        updates = base / "data" / "updates"
        staging = updates / "staged-3.0.2"
        staging.mkdir(parents=True)
        staged = make(staging, "3.0.2", "new")
        (staging / "ready").write_text("2.8.1")
        backup = base / "install" / "previous"
        for path in ("settings.json", "schedules.json", "work-checkpoints/one.json", "skills/one.json",
                     "speech/model", "caches/cache", "WebView2/cache"):
            item = updates.parent / path
            item.parent.mkdir(parents=True, exist_ok=True)
            item.write_text(path)
        return root, staged, backup, updates / "result.json"

    def test_healthy_backend_with_failed_webview_rolls_back(self):
        with TemporaryDirectory() as directory:
            root, staged, backup, result = self.build(Path(directory), False)
            installed = root / "Contents"
            marker = Path("MacOS/Pipkin")
            snapshot = result.parent / "snapshot-2.8.1-to-3.0.2"
            started = []
            clock = 0
            process = Mock()
            process.poll.return_value = None

            def launch(_root, _windows):
                started.append((installed / marker).read_text())
                return process

            def backend_health(*_args, **_kwargs):
                self.assertTrue((backup / marker).exists())
                self.assertTrue((snapshot / "work-checkpoints/one.json").exists())
                self.assertFalse(result.exists())
                return io.BytesIO(b'{"ok":true,"version":"3.0.2","appReady":false}')

            def advance(seconds):
                nonlocal clock
                clock += seconds

            opener = Mock()
            opener.open.side_effect = backend_health
            with patch.object(updater.sys, "platform", "darwin"), \
                    patch.object(updater, "_launch_app", side_effect=launch), \
                    patch.object(updater.urllib.request, "build_opener", return_value=opener), \
                    patch.object(updater.time, "monotonic", side_effect=lambda: clock), \
                    patch.object(updater.time, "sleep", side_effect=advance), \
                    patch.object(updater, "_stop_app") as stop:
                updater._apply_update(root, staged, backup, result, 0, "2.8.1", "3.0.2", 8765, 0)
            self.assertEqual(clock, 90)
            self.assertGreater(opener.open.call_count, 1)
            self.assertEqual(len(started), 2)
            self.assertIn("new", started[0])
            self.assertIn("old", started[1])
            stop.assert_called_once()
            self.assertFalse(backup.exists())
            self.assertFalse(staged.exists())
            self.assertEqual(json.loads(result.read_text())["status"], "rolled_back")
            self.assertIn("did not report ready within 90 seconds", json.loads(result.read_text())["reason"])
            self.assertEqual({path.relative_to(snapshot).as_posix() for path in snapshot.rglob("*") if path.is_file()},
                             {"settings.json", "schedules.json", "work-checkpoints/one.json", "skills/one.json"})

    def test_windows_worker_stops_orphan_before_rename_and_retries_locks(self):
        with TemporaryDirectory(prefix="Pipkin update's ") as directory:
            root, staged, backup, result = self.build(Path(directory), True)
            helper = result.parent / "apply-update.ps1"
            script = updater.helper_script(root, staged, backup, result, 0, "3.0.2", "win32",
                                           current_version="2.8.1")
            helper.write_text(script, encoding="utf-8-sig")
            steps = [script.index(part) for part in ("Get-CimInstance Win32_Process", "$process.Kill()",
                                                     "$process.WaitForExit(", "$process.Dispose()",
                                                     "if ($StopInstall)", "'apply'", " $AppPid\n")]
            self.assertEqual(steps, sorted(steps))
            self.assertIn("[PipkinInstallPath]::Normalize($Matches.script) -eq $server", script)
            self.assertIn("[PipkinInstallPath]::Normalize($_.ExecutablePath) -eq $shell", script)
            events = []
            shell = Mock()
            shell.poll.return_value = 1
            backend_running = False
            real_rename = Path.rename
            real_remove = shutil.rmtree
            locked_once = set()

            def stop(command, **options):
                nonlocal backend_running
                self.assertEqual(command[-3:], ["-File", str(helper), "-StopInstall"])
                self.assertEqual(options["timeout"], 20)
                events.append("stop orphan" if backend_running else "stop old")
                backend_running = False

            def launch(_root, _windows):
                nonlocal backend_running
                version = (root / "Pipkin.exe").read_text()
                events.append(f"launch {version}")
                backend_running = version == "new"
                return shell

            def rename(source, target):
                if source in (root, backup):
                    self.assertFalse(backend_running)
                    step = "restore" if source == backup else "backup" if target == backup else "rename aside"
                    if step not in locked_once:
                        locked_once.add(step)
                        error = OSError("Sharing violation")
                        error.winerror = 32
                        raise error
                    events.append(step)
                return real_rename(source, target)

            def remove(path, *args, **kwargs):
                if Path(path).name.startswith("Pipkin.failed-"):
                    self.assertEqual((root / "Pipkin.exe").read_text(), "old")
                    events.append("delete failed build")
                return real_remove(path, *args, **kwargs)

            with patch.object(updater.sys, "platform", "win32"), \
                    patch.dict(updater.os.environ, {"SystemRoot": r"C:\Windows", "PIPKIN_UPDATE_NO_RELAUNCH": "0"}), \
                    patch.object(updater.subprocess, "CREATE_NO_WINDOW", 0, create=True), \
                    patch.object(updater.subprocess, "run", side_effect=stop), \
                    patch.object(updater, "_launch_app", side_effect=launch), \
                    patch.object(Path, "rename", rename), \
                    patch.object(updater.shutil, "rmtree", side_effect=remove), \
                    patch.object(updater.urllib.request, "build_opener", return_value=Mock()), \
                    patch.object(updater.time, "sleep") as sleep:
                # build_opener is stubbed: with sys.platform faked to win32, a real one on macOS/Linux would try
                # to load the Windows certificate store and fail before the health check runs.
                updater._apply_update(root, staged, backup, result, 0, "2.8.1", "3.0.2", 8765, 0)
            shell.poll.assert_called_once()
            self.assertEqual(sleep.call_count, 3)
            self.assertEqual(events, ["stop old", "backup", "launch new", "stop orphan", "rename aside",
                                      "restore", "delete failed build", "launch old"])
            outcome = json.loads(result.read_text())
            self.assertEqual(outcome["status"], "rolled_back")
            self.assertIn("exited before it was ready", outcome["reason"])

    def test_windows_restore_keeps_both_builds_when_backup_rename_fails(self):
        with TemporaryDirectory() as directory:
            root, staged, backup, _ = self.build(Path(directory), True)
            root.rename(backup)
            staged.rename(root)
            real_rename = Path.rename

            def rename(source, target):
                if source == backup:
                    raise OSError("Cannot restore backup")
                return real_rename(source, target)

            with patch.object(Path, "rename", rename):
                with self.assertRaisesRegex(OSError, "Cannot restore backup"):
                    updater._restore_windows_build(root, backup)
            self.assertEqual((root / "Pipkin.exe").read_text(), "new")
            self.assertEqual((backup / "Pipkin.exe").read_text(), "old")

    def test_ready_target_version_keeps_new_build_and_snapshot(self):
        with TemporaryDirectory() as directory:
            root, staged, backup, result = self.build(Path(directory), False)
            process = Mock()
            process.poll.return_value = None
            port = 19876
            url = f"http://127.0.0.1:{port}/health"
            opener = Mock()
            opener.open.side_effect = [io.BytesIO(b'{"ok":true,"version":"2.8.1","appReady":true}'),
                                       io.BytesIO(b'{"ok":true,"version":"3.0.2"}'),
                                       io.BytesIO(b'{"ok":true,"version":"3.0.2","appReady":"true"}'),
                                       io.BytesIO(b'{"ok":true,"version":"3.0.2","appReady":true}')]
            with patch.object(updater.sys, "platform", "darwin"), \
                    patch.object(updater, "_launch_app", return_value=process) as launch, \
                    patch.object(updater.urllib.request, "build_opener", return_value=opener):
                updater._apply_update(root, staged, backup, result, 0, "2.8.1", "3.0.2", port, 0, health_timeout=2)
            launch.assert_called_once()
            self.assertEqual([call.args[0] for call in opener.open.call_args_list], [url] * 4)
            self.assertIn("new", (root / "Contents/MacOS/Pipkin").read_text())
            self.assertFalse(backup.exists())
            self.assertTrue((result.parent / "snapshot-2.8.1-to-3.0.2/settings.json").exists())
            self.assertEqual(json.loads(result.read_text())["status"], "ok")

    def test_snapshot_copy_failure_relaunches_old_build_with_cooldown_and_retry(self):
        with TemporaryDirectory() as directory:
            root, staged, backup, result = self.build(Path(directory), True)
            job = updater.Updater(result.parent.parent, root=root, platform_name="win32")
            payload = {"available": True, "installable": True, "required": True, "requiredVersion": "3.0.2"}

            def relaunch(reopened, windows):
                self.assertEqual(reopened, root)
                self.assertTrue(windows)
                self.assertIn("old", (root / "Pipkin.exe").read_text())
                self.assertFalse(staged.parent.exists())
                self.assertTrue(result.exists())

            with patch.object(updater.sys, "platform", "win32"), \
                    patch.object(updater, "_stop_windows_install"), \
                    patch.object(updater.shutil, "copytree", side_effect=OSError(errno.ENOSPC, "No space left")), \
                    patch.object(updater, "_launch_app", side_effect=relaunch) as launch, \
                    patch.object(server, "UPDATER", job):
                updater._apply_update(root, staged, backup, result, 0, "2.8.1", "3.0.2", 8765, 0)
                view = server._update_view(payload)
                self.assertTrue(view["available"])
                self.assertTrue(view["installable"])
                self.assertFalse(view["required"])
                self.assertNotIn("requiredVersion", view)
                self.assertEqual(view["lastResult"]["status"], "error")
                self.assertIn("No space left", view["lastResult"]["reason"])
                self.assertTrue(server._update_view({**payload, "requiredVersion": "3.0.3"})["required"])
                recorded = json.loads(result.read_text())["rollbacks"]["3.0.2"]
                with patch.object(updater.time, "time", return_value=recorded + 86400):
                    self.assertTrue(server._update_view(payload)["required"])
            launch.assert_called_once()
            self.assertFalse(backup.exists())

    def test_failed_restore_does_not_start_cooldown(self):
        with TemporaryDirectory() as directory:
            root, staged, backup, result = self.build(Path(directory), False)
            with patch.object(updater.sys, "platform", "darwin"), \
                    patch.object(updater, "_launch_app") as launch, \
                    patch.object(updater, "_wait_for_health", side_effect=updater.UpdateError("Page failed")), \
                    patch.object(updater, "_stop_app", side_effect=OSError("Could not stop new app")):
                updater._apply_update(root, staged, backup, result, 0, "2.8.1", "3.0.2", 8765, 0)
            launch.assert_called_once()
            self.assertTrue(backup.exists())
            job = updater.Updater(result.parent.parent)
            last_result, cooldown = job.update_result("3.0.2")
            self.assertEqual(last_result["status"], "error")
            self.assertIn("could not be restored", last_result["reason"])
            self.assertFalse(cooldown)

    @unittest.skipIf(sys.platform == "win32", "requires /bin/sh")
    def test_generated_shell_helper_rolls_back_when_new_app_exits(self):
        with TemporaryDirectory(prefix="Pipkin update's ") as directory:
            root, staged, backup, result = self.build(Path(directory), False)
            marker = root.parent / "relaunched"
            (root / "Contents/MacOS/Pipkin").write_text("#!/bin/sh\ntouch ./../relaunched\n")
            (staged / "Contents/MacOS/Pipkin").write_text("#!/bin/sh\nexit 1\n")
            shutil.copyfile(updater.__file__, staged.parent / "apply.py")
            script = result.parent / "apply-update.sh"
            script.write_text(updater.helper_script(root, staged, backup, result, 0, "3.0.2", "darwin",
                                                    current_version="2.8.1"))
            env = {**os.environ, "PIPKIN_UPDATE_NO_RELAUNCH": "0"}
            subprocess.run(["/bin/sh", str(script), "0"], check=True, timeout=10, env=env)
            deadline = time.monotonic() + 2
            while not marker.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(marker.exists())
            self.assertEqual(json.loads(result.read_text())["status"], "rolled_back")
            self.assertFalse(script.exists())

    @unittest.skipUnless(sys.platform == "win32", "requires Windows process and directory handles")
    def test_generated_powershell_helper_stops_orphans_before_apply_and_rollback(self):
        with TemporaryDirectory(prefix="Pipkin update's ") as directory:
            base = Path(directory)
            root, staged, backup, result = self.build(base, True)
            source = base / "Fixture.cs"
            source.write_text(r'''
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

class Fixture {
    static int Main() {
        var root = Path.GetDirectoryName(typeof(Fixture).Assembly.Location);
        if (!File.Exists(Path.Combine(root, "crash"))) {
            File.WriteAllText(Path.Combine(root, "relaunched"), "old");
            return 0;
        }
        Process.Start(new ProcessStartInfo(Environment.GetEnvironmentVariable("PIPKIN_TEST_PYTHON"),
            "\"" + Path.Combine(root, "server.py") + "\"") {
            UseShellExecute = false, WorkingDirectory = root, CreateNoWindow = true
        });
        for (int i = 0; i < 400; ++i) {
            if (File.Exists(Path.Combine(root, "..", "Pipkin.backend-ready"))) Environment.Exit(23);
            Thread.Sleep(25);
        }
        return 24;
    }
}
''')
            powershell = ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]
            (root / "Pipkin.exe").unlink()
            subprocess.run(powershell + ["-Command", "Add-Type -Path " + updater._ps_quote(source) +
                                         " -OutputAssembly " + updater._ps_quote(root / "Pipkin.exe") +
                                         " -OutputType ConsoleApplication"], check=True, timeout=30)
            shutil.copyfile(root / "Pipkin.exe", staged / "Pipkin.exe")
            backend = (
                "import os, time\n"
                "from pathlib import Path\n"
                "ready = Path('..') / (Path.cwd().name + '.backend-ready')\n"
                "with ready.with_suffix('.pending').open('w') as marker:\n"
                "    marker.write(str(os.getpid()))\n"
                "ready.with_suffix('.pending').replace(ready)\n"
                "time.sleep(120)\n"
            )
            other = base / "Other Pipkin"
            other.mkdir()
            (other / "server.py").write_text(backend)
            for folder in (root, staged):
                with (folder / "server.py").open("a") as file:
                    file.write(backend)
                (folder / "crash").touch()
            env = {**os.environ, "PIPKIN_TEST_PYTHON": sys.executable, "PIPKIN_UPDATE_NO_RELAUNCH": "0"}
            ready = root.parent / "Pipkin.backend-ready"
            unrelated = subprocess.Popen([sys.executable, str(other / "server.py"), str(root / "server.py")], cwd=other)
            try:
                crashed = subprocess.run([str(root / "Pipkin.exe")], cwd=root, env=env, timeout=15)
                self.assertEqual(crashed.returncode, 23)
                original_pid = int(ready.read_text())
                self.assertFalse(updater._wait_for_exit(original_pid, 0))
                ready.rename(ready.with_suffix(".old"))
                (root / "crash").unlink()

                shutil.copyfile(updater.__file__, staged.parent / "apply.py")
                helper = result.parent / "apply-update.ps1"
                helper.write_text(updater.helper_script(root, staged, backup, result, original_pid, "3.0.2",
                                                        "win32", current_version="2.8.1"), encoding="utf-8-sig")
                subprocess.run(powershell + ["-File", str(helper), "-AppPid", "0"], check=True, env=env, timeout=100)
                outcome = json.loads(result.read_text())
                self.assertEqual(outcome["status"], "rolled_back", outcome)
                self.assertIn("exited before it was ready", outcome["reason"])
                self.assertTrue(updater._wait_for_exit(original_pid, 0))
                self.assertTrue(updater._wait_for_exit(int(ready.read_text()), 0))
                self.assertIsNone(unrelated.poll())
                self.assertIn('APP_VERSION = "2.8.1"', (root / "server.py").read_text())
                deadline = time.monotonic() + 5
                while not (root / "relaunched").exists() and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertTrue((root / "relaunched").exists())
                self.assertFalse(backup.exists())
                self.assertFalse(list(root.parent.glob("Pipkin.failed-*")))
            finally:
                unrelated.kill()
                unrelated.wait(timeout=5)
                for marker in (ready, ready.with_suffix(".old")):
                    if marker.exists():
                        pid = int(marker.read_text())
                        if not updater._wait_for_exit(pid, 0):
                            os.kill(pid, signal.SIGTERM)
                            updater._wait_for_exit(pid, 5)

    def test_health_endpoint_and_version_probe(self):
        sessions = patch.object(server, "SESSIONS", server.BrowserSessions())
        sessions.start()
        self.addCleanup(sessions.stop)
        try:
            listener = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
        except PermissionError as error:
            self.skipTest(f"loopback bind blocked by sandbox: {error}")
        self.addCleanup(listener.server_close)
        thread = Thread(target=listener.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(listener.shutdown)
        port = listener.server_port
        opener = build_opener(ProxyHandler({}))
        with opener.open(f"http://127.0.0.1:{port}/health", timeout=2) as response:
            health = json.load(response)
        self.assertIs(health["ok"], True)
        self.assertEqual(health["version"], server.APP_VERSION)
        self.assertIs(health["appReady"], False)
        origin = f"http://127.0.0.1:{port}"
        request = Request(origin + "/api/app-ready", method="POST", headers={"Origin": origin})
        with opener.open(request, timeout=2) as response:
            self.assertEqual(response.status, 200)
        process = Mock()
        process.poll.return_value = None
        updater._wait_for_health(process, port, server.APP_VERSION, timeout=2)
        with self.assertRaisesRegex(updater.UpdateError, "did not report ready"):
            updater._wait_for_health(process, port, "9.9.9", timeout=0.4)

    def test_app_ready_requires_local_host_and_same_origin(self):
        host = "127.0.0.1:8765"
        origin = "http://" + host
        for sent_host, sent_origin, fetch_site, status in (
                ("example.com", origin, "same-origin", 403),
                (host, "https://example.com", "same-origin", 403),
                (host, None, "same-origin", 403),
                (host, origin, "cross-site", 403),
                (host, origin, "same-origin", 200)):
            with self.subTest(host=sent_host, origin=sent_origin, fetch_site=fetch_site), \
                    patch.object(server, "SESSIONS", server.BrowserSessions()) as sessions:
                handler = server.ChatHandler.__new__(server.ChatHandler)
                handler.path = "/api/app-ready"
                handler.server = SimpleNamespace(server_port=8765)
                handler.send_json = Mock()
                handler.headers = Message()
                handler.headers["Host"] = sent_host
                if sent_origin is not None:
                    handler.headers["Origin"] = sent_origin
                handler.headers["Sec-Fetch-Site"] = fetch_site
                handler.do_POST()
                self.assertEqual(handler.send_json.call_args.args[0], status)
                self.assertIs(sessions.app_ready, status == 200)
                self.assertEqual(sessions.app_ready_at is not None, status == 200)
                handler.path = "/health"
                handler.headers.replace_header("Host", host)
                handler.do_GET()
                health_status, health = handler.send_json.call_args.args
                self.assertEqual(health_status, 200)
                self.assertIs(health["appReady"], status == 200)

    def test_health_handler_marks_stopping_server_unhealthy(self):
        handler = SimpleNamespace(path="/health", check_host=lambda: True, send_json=Mock())
        for stopping in (False, True):
            sessions = SimpleNamespace(stopping=stopping, app_ready=True)
            with self.subTest(stopping=stopping), patch.object(server, "SESSIONS", sessions):
                server.ChatHandler.do_GET(handler)
                status, payload = handler.send_json.call_args.args
                self.assertEqual(status, 503 if stopping else 200)
                self.assertIs(payload["ok"], not stopping)
                self.assertEqual(payload["version"], server.APP_VERSION)
                self.assertIs(payload["appReady"], True)


class DownloadProtocolErrorTest(unittest.TestCase):
    def test_incomplete_read_ends_in_a_retryable_error(self):
        import http.client
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            job = updater.Updater(Path(tmp), root=Path(tmp), platform_name="win32")
            (Path(tmp) / "updates").mkdir(exist_ok=True)
            job.dir.mkdir(parents=True, exist_ok=True)
            (job.dir / "download.part").write_bytes(b"partial")
            with patch.object(job, "_stage", side_effect=http.client.IncompleteRead(b"x", 10)):
                job._run({"version": "9.9.9"}, "3.0.2", 0)
            self.assertEqual(job.state["state"], "error")
            self.assertFalse((job.dir / "download.part").exists())


class MacIconRefreshTest(unittest.TestCase):
    def test_refresh_reregisters_bundle_and_never_raises(self):
        with TemporaryDirectory() as tmp:
            app = Path(tmp) / "Pipkin.app"
            (app / "Contents").mkdir(parents=True)
            (app / "Contents" / "Info.plist").write_bytes(b"x")
            os.utime(app, (1, 1))
            lsregister = Path(tmp) / "lsregister"
            lsregister.write_text("")
            with patch.object(updater, "LSREGISTER", str(lsregister)), \
                    patch.object(updater.subprocess, "Popen") as run:
                updater._refresh_mac_bundle(app)
            self.assertGreater(app.stat().st_mtime, 1)
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0], [str(lsregister), "-f", str(app)])
            with patch.object(updater, "LSREGISTER", str(lsregister)), \
                    patch.object(updater.subprocess, "Popen", side_effect=OSError("no lsregister")):
                updater._refresh_mac_bundle(app)   # a missing or broken lsregister must not fail the update
