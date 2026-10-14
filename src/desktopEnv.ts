// Pure helpers for the desktop server entry (`src/desktopMain.ts`), kept apart
// from it so the server suite covers them without starting a server.

import { delimiter as pathDelimiter, posix, win32 } from "node:path";

/** The prefix of every message line; matches `MESSAGE_PREFIX` in `desktop/src/main.rs`. */
export const DESKTOP_MESSAGE_PREFIX = "purr-desktop ";

/** What the server tells the native shell, which reads it off the server's stdout. */
export type DesktopMessage =
  | { kind: "ready"; port: number }
  /** `message` is the dialog text; the server exits 1 right after. */
  | { kind: "fatal"; message: string }
  /**
   * Where `gh` is, sent once after `ready`. The shell's updater runs
   * `gh auth token` itself, so it needs the executable and the PATH it runs
   * with; the shell never searches for `gh` and never sends a token back.
   */
  | { kind: "gh"; path: string; envPath: string };

/** One stdout line. JSON, so a multi-line dialog text stays on one line. */
export const desktopMessageLine = (message: DesktopMessage): string =>
  `${DESKTOP_MESSAGE_PREFIX}${JSON.stringify(message)}\n`;

/**
 * The first file named `name` (with one of `extensions`) in `pathValue`'s
 * folders that `isExecutable` accepts: the absolute path `gh` runs from on
 * that PATH. `extensions` is `[""]` where a bare name runs (Unix) and the
 * executable suffixes on Windows. Relative PATH entries are skipped: they
 * would depend on a working directory the shell does not share.
 */
export const locateExecutable = ({
  name,
  pathValue,
  platform,
  extensions,
  isExecutable,
}: {
  name: string;
  pathValue: string;
  platform: NodeJS.Platform;
  extensions: string[];
  isExecutable: (file: string) => boolean;
}): string | null => {
  const flavour = platform === "win32" ? win32 : posix;
  for (const dir of pathValue.split(flavour.delimiter)) {
    if (dir === "" || !flavour.isAbsolute(dir)) continue;
    for (const extension of extensions) {
      const file = flavour.join(dir, `${name}${extension}`);
      if (isExecutable(file)) return file;
    }
  }
  return null;
};

/**
 * The `gh` message for the shell's updater: where `gh` is on `path` (the PATH
 * the server resolved and runs gh with), or null when it cannot be located
 * (the updater then checks without a token).
 */
export const ghReport = ({
  path,
  platform,
  isExecutable,
}: {
  path: string;
  platform: NodeJS.Platform;
  isExecutable: (file: string) => boolean;
}): DesktopMessage | null => {
  const found = locateExecutable({
    name: "gh",
    pathValue: path,
    platform,
    extensions: platform === "win32" ? [".exe", ".cmd", ".bat"] : [""],
    isExecutable,
  });
  return found === null ? null : { kind: "gh", path: found, envPath: path };
};

/**
 * `front` entries first, then whatever in `back` is not already present; empty
 * segments dropped; order otherwise preserved. Used to put the user's
 * login-shell PATH ahead of the bare PATH Finder launches apps with.
 */
export const mergePath = (
  front: string,
  back: string,
  delimiter: string = pathDelimiter,
): string => {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of [...front.split(delimiter), ...back.split(delimiter)]) {
    if (entry === "" || seen.has(entry)) continue;
    seen.add(entry);
    merged.push(entry);
  }
  return merged.join(delimiter);
};

/**
 * Where package managers install `gh`: the last resort when no shell's
 * startup files lead to it (broken, or slower than the probe timeout).
 * Home-relative entries are dropped when `home` is empty. None on Windows:
 * GUI apps there already get the full PATH from the registry.
 */
export const knownBinDirs = (platform: NodeJS.Platform, home: string): string[] => {
  const system =
    platform === "darwin"
      ? [
          "/opt/homebrew/bin", // Homebrew, Apple Silicon
          "/usr/local/bin", // Homebrew on Intel; gh's own .pkg installer
          "/opt/local/bin", // MacPorts
          "/nix/var/nix/profiles/default/bin",
          "/run/current-system/sw/bin", // nix-darwin
        ]
      : platform === "win32"
        ? null
        : [
            "/home/linuxbrew/.linuxbrew/bin",
            "/usr/local/bin",
            "/nix/var/nix/profiles/default/bin",
            "/run/current-system/sw/bin", // NixOS
          ];
  if (system === null) return [];
  const user = home === "" ? [] : [`${home}/.nix-profile/bin`, `${home}/.local/bin`];
  return [...system, ...user];
};

const INSTALL_HINTS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Install it with `brew install gh`",
  win32: "Install it with `winget install --id GitHub.cli`",
};

/**
 * The dialog text when no PATH has a working `gh`. Names the searched PATH so
 * a report of this dialog says where purr looked. `wslHasGh`: Windows only —
 * gh exists inside WSL, which purr (a Windows process) cannot run.
 */
export const ghMissingMessage = ({
  platform,
  searched,
  wslHasGh,
}: {
  platform: NodeJS.Platform;
  searched: string;
  wslHasGh: boolean;
}): string => {
  const install =
    INSTALL_HINTS[platform] ?? "Install it (see https://github.com/cli/cli#installation)";
  const lead = wslHasGh
    ? "purr found the GitHub CLI (gh) inside WSL, but the purr app runs on Windows and needs gh there too.\n\n" +
      `${install}, run \`gh auth login\`, then open purr again — or run purr from inside WSL instead.`
    : "purr needs the GitHub CLI (gh) on your PATH.\n\n" +
      `${install}, run \`gh auth login\`, then open purr again.`;
  return `${lead}\n\nSearched: ${searched}`;
};
