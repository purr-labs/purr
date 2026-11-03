# Installs the purr desktop app (Windows) and the `purr` CLI shim. The app comes
# from the release's NSIS installer, run silently and per user (no admin); the
# installer also creates the Start-menu and desktop shortcuts and the uninstall
# entry, and uninstalling runs its uninstaller.
#   irm <url>/install.ps1 | iex
#   & ([scriptblock]::Create((irm <url>/install.ps1))) -Uninstall
#   powershell -File install.ps1 -Uninstall      ($env:PURR_UNINSTALL = '1' also works with iex)
#   powershell -File install.ps1 -NoTelemetry    ($env:PURR_NO_TELEMETRY = '1' also works with iex)
#     -NoTelemetry opts out of usage reporting before purr first runs. purr
#     otherwise reports your GitHub username once a day; see PRIVACY.md.
# Env: PURR_VERSION (1.2.3 or v1.2.3; default latest), PURR_DOWNLOAD_BASE.
#      PURR_TEST_ALLOWED_SIGNERS=<file>: TEST ONLY. An allowed_signers file that
#      replaces the embedded release key below, so a local test can sign with a
#      throwaway key. Never set it for a real install (docs/releasing.md).
# Runs on Windows PowerShell 5.1 and PowerShell 7. Everything is a function and
# Main runs last, so a truncated download executes nothing (it does not even
# parse: the body is one scriptblock). The body runs in its own scope, so under
# `irm | iex` neither the strict mode, the preferences nor the functions and
# variables below leak into the caller's session.
param([switch]$Uninstall, [switch]$NoTelemetry)

& {
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Invoke-WebRequest is very slow on 5.1 with the progress bar on.
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

# --- Download source: THE place that knows where releases live. -------------
# Switching hosts means changing these two functions and nothing else.
# (Get-DownloadBase below only validates PURR_DOWNLOAD_BASE.)
# Must match PURR_REPO_SLUG in packages/constants
$GhRepo = 'faux-org/demo'
# The validated PURR_DOWNLOAD_BASE ('' for GitHub via gh), set by Install-Purr.
$Ctx = @{ Base = '' }
# https, or http to this machine (a local test server).
$LocalOrHttps = '^(https://|http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/|$))'

function Get-LatestTag {
  if ($env:PURR_DOWNLOAD_BASE) {
    return ((Invoke-Download "$($Ctx.Base)/latest.txt" $null).Content -split "\r?\n")[0].Trim()
  }
  $out = Invoke-Native { gh release view --repo $GhRepo --json tagName -q .tagName }
  return ($out | Select-Object -First 1).ToString().Trim()
}

function Get-Asset([string]$tag, [string]$asset, [string]$dir) {
  if ($env:PURR_DOWNLOAD_BASE) {
    Invoke-Download "$($Ctx.Base)/$tag/$asset" (Join-Path $dir $asset) | Out-Null
  } else {
    Invoke-Native { gh release download $tag --repo $GhRepo --pattern $asset --dir $dir --clobber } | Out-Null
  }
}
# ----------------------------------------------------------------------------

# --- Release trust root ------------------------------------------------------
# The ONE allowed_signers line for the release key: the release workflow signs
# SHA256SUMS with the matching private key, and Confirm-Release below checks
# that signature against this line. install.sh carries the identical line; the
# workflow refuses to release if they differ or if this is still the
# placeholder. To rotate the key, see docs/releasing.md.
$AllowedSigners = 'purr-release namespaces="purr-release" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIO/9v9t7IylJez5e8VSM12QwESPmUT/xi1o/q6vDalTk'
# ----------------------------------------------------------------------------

$Marker = 'purr CLI launcher, written by purr''s install.ps1'

function Say([string]$msg) { Write-Host "purr: $msg" }
function Warn([string]$msg) { Write-Warning "purr: $msg" }
function Fail([string]$msg) { throw "purr: $msg" }

# Runs a native command and returns its output; throws on a nonzero exit.
# Windows PowerShell 5.1 turns native stderr into terminating errors under
# $ErrorActionPreference = 'Stop', so relax it just for the call.
function Invoke-Native([scriptblock]$cmd) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $out = & $cmd 2>&1 } finally { $ErrorActionPreference = $prev }
  if ($LASTEXITCODE -ne 0) { Fail "command failed ($LASTEXITCODE): $cmd`n$($out -join "`n")" }
  return $out
}

# The NSIS installer is per user (installMode currentUser) and installs to
# %LOCALAPPDATA%\purr; on a reinstall or update it reuses the location it
# recorded in its uninstall key, so this follows that record when there is one.
function Get-InstallDir {
  $dir = Join-Path $env:LOCALAPPDATA 'purr'
  $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\purr'
  $item = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
  if ($item -and $item.PSObject.Properties['InstallLocation']) {
    # Stored quoted: "C:\...\purr".
    $loc = ([string]$item.InstallLocation).Trim().Trim('"')
    if ($loc) { $dir = $loc }
  }
  return $dir
}

function Test-Gh {
  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
    Fail ("the GitHub CLI (gh) is required: purr uses it to talk to GitHub.`n" +
      "Install it with 'winget install --id GitHub.cli' or from https://cli.github.com, then re-run this script.")
  }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & gh auth status *> $null } finally { $ErrorActionPreference = $prev }
  if ($LASTEXITCODE -ne 0) { Fail "gh is not logged in. Run 'gh auth login', then re-run this script." }
}

# Plain HTTP would let anyone on the path swap both the asset and SHA256SUMS.
# No `@` anywhere, so `http://localhost:80@evil.example` (userinfo) cannot pass
# as a local host.
function Get-DownloadBase {
  if (-not $env:PURR_DOWNLOAD_BASE) { return '' }
  $b = $env:PURR_DOWNLOAD_BASE.TrimEnd('/')
  if ($b -match '[@\s]') { Fail "PURR_DOWNLOAD_BASE must not contain '@' or whitespace (got: $b)" }
  if ($b -notmatch $LocalOrHttps) { Fail "PURR_DOWNLOAD_BASE must start with https:// (got: $b)" }
  return $b
}

# Invoke-WebRequest follows redirects, including to plain http, so the URI the
# response finally came from is checked too. Windows PowerShell 5.1 has
# BaseResponse.ResponseUri; PowerShell 7 has BaseResponse.RequestMessage.RequestUri.
function Get-FinalUri($response) {
  $base = $response.BaseResponse
  if ($base.PSObject.Properties['RequestMessage'] -and $base.RequestMessage) { return [string]$base.RequestMessage.RequestUri }
  if ($base.PSObject.Properties['ResponseUri'] -and $base.ResponseUri) { return [string]$base.ResponseUri }
  return ''
}

function Assert-FinalUri([string]$uri) {
  if (-not $uri) { Fail 'could not tell which URL the download came from' }
  if ($uri -notmatch $LocalOrHttps) { Fail "refusing a download that was redirected to $uri" }
}

# GET <uri> (to <outFile> when given); returns the response.
function Invoke-Download([string]$uri, [string]$outFile) {
  $params = @{ UseBasicParsing = $true; Uri = $uri; PassThru = $true }
  if ($outFile) { $params.OutFile = $outFile }
  $response = Invoke-WebRequest @params
  Assert-FinalUri (Get-FinalUri $response)
  return $response
}

function Get-Arch {
  $a = $env:PROCESSOR_ARCHITEW6432
  if (-not $a) { $a = $env:PROCESSOR_ARCHITECTURE }
  switch ($a) {
    'AMD64' { return 'x64' }
    'ARM64' {
      Say 'ARM64 detected: installing the x64 build, which runs under emulation'
      return 'x64'
    }
    default { Fail "unsupported architecture: $a" }
  }
}

function Resolve-Tag {
  if ($env:PURR_VERSION) { $tag = 'v' + $env:PURR_VERSION.TrimStart('v') } else { $tag = Get-LatestTag }
  if ($tag -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9._+-]*$') { Fail "not a version: '$tag'" }
  return $tag
}

# The Windows OpenSSH client's ssh-keygen, which must support -Y (OpenSSH 8.1+).
function Get-SshKeygen {
  $cmd = Get-Command ssh-keygen.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $help = (& $cmd.Source -Y 2>&1 | Out-String) } finally { $ErrorActionPreference = $prev }
    # An old ssh-keygen prints its usage without the -Y operations.
    if ($help -match 'verify') { return $cmd.Source }
  }
  Fail ("ssh-keygen with signature support (OpenSSH 8.1 or newer) is required to verify the release signature.`n" +
    "Add the 'OpenSSH Client' optional feature (Settings > System > Optional features, or, in an admin PowerShell:`n" +
    "  Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0`n" +
    "), or install a newer Win32-OpenSSH, then re-run this script.")
}

# Fail closed: nothing unverified is ever installed.
# Trust root: the signature over SHA256SUMS (SHA256SUMS.sig, made by the release
# workflow's key), checked against the public key embedded in this script, so a
# compromised release host cannot swap the assets. The sha256 comparison that
# follows (Confirm-Sha256) is then only an integrity check of the authentic listing.
function Confirm-Signature([string]$dir) {
  $keygen = Get-SshKeygen
  $sums = Join-Path $dir 'SHA256SUMS'
  $sig = Join-Path $dir 'SHA256SUMS.sig'
  if (-not (Test-Path -LiteralPath $sig)) { Fail 'the release has no SHA256SUMS.sig; refusing to install an unsigned release' }
  if ($env:PURR_TEST_ALLOWED_SIGNERS) {
    # Test only; see the header.
    if (-not (Test-Path -LiteralPath $env:PURR_TEST_ALLOWED_SIGNERS)) { Fail "PURR_TEST_ALLOWED_SIGNERS is not a file: $env:PURR_TEST_ALLOWED_SIGNERS" }
    $allowed = $env:PURR_TEST_ALLOWED_SIGNERS
    Warn "TEST ONLY: verifying against $allowed instead of the embedded release key"
  } else {
    # An ed25519 public key always starts with this; the placeholder does not.
    if ($AllowedSigners -notlike '* ssh-ed25519 AAAAC3NzaC1lZDI1NTE5*') {
      Fail 'this copy of install.ps1 has no release public key (an unsigned development build), so it cannot verify or install a release; use install.ps1 from a published release'
    }
    $allowed = Join-Path $dir 'allowed_signers'
    # ASCII without a BOM or CRLF, which ssh-keygen would choke on.
    [IO.File]::WriteAllText($allowed, "$AllowedSigners`n", [Text.Encoding]::ASCII)
  }
  # ssh-keygen reads the signed data on stdin. PowerShell 5.1 has no native
  # stdin redirect, so start the process directly and feed it the file's bytes.
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $keygen
  $psi.Arguments = "-Y verify -f `"$allowed`" -I purr-release -n purr-release -s `"$sig`""
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = [Diagnostics.Process]::Start($psi)
  try {
    $bytes = [IO.File]::ReadAllBytes($sums)
    $proc.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $proc.StandardInput.Close()
    [void]$proc.StandardOutput.ReadToEnd()
    [void]$proc.StandardError.ReadToEnd()
    $proc.WaitForExit()
    $code = $proc.ExitCode
  } finally { $proc.Dispose() }
  if ($code -ne 0) { Fail 'the signature on SHA256SUMS does not verify; nothing was installed' }
  Say 'verified the release signature'
}

function Confirm-Sha256([string]$dir, [string]$asset) {
  $want = $null
  foreach ($line in ((Get-Content -Raw (Join-Path $dir 'SHA256SUMS')) -split "\r?\n")) {
    if ($line -match '^([0-9A-Fa-f]{64}) [ *](.+)$' -and $Matches[2] -ceq $asset) { $want = $Matches[1]; break }
  }
  if (-not $want) { Fail "SHA256SUMS has no entry for $asset" }
  $got = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $dir $asset)).Hash
  if ($got -ne $want) { Fail "checksum mismatch for $asset (expected $want, got $got); nothing was installed" }
  Say "verified sha256 $($got.ToLowerInvariant())"
}

function Get-PurrProcesses([string]$dir) {
  # With the separator, so a sibling such as `purr-something` does not match.
  $prefix = $dir.TrimEnd('\') + '\'
  # purr-bun: the helper's earlier name, still running while an older purr is upgraded.
  @(Get-Process -Name purr, purr-helper, purr-bun -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
}

function Stop-Purr([string]$dir) {
  $procs = Get-PurrProcesses $dir
  if ($procs.Count -eq 0) { return }
  Say 'quitting the running purr'
  foreach ($p in $procs) { if ($p.ProcessName -eq 'purr') { [void]$p.CloseMainWindow() } }
  # purr-helper stops by itself when the shell exits.
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-PurrProcesses $dir).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
  foreach ($p in (Get-PurrProcesses $dir)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
}

# --- User PATH, edited the way bun's installer does: raw, unexpanded. --------
function Get-PathEntries([string]$raw) {
  @($raw -split ';' | Where-Object { $_ -ne '' })
}

function Set-UserPath([string]$binDir, [bool]$present) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  try {
    $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    $entries = Get-PathEntries $raw
    $same = { param($e) $e.TrimEnd('\') -ieq $binDir.TrimEnd('\') }
    $has = @($entries | Where-Object { & $same $_ }).Count -gt 0
    if ($present -and -not $has) {
      $entries = $entries + $binDir
    } elseif (-not $present -and $has) {
      $entries = @($entries | Where-Object { -not (& $same $_) })
    } else {
      return $false
    }
    $key.SetValue('Path', ($entries -join ';'), $kind)
  } finally { $key.Close() }
  # Setting and clearing a user variable makes Windows broadcast WM_SETTINGCHANGE.
  [Environment]::SetEnvironmentVariable('PURR_PATH_REFRESH', '1', 'User')
  [Environment]::SetEnvironmentVariable('PURR_PATH_REFRESH', $null, 'User')
  $session = @(($env:Path -split ';') | Where-Object { $_ -ne '' -and $_.TrimEnd('\') -ine $binDir.TrimEnd('\') })
  if ($present) { $session += $binDir }
  $env:Path = $session -join ';'
  return $true
}

# --- Install -----------------------------------------------------------------
function Get-InstalledVersion([string]$dir) {
  $exe = Join-Path $dir 'purr.exe'
  if (Test-Path -LiteralPath $exe) {
    $v = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    if ($v) { return $v }
  }
  return ''
}

function Write-Shim([string]$dir) {
  $bin = Join-Path $dir 'bin'
  $shim = Join-Path $bin 'purr.cmd'
  if (Test-Path -LiteralPath $shim) {
    $second = @(Get-Content -LiteralPath $shim -TotalCount 2)
    if ($second.Count -lt 2 -or -not $second[1].Contains($Marker)) {
      Warn "$shim exists and was not written by this installer; leaving it alone"
      return $false
    }
  }
  New-Item -ItemType Directory -Force -Path $bin | Out-Null
  $lines = @(
    '@echo off',
    "rem $Marker; runs the CLI on the app's own Bun.",
    '"%~dp0..\purr-helper.exe" --no-env-file "--config=%~dp0..\server\bunfig.toml" --use-system-ca "%~dp0..\server\cli.mjs" %*'
  )
  # ASCII keeps cmd.exe from choking on a BOM.
  [IO.File]::WriteAllText($shim, (($lines -join "`r`n") + "`r`n"), [Text.Encoding]::ASCII)
  return $true
}

# Runs an NSIS installer or uninstaller and waits for it. /S is NSIS's silent
# switch; the installer needs no elevation (per-user install).
function Invoke-Nsis([string]$exe, [string[]]$arguments) {
  $p = Start-Process -FilePath $exe -ArgumentList $arguments -Wait -PassThru
  if ($p.ExitCode -ne 0) {
    $name = [IO.Path]::GetFileName($exe)
    if ($name -like '*setup.exe') {
      Fail "$name failed (exit code $($p.ExitCode)); downgrades (PURR_VERSION older than the installed version) are refused by the installer"
    } else {
      Fail "$name failed (exit code $($p.ExitCode))"
    }
  }
}

function Install-Purr {
  Test-Gh
  $Ctx.Base = Get-DownloadBase
  $arch = Get-Arch
  $tag = Resolve-Tag
  $ver = $tag.Substring(1)
  $asset = "purr-$ver-windows-$arch-setup.exe"
  $dir = Get-InstallDir
  $prev = Get-InstalledVersion $dir

  $work = Join-Path ([IO.Path]::GetTempPath()) ("purr-install-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $work | Out-Null
  try {
    Say "downloading $asset ($tag)"
    Get-Asset $tag $asset $work
    Get-Asset $tag 'SHA256SUMS' $work
    Get-Asset $tag 'SHA256SUMS.sig' $work
    Confirm-Signature $work
    Confirm-Sha256 $work $asset

    $setup = Join-Path $work $asset
    # Downloads made by this script carry no Mark-of-the-Web; clear it anyway.
    Unblock-File -LiteralPath $setup

    if (-not $prev) { Say "installing $ver" }
    elseif ($prev -eq $ver) { Say "reinstalling $ver" }
    else { Say "upgrading $prev -> $ver" }

    # The installer would also close a running purr, but quitting it ourselves
    # is gentler (and purr-helper, which holds files open, goes with it).
    Stop-Purr $dir
    Invoke-Nsis $setup @('/S')
  } finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }

  # The installer may have picked the location itself.
  $dir = Get-InstallDir
  if (-not (Test-Path -LiteralPath (Join-Path $dir 'purr.exe'))) { Fail "the installer finished but $dir has no purr.exe" }

  $shimOk = Write-Shim $dir
  $pathChanged = $false
  if ($shimOk) { $pathChanged = Set-UserPath (Join-Path $dir 'bin') $true }

  Say "installed purr $ver"
  Say "  app:     $(Join-Path $dir 'purr.exe')"
  Say '  start:   from the Start menu or desktop (purr), or run the app above'
  if ($shimOk) {
    Say "  command: $(Join-Path $dir 'bin\purr.cmd') (try: purr --help)"
    if ($pathChanged) { Say '  open a new terminal so `purr` is on your PATH' }
  }
}

# --- Uninstall ---------------------------------------------------------------
function Uninstall-Purr {
  $dir = Get-InstallDir
  Stop-Purr $dir
  # The shim and its PATH entry first: the uninstaller removes only what the
  # installer wrote, and bin\ is ours.
  $bin = Join-Path $dir 'bin'
  if (Set-UserPath $bin $false) { Say "removed $bin from your user PATH" }
  $uninstaller = Join-Path $dir 'uninstall.exe'
  if (Test-Path -LiteralPath $uninstaller) {
    # `_?=<dir>` (it must be last, unquoted) makes NSIS run in place and so
    # wait for the uninstall instead of copying itself to %TEMP% and returning
    # at once; the price is that it leaves uninstall.exe behind.
    Invoke-Nsis $uninstaller @('/S', "_?=$dir")
    Say "ran the uninstaller in $dir"
  }
  # What is left is uninstall.exe and our bin\ (and anything a failed uninstall
  # kept). Only a folder named purr is swept, whatever the registry said.
  if ((Test-Path -LiteralPath $dir) -and (Split-Path $dir -Leaf) -ieq 'purr') {
    Remove-Item -LiteralPath $dir -Recurse -Force
    Say "removed $dir"
  }

  # Same locations as src/state.ts and src/sessions.ts (XDG everywhere).
  $home_ = $env:USERPROFILE
  if ($env:PURR_CACHE_DIR) { $cache = $env:PURR_CACHE_DIR }
  elseif ($env:XDG_CACHE_HOME) { $cache = Join-Path $env:XDG_CACHE_HOME 'purr' }
  else { $cache = Join-Path $home_ '.cache\purr' }
  if ($env:PURR_STATE_DIR) { $state = $env:PURR_STATE_DIR }
  elseif ($env:XDG_STATE_HOME) { $state = Join-Path $env:XDG_STATE_HOME 'purr' }
  else { $state = Join-Path $home_ '.local\state\purr' }
  Say "kept your review state ($state) and caches ($cache); delete them yourself to forget everything"
  Say 'uninstalled'
}

# Writes the opt-out state file -NoTelemetry asks for, at the same path
# src/usage.ts resolves -- PURR_STATE_DIR, then XDG_STATE_HOME, then
# ~\.local\state\purr. Note that purr does NOT use %LOCALAPPDATA% for this,
# so neither may we; the two paths must not drift.
#
# noticeVersion stays 0 on purpose. Stamping the current disclosure would
# record an acknowledgement nobody was shown, and a later `purr telemetry on`
# would start sending with no notice ever displayed. Opting out suppresses
# the notice by itself. No install ID either: purr mints one at the first
# send, so someone who opted out never has one.
function Write-OptOut {
  $home_ = $env:USERPROFILE
  if ($env:PURR_STATE_DIR) { $state = $env:PURR_STATE_DIR }
  elseif ($env:XDG_STATE_HOME) { $state = Join-Path $env:XDG_STATE_HOME 'purr' }
  else { $state = Join-Path $home_ '.local\state\purr' }

  try {
    New-Item -ItemType Directory -Force -Path $state | Out-Null
    $json = [ordered]@{
      version       = 1
      installId     = $null
      optOut        = $true
      noticeVersion = 0
      lastAttemptAt = $null
    } | ConvertTo-Json
    $file = Join-Path $state 'usage.json'
    Set-Content -Path $file -Value $json -Encoding UTF8
    Say "usage reporting is off ($file)"
  } catch {
    # Fatal: installing a telemetry-on build for someone who explicitly
    # asked for it off is worse than not installing at all.
    Fail "-NoTelemetry: could not write the opt-out file under $state : $_"
  }
}

function Main {
  if ($Uninstall -or $env:PURR_UNINSTALL -eq '1') { Uninstall-Purr; return }
  # Before the install, not after: a download that fails halfway still
  # leaves the state file saying what the user asked for.
  if ($NoTelemetry -or $env:PURR_NO_TELEMETRY -eq '1') { Write-OptOut }
  Install-Purr
}

Main
}
