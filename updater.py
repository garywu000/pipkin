"""One-click updates: download a signed release, verify it, stage it, and hand a swap-and-relaunch helper to the shell.

Trust model: every release ships `pipkin-update.json`, a manifest listing each download's size and SHA-256, signed with
an Ed25519 key that only exists on the maintainer's Mac (never on GitHub). The app embeds the public key below and
installs nothing whose manifest signature, version, size, or hash does not check out, so a compromised GitHub account
or download host cannot push code through the updater.

Maintainer commands (macOS; the private key lives in the login Keychain):
    python3 updater.py keygen                    # once: create the key, print the public key to paste below
    python3 updater.py sign X.Y.Z <zip> [<zip>] [--required | --optional] [--summary TEXT] [--no-backup-hint]
"""
import argparse
from contextlib import contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import platform
import plistlib
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Lock, Thread
import time
import urllib.request
import uuid
import zipfile

UPDATE_PUBLIC_KEY = "bb0970ffb1ea639ba061710d61b8356632bd27b69fff66129ca2e7a5b81e730d"
MANIFEST_NAME = "pipkin-update.json"
MANIFEST_FORMAT = 1
BUNDLE_ID = "local.browser-model"
DOWNLOAD_PREFIX = "https://github.com/garywu000/pipkin/releases/download/"
MAX_MANIFEST_BYTES = 64 * 1024
MAX_ASSET_BYTES = 400 * 1024 * 1024
KEYCHAIN_SERVICE = "pipkin-release-signing"
VERSION_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
ROLLBACK_COOLDOWN = 24 * 60 * 60
APP_READY_TIMEOUT = 90

# ---------------------------------------------------------------------------------------------------------------
# Ed25519 (RFC 8032), pure Python. Verification is all the app needs; signing is for the maintainer's release step.
# ---------------------------------------------------------------------------------------------------------------
_P = 2 ** 255 - 19
_L = 2 ** 252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, _P - 2, _P) % _P
_SQRT_M1 = pow(2, (_P - 1) // 4, _P)


def _add(p, q):
    x1, y1, z1, t1 = p
    x2, y2, z2, t2 = q
    a = (y1 - x1) * (y2 - x2) % _P
    b = (y1 + x1) * (y2 + x2) % _P
    c = 2 * t1 * t2 * _D % _P
    d = 2 * z1 * z2 % _P
    e, f, g, h = b - a, d - c, d + c, b + a
    return e * f % _P, g * h % _P, f * g % _P, e * h % _P


def _mul(scalar, point):
    result = (0, 1, 1, 0)
    while scalar > 0:
        if scalar & 1:
            result = _add(result, point)
        point = _add(point, point)
        scalar >>= 1
    return result


def _same(p, q):
    return (p[0] * q[2] - q[0] * p[2]) % _P == 0 and (p[1] * q[2] - q[1] * p[2]) % _P == 0


def _recover_x(y, sign):
    if y >= _P:
        return None
    x2 = (y * y - 1) * pow(_D * y * y + 1, _P - 2, _P) % _P
    if x2 == 0:
        return None if sign else 0
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P:
        x = x * _SQRT_M1 % _P
    if (x * x - x2) % _P:
        return None
    return _P - x if (x & 1) != sign else x


_GY = 4 * pow(5, _P - 2, _P) % _P
_GX = _recover_x(_GY, 0)
_G = (_GX, _GY, 1, _GX * _GY % _P)


def _compress(point):
    zinv = pow(point[2], _P - 2, _P)
    x, y = point[0] * zinv % _P, point[1] * zinv % _P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _decompress(data):
    if len(data) != 32:
        return None
    y = int.from_bytes(data, "little")
    sign, y = y >> 255, y & ((1 << 255) - 1)
    x = _recover_x(y, sign)
    return None if x is None else (x, y, 1, x * y % _P)


def _hash_int(*parts):
    return int.from_bytes(hashlib.sha512(b"".join(parts)).digest(), "little")


def _expand(secret):
    digest = hashlib.sha512(secret).digest()
    scalar = int.from_bytes(digest[:32], "little")
    scalar = (scalar & ((1 << 254) - 8)) | (1 << 254)
    return scalar, digest[32:]


def ed25519_public_key(secret):
    return _compress(_mul(_expand(secret)[0], _G))


def ed25519_sign(secret, message):
    scalar, prefix = _expand(secret)
    public = _compress(_mul(scalar, _G))
    r = _hash_int(prefix, message) % _L
    big_r = _compress(_mul(r, _G))
    s = (r + _hash_int(big_r, public, message) * scalar) % _L
    return big_r + s.to_bytes(32, "little")


def ed25519_verify(public, message, signature):
    if len(public) != 32 or len(signature) != 64:
        return False
    a, r = _decompress(public), _decompress(signature[:32])
    s = int.from_bytes(signature[32:], "little")
    if a is None or r is None or s >= _L:
        return False
    h = _hash_int(signature[:32], public, message) % _L
    return _same(_mul(s, _G), _add(r, _mul(h, a)))


# ---------------------------------------------------------------------------------------------------------------
# Manifest
# ---------------------------------------------------------------------------------------------------------------
class UpdateError(Exception):
    """A user-facing reason the update cannot continue."""


def parse_version(value):
    match = VERSION_RE.match(str(value or "").strip().lstrip("v"))
    return tuple(int(part) for part in match.groups()) if match else None


def canonical(payload):
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()


def make_manifest(version, files, secret, *, required=None, summary=None, backup_recommended=None):
    """files: {asset_key: Path}. Returns the signed manifest dict."""
    payload = {"format": MANIFEST_FORMAT, "app": "pipkin", "version": version, "assets": {}}
    if required is not None:
        payload["required"] = required
    if summary is not None:
        payload["summary"] = summary[:280]
    if backup_recommended is not None:
        payload["backupRecommended"] = backup_recommended
    for key, path in files.items():
        data = Path(path).read_bytes()
        payload["assets"][key] = {"name": Path(path).name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    return {"payload": payload, "signature": ed25519_sign(secret, canonical(payload)).hex()}


def verify_manifest(raw, public_hex=None):
    """Returns the verified payload, or raises UpdateError."""
    public_hex = public_hex or UPDATE_PUBLIC_KEY
    try:
        doc = json.loads(raw.decode("utf-8"))
        payload, signature = doc["payload"], bytes.fromhex(doc["signature"])
        public = bytes.fromhex(public_hex)
    except (ValueError, KeyError, TypeError, AttributeError, UnicodeDecodeError) as error:
        raise UpdateError("The update information is unreadable.") from error
    if not isinstance(payload, dict) or not ed25519_verify(public, canonical(payload), signature):
        raise UpdateError("The update's signature did not match. Pipkin did not install it.")
    if payload.get("format") != MANIFEST_FORMAT or payload.get("app") != "pipkin" or not parse_version(payload.get("version")):
        raise UpdateError("The update information is for a different app or format.")
    assets = payload.get("assets")
    if not isinstance(assets, dict):
        raise UpdateError("The update information lists no downloads.")
    for entry in assets.values():
        if (not isinstance(entry, dict) or not re.fullmatch(r"[A-Za-z0-9._-]{1,80}", str(entry.get("name", "")))
                or not isinstance(entry.get("size"), int) or not 0 < entry["size"] <= MAX_ASSET_BYTES
                or not re.fullmatch(r"[0-9a-f]{64}", str(entry.get("sha256", "")))):
            raise UpdateError("The update information has an invalid download entry.")
    return payload


def asset_key(platform_name=None, machine=None):
    plat = platform_name or sys.platform
    if plat == "darwin":
        arch = machine or platform.machine()
        return "macos-arm64" if arch == "arm64" else "macos-x86_64"
    if plat == "win32":
        return "windows-x64"
    return None


# ---------------------------------------------------------------------------------------------------------------
# Where Pipkin is installed, and whether it can replace itself
# ---------------------------------------------------------------------------------------------------------------
def install_root(here=None, platform_name=None):
    """The folder to replace (Pipkin.app or the Windows Pipkin folder), or None when running from source."""
    plat = platform_name or sys.platform
    here = Path(here or __file__).resolve().parent
    if plat == "darwin":
        bundle = here.parent.parent
        if here.name == "Resources" and here.parent.name == "Contents" and bundle.suffix == ".app":
            try:
                info = plistlib.loads((bundle / "Contents" / "Info.plist").read_bytes())
            except (OSError, ValueError):
                return None
            return bundle if info.get("CFBundleIdentifier") == BUNDLE_ID else None
        return None
    if plat == "win32":
        return here if (here / "Pipkin.exe").is_file() and not (here / ".git").exists() else None
    return None


def install_blocker(root, platform_name=None):
    """A sentence explaining why one-click updates are unavailable, or None."""
    plat = platform_name or sys.platform
    if asset_key(plat) is None:
        return "One-click updates are available in the Mac and Windows apps."
    if root is None:
        return "This copy of Pipkin runs from source, so update it with git."
    if "/AppTranslocation/" in Path(root).as_posix():
        return "Move Pipkin to your Applications folder, then reopen it to enable one-click updates."
    if Path(root).name == "previous-version.app" or "/updates/previous-" in Path(root).as_posix():
        return "This is an older backup copy of Pipkin. Quit it and open your main Pipkin app to update."
    if not (os.access(root, os.W_OK) and os.access(root.parent, os.W_OK)):
        return f"Pipkin can't write to {root.parent}, so download the new version from GitHub instead."
    return None


# ---------------------------------------------------------------------------------------------------------------
# Download, verify, extract, and stage
# ---------------------------------------------------------------------------------------------------------------
def _fetch(url, limit, opener, progress=None, sink=None, *, timeout=30):
    if not url.startswith(DOWNLOAD_PREFIX):
        raise UpdateError("The download link is not on Pipkin's GitHub releases page.")
    request = urllib.request.Request(url, headers={"User-Agent": "Pipkin", "Accept": "application/octet-stream"})
    try:
        with (opener or urllib.request.urlopen)(request, timeout=timeout) as response:
            final = getattr(response, "geturl", lambda: url)()
            if not str(final).startswith("https://"):
                raise UpdateError("The download was redirected to an insecure address.")
            received, chunks = 0, []
            while True:
                chunk = response.read(256 * 1024)
                if not chunk:
                    break
                received += len(chunk)
                if received > limit:
                    raise UpdateError("The download is larger than expected.")
                (sink.write(chunk) if sink else chunks.append(chunk))
                if progress:
                    progress(received)
            return received if sink else b"".join(chunks)
    except UpdateError:
        raise
    except OSError as error:
        raise UpdateError("The download stopped. Check your connection and try again.") from error


def _safe_names(archive, top):
    for info in archive.infolist():
        name = info.filename.replace("\\", "/")
        if name.startswith("__MACOSX/"):
            continue
        parts = PurePosixPath(name).parts
        if (not parts or name.startswith("/") or ".." in parts or ":" in parts[0] or parts[0] != top
                or stat.S_ISLNK(info.external_attr >> 16)):
            raise UpdateError("The downloaded archive contains an unsafe path.")


def extract(zip_path, dest, top, platform_name=None):
    """Extracts a verified zip whose single top-level folder is `top` into dest; returns dest/top."""
    plat = platform_name or sys.platform
    with zipfile.ZipFile(zip_path) as archive:
        _safe_names(archive, top)
        if plat == "darwin":
            archive.close()
            # ditto keeps executable bits and the code signature intact, which zipfile does not.
            subprocess.run(["/usr/bin/ditto", "-x", "-k", str(zip_path), str(dest)], check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            archive.extractall(dest)
    staged = Path(dest) / top
    if not staged.is_dir():
        raise UpdateError("The downloaded archive is missing Pipkin.")
    return staged


def check_staged(staged, version, platform_name=None):
    plat = platform_name or sys.platform
    if plat == "darwin":
        try:
            info = plistlib.loads((staged / "Contents" / "Info.plist").read_bytes())
        except (OSError, ValueError) as error:
            raise UpdateError("The downloaded app is incomplete.") from error
        if info.get("CFBundleIdentifier") != BUNDLE_ID or info.get("CFBundleShortVersionString") != version:
            raise UpdateError("The downloaded app does not match the announced version.")
        executable = staged / "Contents" / "MacOS" / "Pipkin"
        if not executable.is_file() or (sys.platform != "win32" and not os.access(executable, os.X_OK)):
            raise UpdateError("The downloaded app is incomplete.")
        return
    server = staged / "server.py"
    if not (staged / "Pipkin.exe").is_file() or not server.is_file():
        raise UpdateError("The downloaded app is incomplete.")
    match = re.search(r'^APP_VERSION = "([^"]+)"', server.read_text(encoding="utf-8", errors="replace"), re.M)
    if not match or match.group(1) != version:
        raise UpdateError("The downloaded app does not match the announced version.")


def _ps_quote(value):
    return "'" + str(value).replace("'", "''") + "'"


_WINDOWS_STOP_INSTALL = r"""
function Stop-InstallProcesses {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PipkinInstallPath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetLongPathNameW(string path, StringBuilder result, uint size);

    public static string Normalize(string path) {
        if (String.IsNullOrEmpty(path)) return null;
        path = path.Replace('/', '\\');
        var expanded = new StringBuilder(260);
        uint size = GetLongPathNameW(path, expanded, (uint)expanded.Capacity);
        if (size >= expanded.Capacity) {
            expanded = new StringBuilder((int)size);
            size = GetLongPathNameW(path, expanded, (uint)expanded.Capacity);
        }
        return size == 0 ? path : expanded.ToString();
    }
}
'@
    # Launchers and CIM can spell the same install using different DOS path aliases.
    $shell = [PipkinInstallPath]::Normalize((Join-Path $InstallRoot 'Pipkin.exe'))
    $server = [PipkinInstallPath]::Normalize((Join-Path $InstallRoot 'server.py'))
    # Match the script argument after the interpreter and its options. In particular,
    # a different script or a -c/-m invocation may mention this path in its arguments.
    $interpreter = '^\s*(?:"[^"]+"|[^\s"]+)\s+'
    $options = '(?:(?:-[23][\w.-]*|-V:\S+|-[bBdEiIOPqRsSuvx]+|-[WX](?:\s+(?:"[^"]*"|\S+)|\S+))\s+)*'
    $scriptArg = $interpreter + $options + '(?:--\s+)?(?:"(?<script>[^"]+)"|(?<script>[^\s"]+))(?=\s|$)'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $snapshot = @(Get-CimInstance Win32_Process -OperationTimeoutSec 3)
        $roots = @($snapshot | Where-Object {
            if ($_.Name -eq 'Pipkin.exe') { [PipkinInstallPath]::Normalize($_.ExecutablePath) -eq $shell }
            elseif ($_.Name -in 'python.exe', 'py.exe', 'python3.exe') {
                $_.CommandLine -match $scriptArg -and [PipkinInstallPath]::Normalize($Matches.script) -eq $server
            }
        } | Sort-Object { $_.Name -ne 'Pipkin.exe' })
        if (!$roots.Count) { return }

        # Capture descendants before stopping their parents. The native shell also
        # spawns this updater, whose launcher and descendants must survive the swap.
        $targets = [Collections.Generic.List[object]]::new()
        $seen = [Collections.Generic.HashSet[uint32]]::new()
        foreach ($entry in $roots) {
            if ($seen.Add($entry.ProcessId)) { $targets.Add($entry) }
        }
        for ($i = 0; $i -lt $targets.Count; $i++) {
            $parent = $targets[$i]
            foreach ($child in $snapshot) {
                if ($child.ParentProcessId -eq $parent.ProcessId -and $child.CreationDate -ge $parent.CreationDate -and
                    $child.ProcessId -ne [uint32]$env:PIPKIN_UPDATE_LAUNCHER_PID -and $seen.Add($child.ProcessId)) {
                    $targets.Add($child)
                }
            }
        }

        # The shell and backend are separate targets. A crashed shell can leave the
        # backend alive, and a shell closing during this scan can still start one.
        foreach ($entry in $targets) {
            if ($clock.ElapsedMilliseconds -ge 20000) { break }
            try { $process = [Diagnostics.Process]::GetProcessById($entry.ProcessId) }
            catch [ArgumentException] { continue }
            try {
                try { $null = $process.Handle }
                catch {
                    if ($process.HasExited) { continue }
                    throw
                }
                if ($process.HasExited -or
                    [Math]::Abs(($process.StartTime - $entry.CreationDate).TotalMilliseconds) -ge 1) { continue }
                try { $process.Kill() }
                catch { if (!$process.HasExited) { throw } }
                $remaining = [Math]::Max(0, 20000 - $clock.ElapsedMilliseconds)
                if (!$process.WaitForExit([int]$remaining)) {
                    throw 'Timed out waiting for Pipkin processes to exit.'
                }
            } finally { $process.Dispose() }
        }
    } while ($clock.ElapsedMilliseconds -lt 20000)
    throw 'Timed out waiting for Pipkin processes to exit.'
}
"""


def helper_script(root, staged, backup, result, server_pid, version, platform_name=None, *,
                  current_version, port=8765):
    """Invoke the isolated worker from the fixed script path used by the native shell."""
    plat = platform_name or sys.platform
    worker = Path(staged).parent / "apply.py"
    args = (sys.executable, "-B", worker, "apply", root, staged, backup, result,
            server_pid, current_version, version, port)
    if plat == "win32":
        command = " ".join(map(_ps_quote, args))
        return (f"param([int]$AppPid = 0, [switch]$StopInstall)\n"
                f"$ErrorActionPreference = 'Stop'\n"
                f"[Environment]::CurrentDirectory = {_ps_quote(Path(result).parent)}\n"
                f"$InstallRoot = {_ps_quote(root)}\n"
                f"{_WINDOWS_STOP_INSTALL}\n"
                "if ($StopInstall) { Stop-InstallProcesses; exit 0 }\n"
                "$env:PIPKIN_UPDATE_LAUNCHER_PID = $PID\n"
                f"& {command} $AppPid\n"
                "exit $LASTEXITCODE\n")
    command = " ".join(shlex.quote(str(arg)) for arg in args)
    return f'#!/bin/sh\ntrap "" HUP\nexec {command} "${{1:-0}}"\n'


def _wait_for_exit(pid, timeout=15):
    if pid <= 0:
        return True
    if sys.platform == "win32":
        from ctypes import WinDLL, WinError, get_last_error
        from ctypes.wintypes import BOOL, DWORD, HANDLE
        kernel = WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = (DWORD, BOOL, DWORD)
        kernel.OpenProcess.restype = HANDLE
        kernel.WaitForSingleObject.argtypes = (HANDLE, DWORD)
        kernel.CloseHandle.argtypes = (HANDLE,)
        handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            if get_last_error() == 87:  # ERROR_INVALID_PARAMETER: the process has exited
                return True
            raise WinError(get_last_error())
        try:
            return kernel.WaitForSingleObject(handle, timeout * 1000) == 0
        finally:
            kernel.CloseHandle(handle)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.25)
    return False


def _snapshot_data(updates, current_version, version):
    data = updates.parent
    snapshot = updates / f"snapshot-{current_version}-to-{version}"

    def excluded(folder, names):
        skip = {"speech", "cache", "caches", "__pycache__"}
        if Path(folder) == data:
            skip.update({"updates", "webview2"})
        return [name for name in names if name.casefold() in skip or (Path(folder) / name).is_symlink()]

    with TemporaryDirectory(dir=updates, prefix=".snapshot-") as temporary:
        prepared = Path(temporary) / "data"
        previous = Path(temporary) / "previous"
        shutil.copytree(data, prepared, ignore=excluded)
        if snapshot.exists():
            snapshot.rename(previous)
        try:
            prepared.rename(snapshot)
        except OSError:
            if previous.exists():
                previous.rename(snapshot)
            raise


def _write_result(path, status, current_version, version, reason, *, kept_previous=False):
    previous = _read_result_file(path) or {}
    now = time.time()
    saved_rollbacks = previous.get("rollbacks")
    rollbacks = {}
    if isinstance(saved_rollbacks, dict):
        rollbacks = {target: at for target, at in saved_rollbacks.items() if _within_cooldown(at, now)}
    if status == "rolled_back" or (status == "error" and kept_previous):
        rollbacks[version] = now
    with TemporaryDirectory(dir=path.parent, prefix=".result-") as temporary:
        prepared = Path(temporary) / "result.json"
        prepared.write_text(json.dumps({"status": status, "from": current_version, "to": version,
                                        "reason": reason, "rollbacks": rollbacks}), encoding="utf-8")
        prepared.replace(path)


def _read_result_file(path):
    try:
        result = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None
    return result if isinstance(result, dict) else None


def _within_cooldown(at, now):
    return type(at) in (int, float) and 0 <= now - at < ROLLBACK_COOLDOWN


@contextmanager
def _lock_update_files(updates):
    """Serialize staging and applying across the server and the detached helper."""
    with (updates / "update.lock").open("a+b") as handle:
        try:
            if sys.platform == "win32":
                import msvcrt
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise UpdateError("Another Pipkin update is already in progress.") from error
        yield


LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"


def _refresh_mac_bundle(root):
    """Tell macOS the app at `root` changed, so Finder and the Dock show the new build's icon instead of a cached one."""
    try:
        os.utime(root, None)
        info = Path(root) / "Contents" / "Info.plist"
        if info.exists():
            os.utime(info, None)
        if Path(LSREGISTER).exists():
            # Fire and forget: the refresh is cosmetic and must never delay the relaunch or the health check.
            subprocess.Popen([LSREGISTER, "-f", str(root)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True)
    except (OSError, subprocess.SubprocessError):
        pass   # cosmetic only: never fail an update over the icon cache


def _launch_app(root, windows):
    executable = root / ("Pipkin.exe" if windows else "Contents/MacOS/Pipkin")
    return subprocess.Popen([str(executable)], cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, start_new_session=not windows)


def _wait_for_health(process, port, version, timeout=APP_READY_TIMEOUT):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise UpdateError("The new Pipkin app exited before it was ready.")
        try:
            with opener.open(f"http://127.0.0.1:{port}/health",
                             timeout=min(1, max(0.01, deadline - time.monotonic()))) as response:
                health = json.loads(response.read(4096))
            if (isinstance(health, dict) and health.get("version") == version
                    and health.get("ok", True) is True and health.get("appReady") is True
                    and time.monotonic() < deadline):
                return
        except (OSError, ValueError, http.client.HTTPException):
            pass
        time.sleep(min(0.25, max(0, deadline - time.monotonic())))
    raise UpdateError(f"The new Pipkin app page did not report ready within {timeout:g} seconds.")


def _stop_app(process):
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait(timeout=10)


def _stop_windows_install(helper):
    powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    try:
        subprocess.run([str(powershell), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                        "-File", str(helper), "-StopInstall"], check=True, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as error:
        raise UpdateError("Could not stop the Pipkin shell and server before moving install files.") from error


def _retry_windows_file_operation(operation, *args):
    for attempt in range(8):
        try:
            return operation(*args)
        except OSError as error:
            # Access denied can also be a transient directory lock on Windows.
            if getattr(error, "winerror", None) not in (5, 32, 33) or attempt == 7:
                raise
            time.sleep(min(0.1 * (attempt + 1), 0.5))


def _install_windows_build(incoming, installed):
    try:
        _retry_windows_file_operation(incoming.rename, installed)
    except OSError as error:
        if getattr(error, "winerror", None) != 17:  # ERROR_NOT_SAME_DEVICE
            raise
        # Finish a cross-volume copy beside the install before publishing it by rename.
        with TemporaryDirectory(dir=installed.parent, prefix=".pipkin-update-") as temporary:
            prepared = Path(temporary) / "Pipkin"
            shutil.copytree(incoming, prepared)
            _retry_windows_file_operation(prepared.rename, installed)


def _restore_windows_build(installed, backup):
    failed = installed.with_name(f"{installed.name}.failed-{uuid.uuid4().hex}")
    moved_failed = installed.exists()
    if moved_failed:
        _retry_windows_file_operation(installed.rename, failed)
    try:
        _retry_windows_file_operation(backup.rename, installed)
    except OSError:
        if moved_failed:
            try:
                _retry_windows_file_operation(failed.rename, installed)
            except OSError as error:
                raise UpdateError(f"Both builds are saved at {backup} and {failed}. {error}") from error
        raise
    if moved_failed:
        try:
            _retry_windows_file_operation(shutil.rmtree, failed)
        except OSError:
            pass  # The restored install is already in place.


def _apply_update(root, staged, backup, result, server_pid, current_version, version, port, app_pid, *,
                  health_timeout=APP_READY_TIMEOUT):
    """Run outside either build so the old files can be moved even on Windows."""
    windows = sys.platform == "win32"
    staging = staged.parent
    try:
        (staging / "ready").unlink()
    except FileNotFoundError:
        return  # Another helper already claimed this update.
    helper = result.parent / ("apply-update.ps1" if windows else "apply-update.sh")
    installed = root if windows else root / "Contents"
    incoming = staged if windows else staged / "Contents"
    # Existing offline staging tests use a fake app and no native shell or server.
    dry_run = not (app_pid or server_pid) and os.environ.get("PIPKIN_UPDATE_NO_RELAUNCH") == "1"
    moved = False
    app_exited = False
    process = None
    reason = ""
    status = "error"
    try:
        if windows:
            _stop_windows_install(helper)
            app_exited = True
        else:
            app_exited = _wait_for_exit(app_pid)
            if not app_exited or not _wait_for_exit(server_pid):
                raise UpdateError("Pipkin was still running, so its files could not be replaced.")
        if backup.exists():
            raise UpdateError("A previous Pipkin build is already saved beside the app.")
        _snapshot_data(result.parent, current_version, version)
        if windows:
            _retry_windows_file_operation(installed.rename, backup)
            moved = True
            _install_windows_build(incoming, installed)
        else:
            installed.rename(backup)
            moved = True
            shutil.move(str(incoming), str(installed))
            _refresh_mac_bundle(root)
        if not dry_run:
            process = _launch_app(root, windows)
            _wait_for_health(process, port, version, health_timeout)
        status = "ok"
    except (OSError, UpdateError) as error:
        reason = str(error)
        if moved:
            try:
                if windows:
                    _stop_windows_install(helper)
                    _restore_windows_build(installed, backup)
                else:
                    if process is not None:
                        _stop_app(process)
                    if installed.exists():
                        shutil.rmtree(installed)
                    backup.rename(installed)
                    _refresh_mac_bundle(root)
                status = "rolled_back"
            except (OSError, subprocess.SubprocessError, UpdateError) as restore_error:
                reason += f" The previous build could not be restored: {restore_error}"
        kept_previous = not moved and installed.exists()
        # Reclaim staging space before recording failures such as a full disk during the snapshot.
        shutil.rmtree(staging, ignore_errors=True)
        try:
            _write_result(result, status, current_version, version, reason, kept_previous=kept_previous)
        finally:
            if app_exited and not dry_run and (status == "rolled_back" or kept_previous):
                _launch_app(root, windows)
    else:
        _write_result(result, status, current_version, version, reason)
        shutil.rmtree(backup, ignore_errors=True)
    finally:
        helper.unlink(missing_ok=True)
        shutil.rmtree(staging, ignore_errors=True)


class Updater:
    """Background download-and-stage job. One per server process."""

    def __init__(self, data_dir, root=None, public_hex=None, opener=None, platform_name=None):
        self.dir = Path(data_dir) / "updates"
        self.root = root
        self.public_hex = public_hex
        self.opener = opener
        self.platform = platform_name or sys.platform
        self.server_pid = os.getpid()
        self.lock = Lock()
        self.state = {"state": "idle"}
        self.result_read = False

    def _read_result(self):
        return _read_result_file(self.dir / "result.json")

    @property
    def helper_path(self):
        return self.dir / ("apply-update.ps1" if self.platform == "win32" else "apply-update.sh")

    def staged_status(self, version=None, current_version=None):
        folders = [self.dir / f"staged-{version}"] if version else self.dir.glob("staged-*")
        staged = False
        for folder in folders:
            app = folder / ("Pipkin" if self.platform == "win32" else "Pipkin.app")
            try:
                source = (folder / "ready").read_text(encoding="utf-8")
                if current_version is None or source == current_version:
                    check_staged(app, folder.name.removeprefix("staged-"), self.platform)
                    staged = True
                    break
            except (OSError, UpdateError):
                continue
        # PowerShell is the executable on Windows. Its script must be readable.
        permission = os.R_OK if self.platform == "win32" else os.R_OK | os.X_OK
        helper = self.helper_path
        helper_ready = staged and (helper.is_file() and os.access(helper, permission)
                                   and (folder / "apply.py").is_file())
        return {"staged": staged, "helperReady": helper_ready}

    def update_result(self, required_version=None):
        result = self._read_result()
        keys = ("status", "from", "to", "reason")
        if not result or result.get("status") not in ("ok", "rolled_back", "error") or not all(
                isinstance(result.get(key), str) for key in keys):
            return None, False
        rollbacks = result.get("rollbacks")
        cooldown = isinstance(rollbacks, dict) and _within_cooldown(rollbacks.get(required_version), time.time())
        return {key: result[key] for key in keys}, cooldown

    def status(self):
        with self.lock:
            status = dict(self.state)
            if not self.result_read:  # Preserve the original one-time notification.
                result = self._read_result()
                if result:
                    self.result_read = True
                    status["lastResult"] = {
                        "ok": result.get("status") == "ok" or result.get("ok") is True,
                        "version": str(result.get("to", result.get("version", "")))[:20],
                        "message": str(result.get("reason", result.get("message", "")))[:300],
                    }
        return status

    def _set(self, **state):
        with self.lock:
            self.state = state

    def start(self, release, current_version, port=8765):
        """release: {"version": "2.0.5", "assets": {name: url}}. Returns the new status."""
        blocker = install_blocker(self.root, self.platform)
        if blocker:
            raise UpdateError(blocker)
        if not (parse_version(release.get("version")) and parse_version(release["version"]) > parse_version(current_version)):
            raise UpdateError("There is no newer version to install.")
        with self.lock:
            if self.state["state"] in ("downloading", "verifying"):
                return dict(self.state)
            if self.staged_status(release["version"], current_version)["helperReady"]:
                self.state = {"state": "ready", "version": release["version"]}
                return dict(self.state)
            self.state = {"state": "downloading", "version": release["version"], "received": 0, "total": 0}
        Thread(target=self._run, args=(release, current_version, port), daemon=True).start()
        return self.status()

    def _run(self, release, current_version, port):
        version = release["version"]
        try:
            self.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            with _lock_update_files(self.dir):
                self._stage(release, version, current_version, port)
        except UpdateError as error:
            self._set(state="error", version=version, error=str(error))
        except Exception:  # noqa: BLE001 — any failure (OSError, BadZipFile, http.client.IncompleteRead, …) must end retryable
            # A dropped connection mid-download raises protocol errors outside OSError; never leave the job "downloading".
            (self.dir / "download.part").unlink(missing_ok=True)
            self._set(state="error", version=version, error="The update could not be prepared. Try again, or download it from GitHub.")
        else:
            self._set(state="ready", version=version)

    def _stage(self, release, version, current_version, port):
        self.helper_path.unlink(missing_ok=True)
        for old in self.dir.glob("staged-*"):
            shutil.rmtree(old)
        urls = release.get("assets") or {}
        if MANIFEST_NAME not in urls:
            raise UpdateError("This release does not support one-click updates yet.")
        payload = verify_manifest(_fetch(urls[MANIFEST_NAME], MAX_MANIFEST_BYTES, self.opener), self.public_hex)
        if payload["version"] != version or parse_version(version) <= parse_version(current_version):
            raise UpdateError("The update information does not match the newest release.")
        entry = payload["assets"].get(asset_key(self.platform))
        if not entry or entry["name"] not in urls:
            raise UpdateError("This release has no download for this computer.")
        self._set(state="downloading", version=version, received=0, total=entry["size"])
        part = self.dir / "download.part"
        digest = hashlib.sha256()

        class Sink:
            def __init__(self, handle):
                self.handle = handle

            def write(self, chunk):
                digest.update(chunk)
                self.handle.write(chunk)

        with open(part, "wb") as handle:
            size = _fetch(urls[entry["name"]], entry["size"], self.opener, sink=Sink(handle),
                          progress=lambda n: self._set(state="downloading", version=version, received=n, total=entry["size"]))
        self._set(state="verifying", version=version)
        if size != entry["size"] or digest.hexdigest() != entry["sha256"]:
            part.unlink(missing_ok=True)
            raise UpdateError("The download did not match the signed release. Pipkin did not install it.")
        staging = self.dir / f"staged-{version}"
        staged = extract(part, staging, "Pipkin" if self.platform == "win32" else "Pipkin.app", self.platform)
        part.unlink(missing_ok=True)
        check_staged(staged, version, self.platform)
        # Windows renames the old folder beside itself (same drive, so it is instant); the Mac swaps Contents/ in
        # place so Pipkin.app keeps its inode and pinned Dock icons never follow a backup folder.
        suffix = ".previous" if self.platform == "win32" else ".previous-contents"
        backup = self.root.with_name(self.root.name + suffix)
        shutil.copyfile(__file__, staging / "apply.py")
        (staging / "ready").write_text(current_version, encoding="utf-8")
        script = staging / self.helper_path.name
        script.write_text(helper_script(self.root, staged, backup, self.dir / "result.json", self.server_pid,
                                        version, self.platform, current_version=current_version, port=port),
                          encoding="utf-8-sig" if self.platform == "win32" else "utf-8")
        if self.platform != "win32":
            script.chmod(0o700)
        script.replace(self.helper_path)


# ---------------------------------------------------------------------------------------------------------------
# Maintainer CLI
# ---------------------------------------------------------------------------------------------------------------
def _keychain_secret():
    try:
        out = subprocess.run(["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
                             check=True, capture_output=True, text=True).stdout.strip()
        return bytes.fromhex(out)
    except (OSError, subprocess.CalledProcessError, ValueError):
        sys.exit("No Pipkin release key in the Keychain. Run: python3 updater.py keygen")


def _main(argv):
    if argv[:1] == ["keygen"]:
        if subprocess.run(["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE],
                          capture_output=True).returncode == 0:
            sys.exit("A Pipkin release key already exists in the Keychain; refusing to replace it.")
        secret = os.urandom(32)
        subprocess.run(["/usr/bin/security", "add-generic-password", "-s", KEYCHAIN_SERVICE, "-a", "pipkin",
                        "-l", "Pipkin release signing key", "-w", secret.hex()], check=True)
        print(ed25519_public_key(secret).hex())
        return
    if argv[:1] == ["sign"]:
        parser = argparse.ArgumentParser(prog="updater.py sign")
        parser.add_argument("version")
        parser.add_argument("zips", nargs="+", type=Path)
        policy = parser.add_mutually_exclusive_group()
        policy.add_argument("--required", dest="required", action="store_const", const=True)
        policy.add_argument("--optional", dest="required", action="store_const", const=False)
        parser.add_argument("--summary")
        parser.add_argument("--no-backup-hint", action="store_true")
        args = parser.parse_args(argv[1:])
        files = {}
        for path in args.zips:
            name = path.name.lower()
            if "windows" in name or name == "win.zip":
                key = "windows-x64"
            else:
                key = "macos-x86_64" if "x86_64" in name else "macos-arm64"
            if key in files:
                parser.error(f"Multiple archives were supplied for {key}.")
            files[key] = path
        secret = _keychain_secret()
        if ed25519_public_key(secret).hex() != UPDATE_PUBLIC_KEY:
            sys.exit("The Keychain key does not match UPDATE_PUBLIC_KEY in updater.py.")
        manifest = make_manifest(args.version, files, secret, required=args.required, summary=args.summary,
                                 backup_recommended=not args.no_backup_hint)
        verify_manifest(json.dumps(manifest).encode())
        out = args.zips[0].parent / MANIFEST_NAME
        out.write_text(json.dumps(manifest, indent=1) + "\n")
        print(f"Wrote {out}")
        return
    sys.exit(__doc__)


if __name__ == "__main__":
    if sys.argv[1:2] == ["apply"]:
        root, staged, backup, result, server_pid, current_version, version, port, app_pid = sys.argv[2:]
        # The worker and its working directory must be outside the installed app.
        os.chdir(Path(result).parent)
        with _lock_update_files(Path(result).parent):
            _apply_update(Path(root), Path(staged), Path(backup), Path(result), int(server_pid),
                          current_version, version, int(port), int(app_pid))
    else:
        _main(sys.argv[1:])
