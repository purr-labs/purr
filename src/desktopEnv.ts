// Pure helpers for the desktop server entry (`src/desktopMain.ts`), kept apart
// from it so the server suite covers them without starting a server.

import { delimiter as pathDelimiter } from "node:path";
import type { ThemePref } from "@purr/api-types";

/** The prefix of every message line; matches `MESSAGE_PREFIX` in `desktop/src/sidecar.rs`. */
export const DESKTOP_MESSAGE_PREFIX = "purr-desktop ";

/** What the server tells the native shell, which reads it off the server's stdout. */
export type DesktopMessage =
  /** `page` is the page secret (`pageSecret.ts`), for the address the window opens. */
  | { kind: "ready"; port: number; page: string }
  /** `message` is the dialog text; the server exits 1 right after. */
  | { kind: "fatal"; message: string }
  /**
   * The user's theme preference (`light`, `dark`, or `system`), sent on start
   * from stored UI state and again whenever `PUT /api/ui-state/global` updates
   * `theme`. Lets the shell match its native window frame, traffic lights,
   * dialogs, and menus to the app's theme.
   */
  | { kind: "theme"; theme: ThemePref };

/** One stdout line. JSON, so a multi-line dialog text stays on one line. */
export const desktopMessageLine = (message: DesktopMessage): string =>
  `${DESKTOP_MESSAGE_PREFIX}${JSON.stringify(message)}\n`;

/**
 * Tells the shell, once the launch's server can serve its window, the theme it was last given, if
 * that is pinned, then where to load the window from, with the page's secret. Rejects as `opened`
 * does, nothing said.
 */
export const announceReady = async (
  { address, page, opened }: { address: string; page: string; opened: Promise<unknown> },
  storedTheme: () => unknown,
  send: (message: DesktopMessage) => Promise<void>,
): Promise<void> => {
  await opened;
  const theme = storedTheme();
  // Both are handed over at once: a shutdown can begin in any wait, and no `ready` may follow it.
  await Promise.all([
    theme === "light" || theme === "dark" ? send({ kind: "theme", theme }) : undefined,
    send({ kind: "ready", port: Number(new URL(address).port), page }),
  ]);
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
