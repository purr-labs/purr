#!/bin/sh
# Installs the purr desktop app (macOS, Linux) and the `purr` CLI launcher.
#   curl -fsSL <url>/install.sh | sh
#   sh install.sh --uninstall
# Env: PURR_VERSION (1.2.3 or v1.2.3; default latest), PURR_DOWNLOAD_BASE,
#      PURR_BIN_DIR (default ~/.local/bin).
#      PURR_TEST_ALLOWED_SIGNERS=<file>: TEST ONLY. An allowed_signers file that
#      replaces the embedded release key below, so a local test can sign with a
#      throwaway key. Never set it for a real install (docs/releasing.md).
# Everything is a function and `main` runs last, so a truncated pipe-download
# executes nothing.
set -eu

# Everything below derives paths from HOME; empty or unset would put files at /.
: "${HOME:?HOME must be set}"

# --- Download source: THE place that knows where releases live. -------------
# Switching hosts means changing this default and nothing else.
# (check_base below validates PURR_DOWNLOAD_BASE.)
# Must match RELEASES_BASE_URL in packages/constants
DEFAULT_DOWNLOAD_BASE=https://releases.purr-labs.com

# The version in latest.json, the release's one authoritative pointer (also
# what the app's updater reads). resolve_tag validates it.
latest_tag() {
  manifest=$(curl -fsSL --tlsv1.2 --proto-redir =https "$PURR_DOWNLOAD_BASE/latest.json") || return 1
  # The top-level "version" only: a key at nesting depth 1, found by counting
  # braces outside strings (no JSON parser in POSIX sh).
  version=$(printf '%s' "$manifest" | awk '
    BEGIN { RS = "\001" }
    {
      depth = 0; instr = 0; esc = 0; tok = ""; key = ""; n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (instr) {
          if (esc) { esc = 0; tok = tok c }
          else if (c == "\\") { esc = 1; tok = tok c }
          else if (c == "\"") {
            instr = 0
            if (key == "version") { print tok; exit }
            if (depth == 1 && expectkey) key = tok
          } else tok = tok c
          continue
        }
        if (c == "\"") { instr = 1; tok = ""; continue }
        if (c == "{" || c == "[") { depth++; expectkey = (c == "{"); key = ""; continue }
        if (c == "}" || c == "]") { depth--; key = ""; continue }
        if (c == ",") { expectkey = 1; key = ""; continue }
        if (c == ":") { expectkey = 0; if (key != "version") key = ""; continue }
      }
    }')
  [ -n "$version" ] || return 1
  printf 'v%s\n' "${version#v}"
}

# fetch <tag> <asset> <dir>
fetch() {
  curl -fsSL --tlsv1.2 --proto-redir =https -o "$3/$2" "$PURR_DOWNLOAD_BASE/$1/$2"
}
# ----------------------------------------------------------------------------

# --- Release trust root ------------------------------------------------------
# The ONE allowed_signers line for the release key: the release workflow signs
# SHA256SUMS with the matching private key, and verify() below checks that
# signature against this line. install.ps1 carries the identical line; the
# workflow refuses to release if they differ or if this is still the
# placeholder. To rotate the key, see docs/releasing.md.
ALLOWED_SIGNERS='purr-release namespaces="purr-release" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIO/9v9t7IylJez5e8VSM12QwESPmUT/xi1o/q6vDalTk'
# ----------------------------------------------------------------------------

MARKER="purr CLI launcher, written by purr's install.sh"
BUNDLE_ID=com.purr-labs.purr
# Identity of the AppImage file, as `stat -c` prints it: size, mtime, inode.
# Replacing the file (as the app's self-updater does) changes at least the
# inode and mtime; hashing a ~100 MB file on every `purr` run would not be cheap.
STAMP_FMT='%s %Y %i'

say() { printf 'purr: %s\n' "$*"; }
warn() { printf 'purr: warning: %s\n' "$*" >&2; }
die() { printf 'purr: error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Usage: install.sh [--no-telemetry] [--uninstall] [--help]

Installs the purr desktop app and the `purr` command, without admin rights.

Options:
  --no-telemetry       opt out of usage reporting before purr first runs.
                       purr otherwise reports the usernames of the github.com
                       accounts you use with it once a day; see PRIVACY.md.
                       Equivalent to `purr telemetry off`, or DO_NOT_TRACK=1
                       in the environment.

Environment:
  PURR_VERSION         version to install, e.g. 1.2.3 or v1.2.3 (default: latest)
  PURR_DOWNLOAD_BASE   override the release host (default: https://releases.purr-labs.com)
  PURR_BIN_DIR         where the `purr` command goes (default: ~/.local/bin)

Downloads are verified against a signed SHA256SUMS; that needs ssh-keygen
(OpenSSH 8.1 or newer).
USAGE
}

# Writes the opt-out state file --no-telemetry asks for.
#
# noticeVersion stays 0 on purpose. Stamping the current disclosure here
# would record an acknowledgement nobody was ever shown, and a later
# `purr telemetry on` would then start sending with no notice displayed.
# Opting out suppresses the notice on its own. No install ID either: purr
# mints one at the first send, so someone who opted out never has one.
#
# A failure here is fatal: installing a telemetry-on build for someone who
# explicitly asked for it off is worse than not installing at all.
write_opt_out() {
  mkdir -p "$USAGE_STATE_DIR" || die "--no-telemetry: cannot create $USAGE_STATE_DIR"
  cat >"$USAGE_STATE_DIR/usage.json.new" <<JSON || die "--no-telemetry: cannot write to $USAGE_STATE_DIR"
{
  "version": 1,
  "installId": null,
  "optOut": true,
  "noticeVersion": 0,
  "lastAttemptAt": null
}
JSON
  mv "$USAGE_STATE_DIR/usage.json.new" "$USAGE_STATE_DIR/usage.json" ||
    die "--no-telemetry: cannot replace $USAGE_STATE_DIR/usage.json"
  say "usage reporting is off ($USAGE_STATE_DIR/usage.json)"
}

# Single-quote a value for embedding in a generated sh script.
sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

XDG_DATA=${XDG_DATA_HOME:-$HOME/.local/share}
# The same path src/usage.ts resolves, honouring the same two overrides --
# they must not drift, or --no-telemetry writes a file purr never reads.
USAGE_STATE_DIR=${PURR_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/purr}
BIN_DIR=${PURR_BIN_DIR:-$HOME/.local/bin}
OS=$(uname -s)

case "$OS" in
  Darwin)
    APP=$HOME/Applications/purr.app
    RUNTIME_BIN=$APP/Contents/MacOS/purr-helper
    SERVER_DIR=$APP/Contents/Resources/server
    ;;
  Linux)
    DATA=$XDG_DATA/purr
    APPIMAGE=$DATA/purr.AppImage
    RUNTIME_BIN=$DATA/runtime/usr/bin/purr-helper
    SERVER_DIR=$DATA/runtime/usr/lib/purr/server
    ;;
  *) die "unsupported OS: $OS (this script supports macOS and Linux; on Windows use install.ps1)" ;;
esac

# Plain HTTP would let anyone on the path swap both the asset and SHA256SUMS.
# Only https, or http to this machine (a local test server), is accepted, and
# no `@` anywhere, so `http://localhost:80@evil.example` (userinfo) cannot pass
# as a loopback host.
check_base() {
  PURR_DOWNLOAD_BASE=${PURR_DOWNLOAD_BASE:-$DEFAULT_DOWNLOAD_BASE}
  PURR_DOWNLOAD_BASE=${PURR_DOWNLOAD_BASE%/}
  case "$PURR_DOWNLOAD_BASE" in
    *@* | *[[:space:]]*) die "PURR_DOWNLOAD_BASE must not contain '@' or whitespace (got: $PURR_DOWNLOAD_BASE)" ;;
    https://*) return 0 ;;
  esac
  printf '%s\n' "$PURR_DOWNLOAD_BASE" | grep -Eq '^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/|$)' ||
    die "PURR_DOWNLOAD_BASE must start with https:// (got: $PURR_DOWNLOAD_BASE)"
}

detect_arch() {
  m=$(uname -m)
  case "$OS:$m" in
    Darwin:arm64) ARCH=arm64 ;;
    Darwin:x86_64)
      # A shell under Rosetta reports x86_64 on an arm64 machine.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
        ARCH=arm64
      else
        die "Intel Macs aren't supported yet: purr ships for Apple silicon only"
      fi
      ;;
    Linux:x86_64|Linux:amd64) ARCH=x64 ;;
    Linux:aarch64|Linux:arm64) die "there is no linux-arm64 build yet" ;;
    *) die "unsupported platform: $OS $m" ;;
  esac
}

resolve_tag() {
  if [ -n "${PURR_VERSION:-}" ]; then
    TAG=v${PURR_VERSION#v}
  else
    TAG=$(latest_tag) || die "could not determine the latest release"
  fi
  case "$TAG" in
    *[!A-Za-z0-9._+-]*) die "not a version: '$TAG'" ;;
    v[0-9]*.[0-9]*.[0-9]*) ;;
    *) die "not a version: '$TAG'" ;;
  esac
  VER=${TAG#v}
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die "need sha256sum or shasum to verify the download"
  fi
}

# verify <dir> <asset>: fail closed, so nothing unverified is ever installed.
# Trust root: the signature over SHA256SUMS (SHA256SUMS.sig, made by the release
# workflow's key), checked here against the public key embedded in this script,
# so a compromised release host cannot swap the assets. The sha256 comparison
# that follows is then only an integrity check of the (authentic) listing.
verify() {
  command -v ssh-keygen >/dev/null 2>&1 ||
    die "ssh-keygen (OpenSSH 8.1 or newer) is required to verify the release signature; install your distro's openssh-client package and re-run"
  ssh-keygen -Y 2>&1 | grep -q 'verify' ||
    die "ssh-keygen is too old to verify release signatures (needs OpenSSH 8.1 or newer)"
  [ -f "$1/SHA256SUMS.sig" ] || die "the release has no SHA256SUMS.sig; refusing to install an unsigned release"
  if [ -n "${PURR_TEST_ALLOWED_SIGNERS:-}" ]; then
    # Test only; see the header.
    [ -f "$PURR_TEST_ALLOWED_SIGNERS" ] || die "PURR_TEST_ALLOWED_SIGNERS is not a file: $PURR_TEST_ALLOWED_SIGNERS"
    allowed=$PURR_TEST_ALLOWED_SIGNERS
    warn "TEST ONLY: verifying against $allowed instead of the embedded release key"
  else
    # An ed25519 public key always starts with this; the placeholder does not.
    case "$ALLOWED_SIGNERS" in
      *' ssh-ed25519 AAAAC3NzaC1lZDI1NTE5'*) ;;
      *) die "this copy of install.sh has no release public key (an unsigned development build), so it cannot verify or install a release; use install.sh from a published release" ;;
    esac
    allowed=$1/allowed_signers
    printf '%s\n' "$ALLOWED_SIGNERS" >"$allowed"
  fi
  ssh-keygen -Y verify -f "$allowed" -I purr-release -n purr-release -s "$1/SHA256SUMS.sig" \
    <"$1/SHA256SUMS" >/dev/null 2>&1 ||
    die "the signature on SHA256SUMS does not verify; nothing was installed"
  say "verified the release signature"
  want=$(awk -v n="$2" '$2 == n { print $1; exit }' "$1/SHA256SUMS")
  [ -n "$want" ] || die "SHA256SUMS has no entry for $2"
  got=$(sha256_of "$1/$2")
  [ "$got" = "$want" ] || die "checksum mismatch for $2 (expected $want, got $got); nothing was installed"
  say "verified sha256 $got"
}

# --- Quitting a running purr -------------------------------------------------
# wait_gone <seconds> <command...>: true once the command stops succeeding.
wait_gone() {
  secs=$1
  shift
  i=0
  while [ "$i" -lt "$secs" ]; do
    "$@" || return 0
    sleep 1
    i=$((i + 1))
  done
  "$@" && return 1
  return 0
}

# Anchored, so the app's Bun (`…/MacOS/purr-helper`, which the CLI also runs on)
# never matches: only the shell itself, whose command line is just its path.
mac_running() { pgrep -f "^$APP/Contents/MacOS/purr\$" >/dev/null 2>&1; }

# Pids of our AppImage's Tauri shell. The CLI launcher is also called `purr`,
# so the comm match alone is not enough: only the APPIMAGE= the AppImage runtime
# put in the environment says the process is ours.
linux_pids() {
  for pid in $(pgrep -x purr 2>/dev/null || true); do
    if [ -r "/proc/$pid/environ" ] &&
      tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null | grep -qxF "APPIMAGE=$APPIMAGE"; then
      printf '%s\n' "$pid"
    fi
  done
}
linux_running() { [ -n "$(linux_pids)" ]; }

quit_running() {
  case "$OS" in
    Darwin)
      mac_running || return 0
      say "quitting the running purr"
      quit_id=$BUNDLE_ID
      installed_id=$(defaults read "$APP/Contents/Info" CFBundleIdentifier 2>/dev/null || true)
      case "$installed_id" in
        ""|*[!A-Za-z0-9.-]*) ;;
        *) quit_id=$installed_id ;;
      esac
      osascript -e "tell application id \"$quit_id\" to quit" >/dev/null 2>&1 || true
      if ! wait_gone 10 mac_running; then
        pkill -TERM -f "^$APP/Contents/MacOS/purr\$" >/dev/null 2>&1 || true
        wait_gone 5 mac_running || warn "purr is still running; replacing it anyway"
      fi
      ;;
    Linux)
      linux_running || return 0
      say "quitting the running purr"
      # The shell exits on SIGTERM; its Bun server stops on stdin EOF.
      # shellcheck disable=SC2046
      kill -TERM $(linux_pids) 2>/dev/null || true
      if ! wait_gone 10 linux_running; then
        # shellcheck disable=SC2046
        kill -KILL $(linux_pids) 2>/dev/null || true
        wait_gone 3 linux_running || true
      fi
      ;;
  esac
}

# --- Install -----------------------------------------------------------------
# Prints the installed version (without `v`), or nothing.
old_version() {
  case "$OS" in
    Darwin)
      [ -d "$APP" ] || return 0
      defaults read "$APP/Contents/Info" CFBundleShortVersionString 2>/dev/null || true
      ;;
    Linux)
      [ -f "$DATA/version" ] || return 0
      sed 's/^v//' "$DATA/version" | head -n 1
      ;;
  esac
}

install_macos() { # install_macos <tmp> <tarball>
  mkdir -p "$HOME/Applications" "$1/extract"
  tar -xzf "$2" -C "$1/extract"
  [ -x "$1/extract/purr.app/Contents/MacOS/purr" ] || die "the archive does not contain purr.app"
  # Downloads by curl/gh carry no quarantine flag; clear it in case one does.
  xattr -dr com.apple.quarantine "$1/extract/purr.app" 2>/dev/null || true
  quit_running
  if [ -e "$APP" ]; then mv "$APP" "$1/old.app"; fi
  if ! mv "$1/extract/purr.app" "$APP"; then
    if [ -e "$1/old.app" ]; then mv "$1/old.app" "$APP" || true; fi
    die "could not move purr.app into place"
  fi
}

install_linux() { # install_linux <tmp> <appimage>
  mkdir -p "$DATA" "$XDG_DATA/icons/hicolor/128x128/apps" "$XDG_DATA/applications"
  chmod 755 "$2"
  # Extract the CLI runtime first, so a bad AppImage aborts before anything is
  # replaced. --appimage-extract needs no FUSE.
  mkdir -p "$1/rt"
  (
    cd "$1/rt"
    "$2" --appimage-extract 'usr/bin/purr-helper' >/dev/null
    "$2" --appimage-extract 'usr/lib/purr/*' >/dev/null
    "$2" --appimage-extract 'usr/share/icons/hicolor/128x128/apps/purr.png' >/dev/null
  ) || die "could not extract the CLI runtime from the AppImage (is $1 mounted noexec? Set TMPDIR to a directory you can run programs from, and re-run)"
  [ -x "$1/rt/squashfs-root/usr/bin/purr-helper" ] || die "the AppImage does not contain usr/bin/purr-helper"

  quit_running

  # Upgrade window: an already-running old CLI (it was not quit above) may fail
  # lazily when it loads a module from the runtime replaced below.
  cp "$2" "$DATA/.purr.AppImage.new"
  mv -f "$DATA/.purr.AppImage.new" "$APPIMAGE"
  rm -rf "$DATA/runtime"
  mv "$1/rt/squashfs-root" "$DATA/runtime"
  printf '%s\n' "$TAG" >"$DATA/version"
  # What the launcher compares against; see write_launcher.
  stat -c "$STAMP_FMT" "$APPIMAGE" >"$DATA/runtime/.stamp"

  icon=$DATA/runtime/usr/share/icons/hicolor/128x128/apps/purr.png
  if [ -f "$icon" ]; then cp "$icon" "$XDG_DATA/icons/hicolor/128x128/apps/purr.png"; fi
  cat >"$XDG_DATA/applications/.purr.desktop.new" <<DESKTOP
[Desktop Entry]
Type=Application
Name=purr
Comment=Commit-by-commit GitHub PR review
Exec="$APPIMAGE"
Icon=purr
Terminal=false
Categories=Development;
StartupWMClass=purr
DESKTOP
  mv -f "$XDG_DATA/applications/.purr.desktop.new" "$XDG_DATA/applications/purr.desktop"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$XDG_DATA/applications" >/dev/null 2>&1 || true
  fi
  if ! command -v fusermount3 >/dev/null 2>&1 && ! command -v fusermount >/dev/null 2>&1; then
    warn "FUSE not found: the AppImage needs it to start (install your distro's fuse3 package)"
  fi
}

# Whether $BIN_DIR/purr is ours, by the marker on its second line.
launcher_is_ours() {
  [ -f "$BIN_DIR/purr" ] && [ "$(sed -n 2p "$BIN_DIR/purr")" = "# $MARKER; runs the CLI on the app's own Bun." ]
}

write_launcher() {
  if [ -e "$BIN_DIR/purr" ] && ! launcher_is_ours; then
    warn "$BIN_DIR/purr exists and was not written by this installer; leaving it alone"
    LAUNCHER_SKIPPED=1
    return 0
  fi
  mkdir -p "$BIN_DIR"
  tmp=$BIN_DIR/.purr.new.$$
  {
    printf '#!/bin/sh\n'
    printf '# %s; runs the CLI on the app'"'"'s own Bun.\n' "$MARKER"
    case "$OS" in
      Linux)
        # The CLI runtime is extracted from the AppImage. The app updates itself
        # by replacing the AppImage, so the launcher re-extracts whenever the
        # AppImage no longer matches the stamp stored in the runtime.
        printf 'd=%s\nfmt=%s\n' "$(sh_quote "$DATA")" "$(sh_quote "$STAMP_FMT")"
        cat <<'BODY'
app=$d/purr.AppImage
rt=$d/runtime
lock=$d/.runtime.lock
want=$(stat -c "$fmt" "$app" 2>/dev/null) || want=
have() { cat "$rt/.stamp" 2>/dev/null || :; }

# Extract into a scratch dir beside the runtime, then swap it in. Called with
# the lock held.
refresh() {
  tmp=$d/.runtime.new.$$
  rm -rf "$tmp"
  mkdir "$tmp" || return 1
  if ! { (cd "$tmp" && "$app" --appimage-extract 'usr/bin/purr-helper' >/dev/null &&
    "$app" --appimage-extract 'usr/lib/purr/*' >/dev/null) &&
    [ -x "$tmp/squashfs-root/usr/bin/purr-helper" ]; }; then
    rm -rf "$tmp"
    return 1
  fi
  printf '%s\n' "$want" >"$tmp/squashfs-root/.stamp"
  rm -rf "$rt.old"
  if [ -e "$rt" ]; then mv "$rt" "$rt.old"; fi
  mv "$tmp/squashfs-root" "$rt"
  rm -rf "$tmp" "$rt.old"
}

if [ -n "$want" ] && [ "$(have)" != "$want" ]; then
  n=0
  while [ "$(have)" != "$want" ] && [ "$n" -lt 300 ]; do
    if mkdir "$lock" 2>/dev/null; then
      printf '%s\n' "$$" >"$lock/pid"
      trap 'rm -rf "$lock" "$tmp"; exit 1' HUP INT TERM
      # Another launcher may have finished the same swap while we were waiting.
      if [ "$(have)" != "$want" ] && ! refresh; then
        echo "purr: could not refresh the CLI runtime from the updated app; using the existing one" >&2
      fi
      rm -rf "$lock"
      trap - HUP INT TERM
      break
    fi
    # Someone else is refreshing: wait for them, unless they died.
    pid=$(cat "$lock/pid" 2>/dev/null || :)
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then rm -rf "$lock"; continue; fi
    sleep 0.2
    n=$((n + 1))
  done
fi
BODY
        ;;
    esac
    printf 'exec %s --no-env-file --config=%s --use-system-ca %s "$@"\n' \
      "$(sh_quote "$RUNTIME_BIN")" "$(sh_quote "$SERVER_DIR/bunfig.toml")" "$(sh_quote "$SERVER_DIR/cli.mjs")"
  } >"$tmp"
  chmod 755 "$tmp"
  mv -f "$tmp" "$BIN_DIR/purr"
}

path_hint() {
  case ":$PATH:" in *":$BIN_DIR:"*) return 0 ;; esac
  if [ "$OS" = Darwin ]; then rc=.zshrc; else rc=.bashrc; fi
  say "$BIN_DIR is not on your PATH. To use the purr command, add this to ~/$rc (or your shell's rc file):"
  # shellcheck disable=SC2016
  printf '    export PATH="%s:$PATH"\n' "$BIN_DIR"
}

# --- Uninstall ---------------------------------------------------------------
rm_path() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    rm -rf "$1"
    say "removed $1"
  fi
}

# Same locations as src/state.ts and src/sessions.ts (XDG on every OS).
state_note() {
  cache=${PURR_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/purr}
  state=${PURR_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/purr}
  say "kept your review state ($state) and caches ($cache); delete them yourself to forget everything"
}

uninstall() {
  quit_running
  case "$OS" in
    Darwin) rm_path "$APP" ;;
    Linux)
      rm_path "$APPIMAGE"
      rm_path "$DATA/runtime"
      # Leftovers of an interrupted launcher refresh.
      for p in "$DATA"/.runtime.new.* "$DATA"/runtime.old "$DATA"/.runtime.lock; do rm_path "$p"; done
      rm_path "$DATA/version"
      if rmdir "$DATA" 2>/dev/null; then say "removed $DATA"; fi
      rm_path "$XDG_DATA/applications/purr.desktop"
      rm_path "$XDG_DATA/icons/hicolor/128x128/apps/purr.png"
      if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$XDG_DATA/applications" >/dev/null 2>&1 || true
      fi
      ;;
  esac
  if launcher_is_ours; then
    rm_path "$BIN_DIR/purr"
  elif [ -e "$BIN_DIR/purr" ]; then
    warn "$BIN_DIR/purr was not written by this installer; left in place"
  fi
  state_note
  say "uninstalled"
}

install() {
  check_base
  detect_arch
  resolve_tag
  case "$OS" in
    Darwin) asset=purr-$VER-darwin-$ARCH.app.tar.gz ;;
    Linux) asset=purr-$VER-linux-$ARCH.AppImage ;;
  esac
  prev=$(old_version)

  work=$(mktemp -d "${TMPDIR:-/tmp}/purr-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  trap 'exit 1' HUP INT TERM

  say "downloading $asset ($TAG)"
  fetch "$TAG" "$asset" "$work" || die "could not download $asset"
  fetch "$TAG" SHA256SUMS "$work" || die "could not download SHA256SUMS"
  fetch "$TAG" SHA256SUMS.sig "$work" || die "could not download SHA256SUMS.sig (is the release signed?)"
  verify "$work" "$asset"

  if [ -z "$prev" ]; then
    say "installing $VER"
  elif [ "$prev" = "$VER" ]; then
    say "reinstalling $VER"
  else
    say "upgrading $prev -> $VER"
  fi

  case "$OS" in
    Darwin) install_macos "$work" "$work/$asset" ;;
    Linux) install_linux "$work" "$work/$asset" ;;
  esac
  LAUNCHER_SKIPPED=0
  write_launcher

  say "installed purr $VER"
  say "purr is licensed under its EULA: $PURR_DOWNLOAD_BASE/$TAG/EULA.md"
  case "$OS" in
    Darwin)
      say "  app:     $APP"
      say "  start:   open ~/Applications/purr.app (or Spotlight)"
      ;;
    Linux)
      say "  app:     $APPIMAGE"
      say "  start:   from your app menu, or run $APPIMAGE"
      ;;
  esac
  if [ "$LAUNCHER_SKIPPED" = 0 ]; then
    say "  command: $BIN_DIR/purr (try: purr --help)"
    path_hint
  fi
}

main() {
  action=install
  opt_out=no
  for arg in "$@"; do
    case "$arg" in
      --uninstall) action=uninstall ;;
      --no-telemetry) opt_out=yes ;;
      -h|--help) usage; return 0 ;;
      *) usage >&2; die "unknown argument: $arg" ;;
    esac
  done
  # Before the install, not after: if the download fails halfway, the state
  # file still says what the user asked for.
  if [ "$opt_out" = yes ] && [ "$action" = install ]; then
    write_opt_out
  fi
  "$action"
}

main "$@"
