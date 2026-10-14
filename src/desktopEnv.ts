// Pure helpers for the desktop entrypoint (`desktop/main.ts`). They live here,
// not in `desktop/`, so the server suite covers them: `desktop/` is Deno-only glue
// that the Bun toolchain never type-checks or runs.

import { delimiter as pathDelimiter } from "node:path";

/**
 * The port `deno desktop` chose, from `DENO_SERVE_ADDRESS` (`tcp:127.0.0.1:<port>`).
 *
 * No fallback to a random port on purpose: outside `deno desktop` there is no
 * window to point at the server, and a silently random port is a server nobody
 * can reach. Fail loudly, naming the input.
 */
export const parseServeAddress = (raw: string | undefined): number => {
  // IPv4-shaped host on purpose: it matches exactly what deno desktop emits (tcp:127.0.0.1:<port>).
  const match = raw === undefined ? null : /^tcp:[^:]+:(\d{1,5})$/.exec(raw);
  const port = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`DENO_SERVE_ADDRESS is not tcp:<host>:<port>: ${raw ?? "(unset)"}`);
  }
  return port;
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
