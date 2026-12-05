[Setup]
; Keep this ID across upgrades so Setup reuses the installation and uninstall log.
AppId={{930FE453-BE47-4B19-A7A2-E964A4834A72}
AppName=Pipkin
AppVersion={#AppVersion}
AppPublisher=Pipkin
AppPublisherURL=https://github.com/garywu000/pipkin
AppSupportURL=https://github.com/garywu000/pipkin
AppUpdatesURL=https://github.com/garywu000/pipkin
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19045
DefaultDirName={localappdata}\Programs\Pipkin
DisableDirPage=yes
DisableProgramGroupPage=yes
UsePreviousAppDir=yes
UninstallFilesDir={localappdata}\Programs\Pipkin-Uninstall
UninstallDisplayIcon={app}\Pipkin.exe
SetupIconFile=Pipkin.ico
OutputDir={#OutputDir}
OutputBaseFilename=Pipkin-windows-x64-setup
SolidCompression=yes
CloseApplications=yes
RestartApplications=no

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Icons]
Name: "{userprograms}\Pipkin"; Filename: "{app}\Pipkin.exe"; WorkingDir: "{app}"
Name: "{userdesktop}\Pipkin"; Filename: "{app}\Pipkin.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\Pipkin.exe"; Description: "Launch Pipkin"; WorkingDir: "{app}"; Flags: postinstall nowait skipifsilent

[UninstallDelete]
; An in-app update can add files the installer did not log. Recursively clean only the
; dedicated directory, since Setup can also receive a custom path via /DIR.
Type: filesandordirs; Name: "{app}"; Check: IsDefaultInstallDir
Type: dirifempty; Name: "{localappdata}\Programs\Pipkin-Uninstall"

[Code]
const
  WebView2Client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function IsDefaultInstallDir: Boolean;
begin
  Result := CompareText(RemoveBackslashUnlessRoot(ExpandConstant('{app}')),
    ExpandConstant('{localappdata}\Programs\Pipkin')) = 0;
end;

function HasSupportedPythonVersion(const Lines: TArrayOfString): Boolean;
var
  I, Dot, Major, Minor: Integer;
  Version: String;
begin
  Result := False;
  for I := 0 to GetArrayLength(Lines) - 1 do
  begin
    Version := Trim(Lines[I]);
    if Pos('Python ', Version) <> 1 then
      Continue;
    Delete(Version, 1, Length('Python '));
    Dot := Pos('.', Version);
    if Dot = 0 then
      Continue;
    Major := StrToIntDef(Copy(Version, 1, Dot - 1), -1);
    Delete(Version, 1, Dot);
    Dot := Pos('.', Version);
    if Dot > 0 then
      Version := Copy(Version, 1, Dot - 1);
    Minor := StrToIntDef(Version, -1);
    if (Minor >= 0) and ((Major > 3) or ((Major = 3) and (Minor >= 9))) then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

function HasPython(const Launcher, Args: String): Boolean;
var
  ExitCode: Integer;
  Output: TExecOutput;
begin
  Result := False;
  try
    if ExecAndCaptureOutput(Launcher, Args, '', SW_HIDE, ewWaitUntilTerminated, ExitCode, Output) and
      (ExitCode = 0) then
      Result := HasSupportedPythonVersion(Output.StdOut) or HasSupportedPythonVersion(Output.StdErr);
  except
    { Treat a launch or output capture failure as a missing dependency. }
  end;
end;

function HasWebView2Version(RootKey: Integer; const Key: String): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(RootKey, Key, 'pv', Version) and
    (Trim(Version) <> '') and (Trim(Version) <> '0.0.0.0');
end;

procedure OfferDownload(const MessageText, URL: String);
var
  ErrorCode: Integer;
begin
  if MsgBox(MessageText + #13#10#13#10 + 'Open the download page?', mbInformation,
    MB_YESNO or MB_DEFBUTTON2) = IDYES then
    ShellExec('open', URL, '', '', SW_SHOWNORMAL, ewNoWait, ErrorCode);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep <> ssPostInstall) or WizardSilent then
    Exit;

  if not (HasPython('py.exe', '-3 --version') or HasPython('python.exe', '--version')) then
    OfferDownload('Pipkin needs Python 3.9 or later. Install it from python.org ' +
      '(check “Add python.exe to PATH”), then open Pipkin.',
      'https://www.python.org/downloads/windows/');

  if not (HasWebView2Version(HKLM32, 'SOFTWARE\' + WebView2Client) or
    HasWebView2Version(HKLM64, 'SOFTWARE\' + WebView2Client) or
    HasWebView2Version(HKCU, 'SOFTWARE\' + WebView2Client) or
    HasWebView2Version(HKCU, 'SOFTWARE\WOW6432Node\' + WebView2Client)) then
    OfferDownload('Pipkin needs the Microsoft Edge WebView2 Runtime. Install it, then open Pipkin.',
      'https://go.microsoft.com/fwlink/p/?LinkId=2124703');
end;
