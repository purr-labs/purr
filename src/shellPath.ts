// Finding `gh` the way the user's terminal does, for the desktop app.
//
// Finder and the Dock start apps with `/usr/bin:/bin:/usr/sbin:/sbin`, which
// has no Homebrew, nix, mise or asdf. Guessing folders only covers the
// installers we thought of; asking the user's shell covers whatever their
// startup files do. Same technique as VS Code's shell-environment resolution
// and the `shell-env` package: an interactive login shell (`-i -l`), so
// `.zshrc`/`.bashrc`/`config.fish` all run — a login-only shell skips
// `.zshrc`, which is exactly where many people put `brew shellenv`.
//
// Interactive startup files may print, prompt, or never finish, so: stdin is
// /dev/null (a prompt reads end-of-input and moves on), the PATH is read
// between random markers (banners before or after are ignored), and the
// shell runs in its own process group so a timeout, or an answer, kills
// everything it started, not just the shell.
//
// `node:` APIs only, so the server suite covers it; `src/desktopMain.ts` is the caller, and
// `src/ai/agents/programs.ts`, which looks for the user's agents the same way.

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";

import { mergePath } from "./desktopEnv.ts";

/** What a shell reported: its PATH after its startup files ran. */
export interface ShellProbe {
  path: string;
}

/**
 * Where to look for shells beyond the user's own, per platform, in order.
 * macOS has defaulted to zsh since Catalina; most Linux distros default to bash.
 */
const PLATFORM_SHELLS: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ["/bin/zsh", "/bin/bash", "/opt/homebrew/bin/fish", "/usr/local/bin/fish"],
  linux: ["/bin/bash", "/usr/bin/zsh", "/usr/bin/fish"],
};

/**
 * Shells to ask, in order: the account's login shell (`os.userInfo().shell`,
 * read from the user database, so it is right even when a GUI launch has no
 * `$SHELL`), then `$SHELL`, then the platform's usual ones. Absolute paths
 * that exist only; no duplicates. Windows has no login shell whose startup
 * files set PATH — GUI apps there already get the full PATH from the registry.
 */
export const shellCandidates = ({
  platform,
  userShell,
  envShell,
  exists,
}: {
  platform: NodeJS.Platform;
  userShell: string | null | undefined;
  envShell: string | undefined;
  exists: (path: string) => boolean;
}): string[] => {
  if (platform === "win32") return [];
  const candidates = [userShell, envShell, ...(PLATFORM_SHELLS[platform] ?? ["/bin/sh"])];
  const out: string[] = [];
  for (const shell of candidates) {
    if (!shell?.startsWith("/") || out.includes(shell) || !exists(shell)) continue;
    out.push(shell);
  }
  return out;
};

/** Per shell. VS Code allows the same for its shell-environment resolution. */
export const SHELL_PROBE_TIMEOUT_MS = 10_000;

/** `shellCandidates` of this user on this machine. */
export const userShells = (): string[] =>
  shellCandidates({
    platform: process.platform,
    // `userInfo()` throws for a uid with no user-database entry.
    userShell: (() => {
      try {
        return userInfo().shell;
      } catch {
        return undefined;
      }
    })(),
    envShell: process.env.SHELL,
    exists: existsSync,
  });

/**
 * One command line that zsh, bash and fish all read the same way. `printenv`,
 * not `echo $PATH`: fish expands `$PATH` space-joined, while every shell
 * exports it to children colon-joined.
 */
const probeScript = (marker: string): string =>
  `printf '%s' '${marker}'; printenv PATH; printf '%s' '${marker}'`;

/** The PATH between the first two markers, or null if the output never got there. */
export const parseProbe = (stdout: string, marker: string): ShellProbe | null => {
  const parts = stdout.split(marker);
  if (parts.length < 3) return null;
  const path = (parts[1] ?? "").trim();
  return path === "" ? null : { path };
};

/** SIGKILL the child's whole process group; it may already be gone. */
const killGroup = (child: ChildProcess): void => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already exited.
  }
};

/**
 * Runs `shell -i -l -c <probe>` and returns the PATH it printed, or null if it
 * would not start, exited without printing it, or outlived `timeoutMs`.
 * Resolves as soon as the PATH is in hand — a logout hook that lingers does
 * not hold up the answer, and is killed with the rest of the shell's group.
 */
export const probeShell = (
  shell: string,
  { timeoutMs, env = process.env }: { timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<ShellProbe | null> =>
  new Promise((resolve) => {
    const marker = `__PURR_PATH_${randomUUID().replaceAll("-", "")}__`;
    const child = spawn(shell, ["-i", "-l", "-c", probeScript(marker)], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        ...env,
        // Lets a heavy startup file skip itself: `[[ -n $PURR_RESOLVING_ENVIRONMENT ]] && return`.
        PURR_RESOLVING_ENVIRONMENT: "1",
        // oh-my-zsh's update check prompts; don't let it.
        DISABLE_AUTO_UPDATE: "true",
      },
    });
    // One that hangs would otherwise outlive purr: the timer below ends with it.
    const onExit = (): void => killGroup(child);
    process.once("exit", onExit);
    let out = "";
    let settled = false;
    const finish = (probe: ShellProbe | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off("exit", onExit);
      // Whatever the shell does next, nothing waits for it.
      killGroup(child);
      resolve(probe);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);

    child.on("error", () => finish(null));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      out += chunk;
      const probe = parseProbe(out, marker);
      if (probe) finish(probe);
    });
    child.stdout?.on("close", () => finish(parseProbe(out, marker)));
  });

export interface GhPathResolution {
  found: boolean;
  /** The PATH to run with: the one gh was found on, or everything searched. */
  path: string;
  /** Where gh was found: "inherited PATH", a shell's path, "well-known folders"; null if nowhere. */
  via: string | null;
}

/**
 * Finds a PATH on which `gh` runs:
 *
 * 1. the inherited one (a terminal launch, Windows, most Linux desktops);
 * 2. each shell's PATH in turn, ahead of the inherited one — checked by
 *    actually running gh, since that is what purr needs (a shell may alias
 *    `gh`, or put a broken shim first);
 * 3. the well-known install folders, appended after the first shell's PATH —
 *    for a startup file that is broken or too slow.
 */
export const resolveGhPath = async ({
  currentPath,
  ghRuns,
  shells,
  probe,
  fallbackDirs,
  delimiter,
}: {
  currentPath: string;
  ghRuns: (path: string) => boolean | Promise<boolean>;
  shells: string[];
  probe: (shell: string) => Promise<ShellProbe | null>;
  fallbackDirs: string[];
  delimiter: string;
}): Promise<GhPathResolution> => {
  if (await ghRuns(currentPath)) return { found: true, path: currentPath, via: "inherited PATH" };

  let firstShellPath = "";
  for (const shell of shells) {
    const result = await probe(shell);
    if (!result) continue;
    firstShellPath ||= result.path;
    const path = mergePath(result.path, currentPath, delimiter);
    if (await ghRuns(path)) return { found: true, path, via: shell };
  }

  const path = mergePath(
    mergePath(firstShellPath, currentPath, delimiter),
    fallbackDirs.join(delimiter),
    delimiter,
  );
  return (await ghRuns(path))
    ? { found: true, path, via: "well-known folders" }
    : { found: false, path, via: null };
};
