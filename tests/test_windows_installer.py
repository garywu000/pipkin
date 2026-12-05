"""Windows installer contract checks that run without Windows build tools."""
from configparser import ConfigParser
from http.server import ThreadingHTTPServer
from pathlib import Path, PureWindowsPath
import re
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch
from urllib.request import ProxyHandler, build_opener

import server
import updater


ROOT = Path(__file__).resolve().parents[1]
APP_ID = "{{930FE453-BE47-4B19-A7A2-E964A4834A72}"


class WindowsInstallerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.installer = (ROOT / "windows" / "installer.iss").read_text(encoding="utf-8-sig")
        setup = ConfigParser(interpolation=None)
        setup.read_string(cls.installer.split("[Files]", 1)[0])
        cls.setup = setup["Setup"]

    def test_per_user_installation_and_separate_uninstaller(self):
        self.assertEqual(self.setup["PrivilegesRequired"], "lowest")
        self.assertEqual(self.setup.get("PrivilegesRequiredOverridesAllowed", ""), "")
        self.assertEqual(self.setup["DefaultDirName"], r"{localappdata}\Programs\Pipkin")
        self.assertEqual(self.setup["DisableDirPage"], "yes")
        self.assertEqual(self.setup["UninstallFilesDir"], r"{localappdata}\Programs\Pipkin-Uninstall")
        install_dir = PureWindowsPath(self.setup["DefaultDirName"])
        uninstall_dir = PureWindowsPath(self.setup["UninstallFilesDir"])
        self.assertFalse(uninstall_dir.is_relative_to(install_dir))

    def test_installer_identity_and_platform(self):
        self.assertEqual(self.setup["AppId"], APP_ID)
        self.assertEqual(self.setup["OutputBaseFilename"], "Pipkin-windows-x64-setup")
        self.assertEqual(self.setup["ArchitecturesAllowed"], "x64compatible")
        self.assertEqual(self.setup["ArchitecturesInstallIn64BitMode"], "x64compatible")
        self.assertEqual(self.setup["MinVersion"], "10.0.19045")
        self.assertEqual(self.setup["CloseApplications"], "yes")
        self.assertEqual(self.setup["RestartApplications"], "no")
        self.assertNotIn("@", self.installer)

    def test_release_workflow_uploads_both_windows_artifacts(self):
        workflow = (ROOT / ".github" / "workflows" / "build-windows.yml").read_text(encoding="utf-8")
        windows_job = workflow.split("\n  build-windows:\n", 1)[1]
        uploads = {}
        for step in re.split(r"(?m)^      - ", windows_job):
            if re.search(r"(?m)^        uses: actions/upload-artifact@\S+$", step):
                fields = dict(re.findall(r"(?m)^          (name|path): (.+)$", step))
                uploads[fields["name"]] = fields["path"]
        self.assertEqual(uploads.get("Pipkin-windows-x64"), "windows/dist/Pipkin-windows-x64.zip")
        self.assertEqual(
            uploads.get("Pipkin-windows-x64-setup"), "windows/dist/Pipkin-windows-x64-setup.exe"
        )

    def test_installed_layout_supports_updates(self):
        self.assertIn(r'Source: "{#SourceDir}\*"; DestDir: "{app}"', self.installer)
        self.assertRegex(self.installer, r"(?m)^Source: .*\brecursesubdirs\b")
        with TemporaryDirectory() as directory:
            relative_dir = PureWindowsPath(self.setup["DefaultDirName"]).parts[1:]
            app = Path(directory).resolve().joinpath(*relative_dir)
            app.mkdir(parents=True)
            (app / "Pipkin.exe").touch()
            (app / "updater.py").touch()
            install_root = updater.install_root(app / "updater.py", "win32")
            self.assertEqual(install_root, app)
            self.assertIsNone(updater.install_blocker(install_root, "win32"))

    def test_installed_layout_serves_the_bundled_ui(self):
        with TemporaryDirectory() as directory:
            relative_dir = PureWindowsPath(self.setup["DefaultDirName"]).parts[1:]
            assets = Path(directory).joinpath(*relative_dir, "dist")
            assets.mkdir(parents=True)
            index = (ROOT / "dist" / "index.html").read_bytes()
            (assets / "index.html").write_bytes(index)

            try:
                listener = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
            except PermissionError as error:
                self.skipTest(f"loopback bind blocked by sandbox: {error}")
            with listener, patch.object(server, "ASSETS", assets):
                thread = Thread(target=listener.serve_forever, daemon=True)
                thread.start()
                try:
                    opener = build_opener(ProxyHandler({}))
                    with opener.open(f"http://127.0.0.1:{listener.server_port}/", timeout=2) as response:
                        self.assertEqual(response.read(), index)
                finally:
                    listener.shutdown()
                    thread.join()


if __name__ == "__main__":
    unittest.main()
