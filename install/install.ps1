# Installs the purr desktop app (Windows) and the `purr` CLI shim.
#   irm <url>/install.ps1 | iex
#   & ([scriptblock]::Create((irm <url>/install.ps1))) -Uninstall
#   powershell -File install.ps1 -Uninstall      ($env:PURR_UNINSTALL = '1' also works with iex)
# Env: PURR_VERSION (1.2.3 or v1.2.3; default latest), PURR_DOWNLOAD_BASE.
# Runs on Windows PowerShell 5.1 and PowerShell 7. Everything is a function and
# Main runs last, so a truncated download executes nothing (it does not even
# parse: the body is one scriptblock). The body runs in its own scope, so under
# `irm | iex` neither the strict mode, the preferences nor the functions and
# variables below leak into the caller's session.
param([switch]$Uninstall)

& {
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Invoke-WebRequest is very slow on 5.1 with the progress bar on.
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

# --- Download source: THE place that knows where releases live. -------------
# Switching hosts means changing these two functions and nothing else.
# (Get-DownloadBase below only validates PURR_DOWNLOAD_BASE.)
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

function Get-InstallDir { Join-Path $env:LOCALAPPDATA 'Programs\purr' }
function Get-ShortcutPath { Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\purr.lnk' }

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

# Fail closed: nothing unverified is ever installed.
# The checksum catches a corrupt or truncated download, not a hostile host:
# SHA256SUMS comes from the same host as the asset, so TLS plus that host's
# access control are the trust root. There is no signing.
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
  @(Get-Process -Name purr, purr-bun -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
}

function Stop-Purr([string]$dir) {
  $procs = Get-PurrProcesses $dir
  if ($procs.Count -eq 0) { return }
  Say 'quitting the running purr'
  foreach ($p in $procs) { if ($p.ProcessName -eq 'purr') { [void]$p.CloseMainWindow() } }
  # purr-bun stops by itself when the shell exits.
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
    '"%~dp0..\purr-bun.exe" --no-env-file "--config=%~dp0..\server\bunfig.toml" "%~dp0..\server\cli.mjs" %*'
  )
  # ASCII keeps cmd.exe from choking on a BOM.
  [IO.File]::WriteAllText($shim, (($lines -join "`r`n") + "`r`n"), [Text.Encoding]::ASCII)
  return $true
}

function Install-Purr {
  Test-Gh
  $Ctx.Base = Get-DownloadBase
  $arch = Get-Arch
  $tag = Resolve-Tag
  $ver = $tag.Substring(1)
  $asset = "purr-$ver-windows-$arch.zip"
  $dir = Get-InstallDir
  $prev = Get-InstalledVersion $dir

  $work = Join-Path ([IO.Path]::GetTempPath()) ("purr-install-" + [Guid]::NewGuid().ToString('N'))
  # Staged beside the install dir so the final swap is a same-volume rename.
  $parent = Split-Path $dir
  $stage = Join-Path $parent (".purr-stage-" + [Guid]::NewGuid().ToString('N'))
  $old = "$dir.old"
  New-Item -ItemType Directory -Force -Path $work, $parent | Out-Null
  try {
    Say "downloading $asset ($tag)"
    Get-Asset $tag $asset $work
    Get-Asset $tag 'SHA256SUMS' $work
    Confirm-Sha256 $work $asset

    Expand-Archive -LiteralPath (Join-Path $work $asset) -DestinationPath $stage -Force
    if (-not (Test-Path -LiteralPath (Join-Path $stage 'purr.exe'))) { Fail 'the archive does not contain purr.exe' }
    # Downloads made by this script carry no Mark-of-the-Web; clear it anyway.
    Get-ChildItem -LiteralPath $stage -Recurse -File | Unblock-File

    if (-not $prev) { Say "installing $ver" }
    elseif ($prev -eq $ver) { Say "reinstalling $ver" }
    else { Say "upgrading $prev -> $ver" }

    Stop-Purr $dir
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
    if (Test-Path -LiteralPath $dir) { Move-Item -LiteralPath $dir -Destination $old }
    try {
      Move-Item -LiteralPath $stage -Destination $dir
    } catch {
      if (Test-Path -LiteralPath $old) { Move-Item -LiteralPath $old -Destination $dir }
      throw
    }
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
  } finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
  }

  $lnk = Get-ShortcutPath
  New-Item -ItemType Directory -Force -Path (Split-Path $lnk) | Out-Null
  $sh = New-Object -ComObject WScript.Shell
  $s = $sh.CreateShortcut($lnk)
  $s.TargetPath = Join-Path $dir 'purr.exe'
  $s.WorkingDirectory = $dir
  $s.Description = 'Commit-by-commit GitHub PR review'
  $s.Save()

  $shimOk = Write-Shim $dir
  $pathChanged = $false
  if ($shimOk) { $pathChanged = Set-UserPath (Join-Path $dir 'bin') $true }

  Say "installed purr $ver"
  Say "  app:     $(Join-Path $dir 'purr.exe')"
  Say '  start:   from the Start menu (purr), or run the app above'
  if ($shimOk) {
    Say "  command: $(Join-Path $dir 'bin\purr.cmd') (try: purr --help)"
    if ($pathChanged) { Say '  open a new terminal so `purr` is on your PATH' }
  }
}

# --- Uninstall ---------------------------------------------------------------
function Uninstall-Purr {
  $dir = Get-InstallDir
  Stop-Purr $dir
  if (Test-Path -LiteralPath $dir) {
    Remove-Item -LiteralPath $dir -Recurse -Force
    Say "removed $dir"
  }
  $lnk = Get-ShortcutPath
  if (Test-Path -LiteralPath $lnk) {
    Remove-Item -LiteralPath $lnk -Force
    Say "removed $lnk"
  }
  $bin = Join-Path $dir 'bin'
  if (Set-UserPath $bin $false) { Say "removed $bin from your user PATH" }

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

function Main {
  if ($Uninstall -or $env:PURR_UNINSTALL -eq '1') { Uninstall-Purr } else { Install-Purr }
}

Main
}
