using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace PipkinWindows;

internal static class Program
{
    private const string InstanceName = "Pipkin.Desktop.8765";
    private const string WindowProperty = InstanceName + ".Window";
    internal static readonly uint ActivateMessage = RegisterWindowMessage(InstanceName + ".Activate");

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern uint RegisterWindowMessage(string name);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    internal static extern bool SetProp(IntPtr hwnd, string name, IntPtr value);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    internal static extern IntPtr RemoveProp(IntPtr hwnd, string name);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetProp(IntPtr hwnd, string name);

    private delegate bool EnumWindowsCallback(IntPtr hwnd, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(uint pid);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

    [STAThread]
    private static void Main()
    {
        using var instance = new Mutex(true, @"Local\" + InstanceName, out bool first);
        if (!first)
        {
            ActivateExistingWindow();
            return;
        }

        try
        {
            ApplicationConfiguration.Initialize();
            Application.Run(new MainWindow());
        }
        finally
        {
            instance.ReleaseMutex();
        }
    }

    internal static void RegisterWindow(IntPtr hwnd) => SetProp(hwnd, WindowProperty, new IntPtr(1));

    internal static void UnregisterWindow(IntPtr hwnd) => RemoveProp(hwnd, WindowProperty);

    private static void ActivateExistingWindow()
    {
        // A simultaneous launch may arrive before the primary window has its handle.
        var timer = Stopwatch.StartNew();
        while (timer.Elapsed < TimeSpan.FromSeconds(5))
        {
            bool posted = false;
            EnumWindows((hwnd, _) =>
            {
                if (GetProp(hwnd, WindowProperty) == IntPtr.Zero) return true;
                if (GetWindowThreadProcessId(hwnd, out uint pid) == 0) return true;
                AllowSetForegroundWindow(pid);
                posted = PostMessage(hwnd, ActivateMessage, IntPtr.Zero, IntPtr.Zero);
                return !posted;
            }, IntPtr.Zero);
            if (posted) return;
            Thread.Sleep(50);
        }
    }
}

internal sealed class MainWindow : Form
{
    private const int Port = 8765;
    private static readonly Uri AppOrigin = new($"http://127.0.0.1:{Port}/");
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
    {
        Timeout = TimeSpan.FromSeconds(2),
        MaxResponseContentBufferSize = 32 * 1024,
    };
    // The SDK may append source revision metadata to the project version.
    private static readonly string? AppVersion = typeof(MainWindow).Assembly
        .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+')[0];
    private static readonly string LogPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Pipkin", "app.log");

    private readonly WebView2 _webView;
    private readonly StartupStatus _statusLabel;
    private Process? _serverProcess;
    private bool _closing;
    private bool _isBusy;

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FlashWindowEx(ref FLASHWINFO pwfi);

    [StructLayout(LayoutKind.Sequential)]
    private struct FLASHWINFO
    {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }

    private const int DwmwaUseImmersiveDarkMode = 20;
    private const uint FlashwAll = 3;
    private const uint FlashwTimerNoFg = 12;

    public MainWindow()
    {
        Text = "Pipkin";
        Width = 1120;
        Height = 780;
        MinimumSize = new Size(760, 520);
        StartPosition = FormStartPosition.CenterScreen;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        _statusLabel = new StartupStatus
        {
            Text = "Starting Pipkin…",
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleCenter,
            Font = new Font("Segoe UI", 11f, FontStyle.Regular),
        };

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            Visible = false,
        };

        Controls.Add(_webView);
        Controls.Add(_statusLabel);

        ApplyTheme(IsWindowsDarkMode());
        Load += async (_, _) => await InitializeAsync();
        FormClosing += OnFormClosing;
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        Program.RegisterWindow(Handle);
        ApplyTitleBarTheme(IsWindowsDarkMode());
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        Program.UnregisterWindow(Handle);
        base.OnHandleDestroyed(e);
    }

    protected override void WndProc(ref Message m)
    {
        if (Program.ActivateMessage != 0 && m.Msg == Program.ActivateMessage && !_closing)
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            return;
        }
        base.WndProc(ref m);
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        if (_isBusy && e.CloseReason == CloseReason.UserClosing)
        {
            var choice = MessageBox.Show(
                this,
                "Pipkin is still working on a reply or Agent run.\n\nClose anyway and stop the current run?",
                "Pipkin",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question,
                MessageBoxDefaultButton.Button2);
            if (choice != DialogResult.Yes)
            {
                e.Cancel = true;
                return;
            }
        }
        ShutdownServer();
    }

    private async Task InitializeAsync()
    {
        try
        {
            var health = await CheckHealthAsync();
            if (_closing) return;
            if (IsReady(health))
            {
                Log($"Using the Pipkin server on {Port} (version {health.Version}).");
            }
            else
            {
                if (!await PreparePortAsync(health))
                {
                    if (!_closing) ShowStartupError($"Pipkin could not replace the listener on port {Port}. See {LogPath}.");
                    return;
                }
                if (_closing) return;

                if (!StartPythonServer(out string? error))
                {
                    ShowStartupError(error ?? "Could not start the local Pipkin server.");
                    return;
                }

                if (!await WaitForServerAsync(TimeSpan.FromSeconds(15)))
                {
                    if (!_closing) ShowStartupError($"Pipkin's local server did not start with version {AppVersion}. See {LogPath}.");
                    return;
                }
            }

            string userDataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Pipkin",
                "WebView2");
            Directory.CreateDirectory(userDataDir);

            var env = await CoreWebView2Environment.CreateAsync(userDataFolder: userDataDir);
            if (_closing) return;
            await _webView.EnsureCoreWebView2Async(env);
            if (_closing) return;
            bool ready = IsReady(await CheckHealthAsync());
            if (_closing) return;
            if (!ready)
            {
                Log($"Server on {Port} stopped responding with version {AppVersion} before navigation.");
                ShowStartupError($"The local Pipkin server changed during startup. Close and reopen Pipkin. See {LogPath}.");
                return;
            }

            var core = _webView.CoreWebView2;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.IsZoomControlEnabled = true;

            core.NavigationStarting += OnNavigationStarting;
            core.NewWindowRequested += OnNewWindowRequested;
            core.WebMessageReceived += OnWebMessageReceived;
            core.PermissionRequested += OnPermissionRequested;

            core.Navigate(AppOrigin.AbsoluteUri);
            _webView.Visible = true;
            _statusLabel.Visible = false;
            _statusLabel.StopSpinner();
        }
        catch (WebView2RuntimeNotFoundException)
        {
            if (_closing) return;
            ShowStartupError(
                "Microsoft Edge WebView2 Runtime is required to run Pipkin.\n\n" +
                "It is built into Windows 11 and can be installed from Microsoft on Windows 10.");
        }
        catch (Exception ex)
        {
            Log($"Startup failed: {ex.Message}");
            if (!_closing) ShowStartupError($"Pipkin could not start:\n\n{ex.Message}");
        }
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out Uri? target))
        {
            e.Cancel = true;
            return;
        }
        if (IsLocalAppUri(target))
        {
            return;
        }
        e.Cancel = true;
        OpenExternalUrl(target);
    }

    // Dictation: Pipkin's own page may use the microphone; nothing else gets the microphone or camera.
    private void OnPermissionRequested(object? sender, CoreWebView2PermissionRequestedEventArgs e)
    {
        if (e.PermissionKind is not (CoreWebView2PermissionKind.Microphone or CoreWebView2PermissionKind.Camera)) return;
        bool local = Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri)
            && uri.Scheme == Uri.UriSchemeHttp
            && string.Equals(uri.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
            && uri.Port == Port;
        e.State = local && e.PermissionKind == CoreWebView2PermissionKind.Microphone
            ? CoreWebView2PermissionState.Allow
            : CoreWebView2PermissionState.Deny;
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        if (Uri.TryCreate(e.Uri, UriKind.Absolute, out Uri? target))
        {
            OpenExternalUrl(target);
        }
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!Uri.TryCreate(e.Source, UriKind.Absolute, out var source) || !IsLocalAppUri(source)) return;
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            string? type = root.TryGetProperty("type", out var typeEl) ? typeEl.GetString() : null;
            if (type == "theme")
            {
                string? scheme = root.TryGetProperty("scheme", out var schemeEl) ? schemeEl.GetString() : null;
                string? background = root.TryGetProperty("background", out var bgEl) ? bgEl.GetString() : null;
                bool dark = scheme switch
                {
                    "dark" => true,
                    "light" => false,
                    _ => IsWindowsDarkMode(),
                };
                ApplyTheme(dark, ParseBackground(background));
            }
            else if (type == "busy")
            {
                _isBusy = root.TryGetProperty("value", out var valEl) && valEl.ValueKind == JsonValueKind.True;
                Text = _isBusy ? "Pipkin — Working…" : "Pipkin";
            }
            else if (type == "attention" || type == "finished")
            {
                FlashTaskbarIfInactive(type == "attention" ? 5u : 2u);
            }
            else if (type == "apply-update" && e.Source.StartsWith($"http://127.0.0.1:{Port}/", StringComparison.Ordinal))
            {
                ApplyUpdate();
            }
        }
        catch
        {
            // Ignore unrecognized messages from the page.
        }
    }

    /// Runs the helper the server staged after verifying a signed update, then closes so it can swap in the new
    /// version and reopen Pipkin. The script path is fixed; nothing from the page chooses what runs.
    private void ApplyUpdate()
    {
        string dataRoot = Environment.GetEnvironmentVariable("LOCALAPPDATA")
            ?? Environment.GetEnvironmentVariable("APPDATA")
            ?? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string script = Path.Combine(dataRoot, "Pipkin", "updates", "apply-update.ps1");
        if (!File.Exists(script)) return;
        try
        {
            var startInfo = new ProcessStartInfo("powershell.exe")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            foreach (var arg in new[] { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
                                        "-AppPid", Environment.ProcessId.ToString() })
                startInfo.ArgumentList.Add(arg);
            Process.Start(startInfo);
        }
        catch
        {
            return;
        }
        _isBusy = false;
        Close();
    }

    private void FlashTaskbarIfInactive(uint count)
    {
        if (!IsHandleCreated || Form.ActiveForm == this) return;
        var info = new FLASHWINFO
        {
            cbSize = (uint)Marshal.SizeOf<FLASHWINFO>(),
            hwnd = Handle,
            dwFlags = FlashwAll | FlashwTimerNoFg,
            uCount = count,
            dwTimeout = 0,
        };
        _ = FlashWindowEx(ref info);
    }

    private static bool IsLocalAppUri(Uri uri)
    {
        return uri.Scheme == Uri.UriSchemeHttp
            && string.Equals(uri.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
            && uri.Port == Port;
    }

    private static void OpenExternalUrl(Uri uri)
    {
        // Only allow http/https links to open in the user's default Windows browser.
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)
        {
            return;
        }
        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        }
        catch
        {
            // Ignore OS shell launch failures.
        }
    }

    private bool StartPythonServer(out string? error)
    {
        error = null;
        string? serverScript = FindServerScript();
        if (serverScript == null)
        {
            error = "Could not find server.py next to Pipkin.exe.\n\nRe-extract the full Pipkin folder and try again.";
            return false;
        }

        string? workingDir = Path.GetDirectoryName(serverScript);
        (string exe, string args)[] candidates =
        {
            ("python", $"\"{serverScript}\" --serve --port {Port}"),
            ("py", $"-3 \"{serverScript}\" --serve --port {Port}"),
            ("python3", $"\"{serverScript}\" --serve --port {Port}"),
        };

        foreach (var (exe, args) in candidates)
        {
            try
            {
                var startInfo = new ProcessStartInfo
                {
                    FileName = exe,
                    Arguments = args,
                    WorkingDirectory = workingDir ?? AppContext.BaseDirectory,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = false,
                    RedirectStandardError = false,
                };
                startInfo.Environment["PYTHONDONTWRITEBYTECODE"] = "1";
                var proc = Process.Start(startInfo);
                if (proc != null)
                {
                    _serverProcess = proc;
                    Log($"Started Pipkin server with {exe} (PID {proc.Id}) on {Port} from {serverScript}.");
                    return true;
                }
            }
            catch
            {
                // Try the next Python launcher candidate.
            }
        }

        error = "Python 3.9+ was not found on PATH.\n\nInstall Python from python.org (check 'Add Python to PATH') and launch Pipkin again.";
        return false;
    }

    private static string? FindServerScript()
    {
        string baseDir = AppContext.BaseDirectory;
        string direct = Path.Combine(baseDir, "server.py");
        if (File.Exists(direct)) return direct;

        // Also support running from windows/bin/Release/... during local development.
        DirectoryInfo? dir = new(baseDir);
        for (int i = 0; i < 5 && dir != null; i++)
        {
            string candidate = Path.Combine(dir.FullName, "server.py");
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        return null;
    }

    private static void Log(string message)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(LogPath)!);
            File.AppendAllText(LogPath, $"{DateTimeOffset.Now:O} {message}{Environment.NewLine}");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Debug.WriteLine(message);
        }
    }

    private static async Task<(HttpStatusCode? Status, string? Version)> CheckHealthAsync()
    {
        HttpStatusCode? status = null;
        try
        {
            using var response = await Http.GetAsync(new Uri(AppOrigin, "health"));
            status = response.StatusCode;
            using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            var root = doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object &&
                root.TryGetProperty("app", out var app) && app.ValueKind == JsonValueKind.String &&
                app.GetString() == "local.browser-model" &&
                root.TryGetProperty("version", out var version) && version.ValueKind == JsonValueKind.String)
            {
                return (status, version.GetString());
            }
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or JsonException or InvalidOperationException)
        {
            // The listener may be absent, unresponsive, or serving something other than Pipkin.
        }
        return (status, null);
    }

    private static bool IsReady((HttpStatusCode? Status, string? Version) health) =>
        health.Status == HttpStatusCode.OK && AppVersion is { Length: > 0 } && health.Version == AppVersion;

    private static async Task<bool> PortIsFreeAsync()
    {
        using var client = new TcpClient(AddressFamily.InterNetwork);
        using var timeout = new CancellationTokenSource(TimeSpan.FromMilliseconds(500));
        try
        {
            await client.ConnectAsync(IPAddress.Loopback, Port, timeout.Token);
            return false;
        }
        catch (SocketException ex) when (ex.SocketErrorCode == SocketError.ConnectionRefused)
        {
            return true;
        }
        catch (OperationCanceledException)
        {
            return false;
        }
    }

    private async Task<bool> PreparePortAsync((HttpStatusCode? Status, string? Version) health)
    {
        if (await PortIsFreeAsync()) return true;
        if (_closing) return false;
        Log($"Checking listener on {Port} (HTTP {health.Status}, version {health.Version ?? "missing"}, app version {AppVersion}).");

        if (health.Status == HttpStatusCode.ServiceUnavailable && AppVersion != null && health.Version == AppVersion)
        {
            Log($"Waiting for the Pipkin server on {Port} to finish stopping.");
        }
        else if (!await StopStaleListenerAsync())
        {
            if (await PortIsFreeAsync()) return true;
            Log($"Could not verify or stop the listener on {Port}; refusing to attach.");
            return false;
        }

        var timer = Stopwatch.StartNew();
        while (!_closing && timer.Elapsed < TimeSpan.FromSeconds(7))
        {
            if (await PortIsFreeAsync()) return true;
            await Task.Delay(150);
        }
        Log($"Port {Port} is still in use; refusing to attach.");
        return false;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr CommandLineToArgvW(string commandLine, out int argc);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    private static bool IsBundledServerCommand(string commandLine, string script)
    {
        if (string.IsNullOrWhiteSpace(commandLine)) return false;
        IntPtr argv = CommandLineToArgvW(commandLine, out int argc);
        if (argv == IntPtr.Zero) return false;
        try
        {
            string? Arg(int index) => Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, index * IntPtr.Size));
            int scriptIndex = argc > 1 && Arg(1) == "-B" ? 2 : 1;
            if (argc <= scriptIndex + 1 || Arg(scriptIndex) is not { } candidate ||
                !Path.IsPathFullyQualified(candidate) ||
                !string.Equals(Path.GetFullPath(candidate), script, StringComparison.OrdinalIgnoreCase) ||
                Arg(scriptIndex + 1) != "--serve") return false;
            return argc == scriptIndex + 2 ||
                (argc == scriptIndex + 4 && Arg(scriptIndex + 2) == "--port" && Arg(scriptIndex + 3) == Port.ToString());
        }
        finally
        {
            LocalFree(argv);
        }
    }

    [DllImport("iphlpapi.dll")]
    private static extern uint GetExtendedTcpTable(
        IntPtr table, ref int size, [MarshalAs(UnmanagedType.Bool)] bool sort, int family, int tableClass, uint reserved);

    private static int? LoopbackListenerPid()
    {
        const uint insufficientBuffer = 122;
        const int ownerPidListener = 3;
        const int rowSize = 6 * sizeof(int); // MIB_TCPROW_OWNER_PID
        const int loopbackAddress = 0x0100007f; // 127.0.0.1 in the table's network byte order
        int size = 0;
        GetExtendedTcpTable(IntPtr.Zero, ref size, false, (int)AddressFamily.InterNetwork, ownerPidListener, 0);
        for (int attempt = 0; attempt < 3 && size > 0; attempt++)
        {
            IntPtr table = Marshal.AllocHGlobal(size);
            try
            {
                uint result = GetExtendedTcpTable(table, ref size, false, (int)AddressFamily.InterNetwork, ownerPidListener, 0);
                if (result == insufficientBuffer) continue;
                if (result != 0) return null;

                int? pid = null;
                int count = Marshal.ReadInt32(table);
                for (int i = 0; i < count; i++)
                {
                    IntPtr row = IntPtr.Add(table, sizeof(int) + i * rowSize);
                    int localAddress = Marshal.ReadInt32(row, sizeof(int));
                    int localPort = (ushort)IPAddress.NetworkToHostOrder((short)Marshal.ReadInt32(row, 2 * sizeof(int)));
                    if (localPort != Port || (localAddress != loopbackAddress && localAddress != 0)) continue;
                    if (localAddress == 0 || pid.HasValue) return null;
                    pid = Marshal.ReadInt32(row, 5 * sizeof(int));
                }
                return pid;
            }
            finally
            {
                Marshal.FreeHGlobal(table);
            }
        }
        return null;
    }

    private async Task<bool> StopStaleListenerAsync()
    {
        string? script = FindServerScript();
        if (script == null) return false;

        if (LoopbackListenerPid() is not int pid || pid <= 0) return false;

        // Read the confirmed listener's command line through the local WMI provider.
        string powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
        var startInfo = new ProcessStartInfo(powershell)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            StandardOutputEncoding = Encoding.UTF8,
        };
        string query = $$"""
            $ErrorActionPreference = 'Stop'
            [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
            $owner = Get-CimInstance Win32_Process -Filter 'ProcessId = {{pid}}'
            if ($owner) {
                @{
                    command = $owner.CommandLine
                    started = $owner.CreationDate.ToUniversalTime().ToFileTimeUtc()
                } | ConvertTo-Json -Compress
            }
            """;
        foreach (string arg in new[] { "-NoProfile", "-NonInteractive", "-Command", query })
            startInfo.ArgumentList.Add(arg);

        try
        {
            using var lookup = Process.Start(startInfo);
            if (lookup == null) return false;
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            string result;
            try
            {
                result = await lookup.StandardOutput.ReadToEndAsync(timeout.Token);
                await lookup.WaitForExitAsync(timeout.Token);
            }
            catch (OperationCanceledException)
            {
                if (!lookup.HasExited) lookup.Kill();
                Log($"Timed out looking up the listener on {Port}.");
                return false;
            }
            if (_closing) return false;
            if (lookup.ExitCode != 0 || string.IsNullOrWhiteSpace(result))
            {
                Log($"The command line lookup for PID {pid} returned no usable result (exit code {lookup.ExitCode}).");
                return false;
            }

            using var doc = JsonDocument.Parse(result);
            var root = doc.RootElement;
            string? command = root.GetProperty("command").GetString();
            if (command == null || !IsBundledServerCommand(command, script)) return false;

            using var process = Process.GetProcessById(pid);
            // Keep this process object open across the identity checks and Kill.
            _ = process.Handle;
            long started = root.GetProperty("started").GetInt64();
            if (Math.Abs(process.StartTime.ToFileTimeUtc() - started) >= TimeSpan.TicksPerMillisecond ||
                !Regex.IsMatch(process.ProcessName, @"^python(?:[0-9]+(?:\.[0-9]+)*)?w?$",
                    RegexOptions.IgnoreCase) ||
                LoopbackListenerPid() != pid)
            {
                return false;
            }
            process.Kill();
            Log($"Terminated stale Pipkin server PID {process.Id} on {Port}.");
            return true;
        }
        catch (Exception ex)
        {
            Log($"Could not stop the listener on {Port}: {ex.Message}");
            return false;
        }
    }

    private async Task<bool> WaitForServerAsync(TimeSpan timeout)
    {
        var timer = Stopwatch.StartNew();
        while (timer.Elapsed < timeout && !_closing)
        {
            var health = await CheckHealthAsync();
            if (IsReady(health)) return true;
            if (_serverProcess is { HasExited: true })
            {
                Log($"The bundled server exited with code {_serverProcess.ExitCode}.");
                return false;
            }
            await Task.Delay(200);
        }
        if (!_closing) Log($"Server on {Port} did not become ready with version {AppVersion}.");
        return false;
    }

    private void ShutdownServer()
    {
        _closing = true;
        if (_serverProcess == null) return;
        try
        {
            if (!_serverProcess.HasExited)
            {
                _serverProcess.Kill(entireProcessTree: true);
                _serverProcess.WaitForExit(1500);
            }
        }
        catch
        {
            // Best-effort cleanup on exit.
        }
        finally
        {
            _serverProcess.Dispose();
            _serverProcess = null;
        }
    }

    private void ShowStartupError(string message)
    {
        _statusLabel.StopSpinner();
        _statusLabel.Text = message;
        MessageBox.Show(this, message, "Pipkin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    private void ApplyTheme(bool dark, Color? background = null)
    {
        BackColor = background ?? (dark ? Color.FromArgb(0x08, 0x09, 0x0b) : Color.FromArgb(0xe4, 0xe7, 0xec));
        ForeColor = dark ? Color.FromArgb(0xee, 0xf1, 0xf6) : Color.FromArgb(0x12, 0x16, 0x1d);
        _statusLabel.BackColor = BackColor;
        _statusLabel.ForeColor = ForeColor;
        _statusLabel.Accent = dark ? Color.FromArgb(0x8a, 0xb4, 0xff) : Color.FromArgb(0x2f, 0x6f, 0xdb);
        _webView.DefaultBackgroundColor = BackColor;
        ApplyTitleBarTheme(dark);
    }

    private static Color? ParseBackground(string? css)
    {
        if (css == null) return null;
        // The page normally sends rgb(r, g, b), with the original CSS as a fallback.
        css = css.Trim();
        if (css.StartsWith("rgb(", StringComparison.OrdinalIgnoreCase) && css.EndsWith(')'))
        {
            string[] channels = css[4..^1].Split(',');
            if (channels.Length == 3 &&
                byte.TryParse(channels[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out byte red) &&
                byte.TryParse(channels[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out byte green) &&
                byte.TryParse(channels[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out byte blue))
            {
                return Color.FromArgb(red, green, blue);
            }
        }
        if (css.Length == 7 && css[0] == '#' &&
            int.TryParse(css.AsSpan(1), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out int rgb))
        {
            return Color.FromArgb(unchecked((int)0xff000000) | rgb);
        }
        return null;
    }

    private void ApplyTitleBarTheme(bool dark)
    {
        if (!IsHandleCreated) return;
        int useDark = dark ? 1 : 0;
        _ = DwmSetWindowAttribute(Handle, DwmwaUseImmersiveDarkMode, ref useDark, Marshal.SizeOf<int>());
    }

    private static bool IsWindowsDarkMode()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            object? value = key?.GetValue("AppsUseLightTheme");
            return value is int i && i == 0;
        }
        catch
        {
            return true;
        }
    }
}

internal sealed class StartupStatus : Label
{
    private readonly System.Windows.Forms.Timer _timer = new() { Interval = 30 };
    private int _angle;
    public Color Accent { get; set; }

    public StartupStatus()
    {
        DoubleBuffered = true;
        _timer.Tick += (_, _) =>
        {
            _angle = (_angle + 15) % 360;
            Invalidate();
        };
        _timer.Start();
    }

    public void StopSpinner()
    {
        _timer.Stop();
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        if (!_timer.Enabled) return;
        float scale = DeviceDpi / 96f;
        float size = 22 * scale;
        float x = (ClientSize.Width - size) / 2;
        float y = ClientSize.Height / 2f - 41 * scale;
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using var track = new Pen(Color.FromArgb(50, Accent), 2.5f * scale);
        using var spinner = new Pen(Accent, 2.5f * scale);
        e.Graphics.DrawEllipse(track, x, y, size, size);
        e.Graphics.DrawArc(spinner, x, y, size, size, _angle, 100);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) _timer.Dispose();
        base.Dispose(disposing);
    }
}
