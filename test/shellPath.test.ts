import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  parseProbe,
  probeShell,
  resolveGhPath,
  shellCandidates,
  type ShellProbe,
} from "../src/shellPath.ts";
import { tmpDir } from "./helpers/tmp.ts";

const M = "__MARK__";

/* ------------------------------------------------------------ shellCandidates */

void test("shellCandidates: the user's own shells first, then the platform's, deduplicated", () => {
  assert.deepEqual(
    shellCandidates({
      platform: "darwin",
      userShell: "/opt/homebrew/bin/fish",
      envShell: "/bin/zsh",
      exists: () => true,
    }),
    ["/opt/homebrew/bin/fish", "/bin/zsh", "/bin/bash", "/usr/local/bin/fish"],
  );
});

void test("shellCandidates: Linux prefers bash over zsh", () => {
  const shells = shellCandidates({
    platform: "linux",
    userShell: undefined,
    envShell: undefined,
    exists: () => true,
  });
  assert.ok(shells.indexOf("/bin/bash") < shells.indexOf("/usr/bin/zsh"), shells.join(" "));
});

void test("shellCandidates: drops shells that do not exist and non-absolute values", () => {
  assert.deepEqual(
    shellCandidates({
      platform: "darwin",
      userShell: "zsh",
      envShell: "/bin/zsh",
      exists: (shell) => shell === "/bin/zsh",
    }),
    ["/bin/zsh"],
  );
});

void test("shellCandidates: Windows has no login shell to ask", () => {
  assert.deepEqual(
    shellCandidates({
      platform: "win32",
      userShell: undefined,
      envShell: undefined,
      exists: () => true,
    }),
    [],
  );
});

/* ------------------------------------------------------------------ parseProbe */

void test("parseProbe: reads the PATH between the markers, ignoring banners around it", () => {
  assert.deepEqual(
    parseProbe(`Welcome back!\n\x1b[1mp10k\x1b[0m${M}/opt/homebrew/bin:/usr/bin\n${M}bye\n`, M),
    { path: "/opt/homebrew/bin:/usr/bin" },
  );
});

void test("parseProbe: output cut short before the closing marker, or an empty PATH, is no answer", () => {
  assert.equal(parseProbe("", M), null);
  assert.equal(parseProbe(`${M}/usr/bin`, M), null);
  assert.equal(parseProbe(`${M}\n${M}`, M), null);
});

/* ------------------------------------------------------------------ probeShell */

/** An executable file in `dir`; returns its path. */
const script = (dir: string, name: string, body: string): string => {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

/**
 * Whether `pid` still exists, a zombie included. Node reaps the shell it
 * spawned; a killed orphan grandchild lingers until init collects it.
 */
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * A stand-in shell: `rc` runs first (the startup files), then the command
 * purr passes after `-i -l -c`, just as zsh, bash and fish would.
 */
const fakeShell = (dir: string, rc: string): string =>
  script(dir, "fakesh", `${rc}\nshift 3\nexec /bin/sh -c "$1"`);

void test("probeShell: returns the PATH the shell's startup files set up", async (t) => {
  const dir = tmpDir(t, "purr-shellpath-");
  const shell = fakeShell(
    dir,
    `echo "Last login: today"\nPATH="/from/rc:/usr/bin:/bin"; export PATH`,
  );

  assert.deepEqual(await probeShell(shell, { timeoutMs: 5_000 }), {
    path: "/from/rc:/usr/bin:/bin",
  });
});

void test("probeShell: answers once the PATH is printed, even if the shell then lingers", async (t) => {
  const dir = tmpDir(t, "purr-shellpath-");
  const pidFile = join(dir, "shell.pid");
  // A logout hook that hangs: the answer is already in hand, so no timeout,
  // and the lingering shell is killed rather than left running.
  const shell = script(dir, "fakesh", `echo $$ > "${pidFile}"\nshift 3\n/bin/sh -c "$1"\nsleep 30`);

  const started = Date.now();
  assert.ok(await probeShell(shell, { timeoutMs: 10_000 }));
  assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started}ms`);

  const lingering = Number(readFileSync(pidFile, "utf8"));
  for (let i = 0; i < 40 && isAlive(lingering); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(isAlive(lingering), false, "the lingering shell outlived the answer");
});

void test("probeShell: a startup file that prompts reads end-of-input and the probe still answers", async (t) => {
  const dir = tmpDir(t, "purr-shellpath-");
  const shell = fakeShell(
    dir,
    `printf 'Update oh-my-zsh? [Y/n] '; read answer\nPATH="/prompted:$PATH"`,
  );

  const probe = await probeShell(shell, { timeoutMs: 5_000 });
  assert.ok(probe?.path.startsWith("/prompted:"), JSON.stringify(probe));
});

void test("probeShell: a shell that never finishes is killed with its children at the timeout", async (t) => {
  const dir = tmpDir(t, "purr-shellpath-");
  const pidFile = join(dir, "child.pid");
  // A background grandchild holds stdout open: killing only the shell would
  // leave the pipe open and the probe waiting on it.
  const shell = fakeShell(dir, `sleep 30 &\necho $! > "${pidFile}"\nwait`);

  const started = Date.now();
  assert.equal(await probeShell(shell, { timeoutMs: 300 }), null);
  assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started}ms`);

  const grandchild = Number(readFileSync(pidFile, "utf8"));
  for (let i = 0; i < 40 && isAlive(grandchild); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(isAlive(grandchild), false, "the backgrounded sleep outlived the probe");
});

void test("probeShell: a shell that hangs ends with the purr that asked it", async (t) => {
  const dir = tmpDir(t, "purr-shellpath-");
  const pidFile = join(dir, "shell.pid");
  const shell = fakeShell(dir, `echo $$ > "${pidFile}"\nsleep 30`);
  const module = new URL("../src/shellPath.ts", import.meta.url).href;
  const purr = `
    const { existsSync } = await import("node:fs");
    const { probeShell } = await import(${JSON.stringify(module)});
    void probeShell(${JSON.stringify(shell)}, { timeoutMs: 20_000 });
    setInterval(() => existsSync(${JSON.stringify(pidFile)}) && process.exit(0), 10);`;
  await promisify(execFile)(process.execPath, ["-e", purr]);
  const pid = Number(readFileSync(pidFile, "utf8"));
  for (let i = 0; i < 40 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(isAlive(pid), false);
});

void test("probeShell: a shell that cannot start is no answer, not a throw", async () => {
  assert.equal(await probeShell("/nonexistent/shell", { timeoutMs: 1_000 }), null);
});

void test("probeShell: real bash reads a login profile the way Terminal.app would", async (t) => {
  const home = tmpDir(t, "purr-shellpath-home-");
  writeFileSync(
    join(home, ".bash_profile"),
    `echo "profile banner"\nexport PATH="/from/profile:$PATH"\n`,
  );

  const probe = await probeShell("/bin/bash", {
    timeoutMs: 5_000,
    env: { HOME: home, PATH: "/usr/bin:/bin" },
  });
  assert.ok(probe?.path.startsWith("/from/profile:"), JSON.stringify(probe));
});

/* ---------------------------------------------------------------- resolveGhPath */

type Probes = Record<string, ShellProbe | null>;

/** `ghRuns` for a world where gh lives exactly in `ghDir`. */
const ghIn =
  (ghDir: string) =>
  (path: string): boolean =>
    path.split(":").includes(ghDir);

const resolve = (probes: Probes, ghDir: string, fallbackDirs: string[] = []) => {
  const asked: string[] = [];
  const result = resolveGhPath({
    currentPath: "/usr/bin:/bin",
    ghRuns: ghIn(ghDir),
    shells: Object.keys(probes),
    probe: async (shell) => {
      asked.push(shell);
      return probes[shell] ?? null;
    },
    fallbackDirs,
    delimiter: ":",
  });
  return result.then((r) => ({ ...r, asked }));
};

void test("resolveGhPath: gh already on the inherited PATH asks no shell", async () => {
  const r = await resolve({ "/bin/zsh": null }, "/usr/bin");
  assert.deepEqual(r, { found: true, path: "/usr/bin:/bin", via: "inherited PATH", asked: [] });
});

void test("resolveGhPath: the first shell that finds gh wins, its PATH ahead of the inherited one", async () => {
  const r = await resolve(
    {
      "/bin/zsh": { path: "/opt/homebrew/bin:/usr/bin" },
      "/bin/bash": { path: "/elsewhere" },
    },
    "/opt/homebrew/bin",
  );
  assert.deepEqual(r, {
    found: true,
    path: "/opt/homebrew/bin:/usr/bin:/bin",
    via: "/bin/zsh",
    asked: ["/bin/zsh"],
  });
});

void test("resolveGhPath: a shell whose PATH has no working gh, or that timed out, falls through", async () => {
  const r = await resolve(
    {
      "/bin/zsh": { path: "/usr/bin" },
      "/usr/local/bin/fish": null,
      "/bin/bash": { path: "/home/me/.local/bin:/usr/bin" },
    },
    "/home/me/.local/bin",
  );
  assert.equal(r.via, "/bin/bash");
  assert.deepEqual(r.asked, ["/bin/zsh", "/usr/local/bin/fish", "/bin/bash"]);
});

void test("resolveGhPath: no shell finds gh ⇒ the well-known folders, after the first shell's PATH", async () => {
  const r = await resolve({ "/bin/zsh": { path: "/from/zsh" } }, "/opt/homebrew/bin", [
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ]);
  assert.deepEqual(r, {
    found: true,
    path: "/from/zsh:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
    via: "well-known folders",
    asked: ["/bin/zsh"],
  });
});

void test("resolveGhPath: gh nowhere ⇒ not found, with the full PATH that was searched", async () => {
  const r = await resolve({ "/bin/zsh": null }, "/nowhere", ["/opt/homebrew/bin"]);
  assert.deepEqual(r, {
    found: false,
    path: "/usr/bin:/bin:/opt/homebrew/bin",
    via: null,
    asked: ["/bin/zsh"],
  });
});
