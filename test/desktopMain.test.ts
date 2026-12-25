// The desktop server entry, run for real with a fake `gh` on PATH; no
// network, no GitHub. It leaves its launch directory before it starts, and
// reports `ready` (plus `theme` when pinned) without exposing `gh` paths or
// tokens to the shell.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, parse } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { DESKTOP_MESSAGE_PREFIX } from "../src/desktopEnv.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("the desktop server leaves its launch directory before it starts", async (t) => {
  const repo = tmpDir(t, "purr-desktop-repo-");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: repo });

  const bin = tmpDir(t, "purr-desktop-bin-");
  const fakeGhLog = join(tmpDir(t, "purr-desktop-log-"), "gh.log");
  const ghScript = join(bin, "gh");
  writeFileSync(
    ghScript,
    `#!/bin/sh
pwd >> "$FAKE_GH_LOG"
case "$1" in --version) echo "gh version 2.99.0"; exit 0;; esac
exit 1
`,
    { mode: 0o755 },
  );

  const desktopMainPath = fileURLToPath(new URL("../src/desktopMain.ts", import.meta.url));
  const stateDir = tmpDir(t, "purr-desktop-state-");
  const cacheDir = tmpDir(t, "purr-desktop-cache-");

  const child = spawn(process.execPath, [desktopMainPath], {
    cwd: repo,
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      FAKE_GH_LOG: fakeGhLog,
      PURR_STATE_DIR: stateDir,
      PURR_CACHE_DIR: cacheDir,
      PURR_GC: "0",
    },
    stdio: "pipe",
  });

  t.after(() => {
    try {
      child.stdin.end();
    } catch {
      // already closed
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const port = await new Promise<number>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const settle = (): void => {
      clearTimeout(timer);
      child.off("exit", onExit);
      lines.close();
    };
    const fail = (why: string): void => {
      settle();
      reject(new Error(`${why}\nstderr:\n${stderr}`));
    };
    const onExit = (code: number | null, signal: string | null): void =>
      fail(`the server exited before it was ready (code ${code}, signal ${signal})`);
    const timer = setTimeout(() => fail("no ready message within 30s"), 30_000);
    child.on("exit", onExit);
    lines.on("line", (line) => {
      if (!line.startsWith(DESKTOP_MESSAGE_PREFIX)) return;
      const message: unknown = JSON.parse(line.slice(DESKTOP_MESSAGE_PREFIX.length));
      if (typeof message !== "object" || message === null || !("kind" in message)) {
        fail(`unrecognized message: ${line}`);
        return;
      }
      if (message.kind === "theme") return;
      if (message.kind === "ready" && "port" in message && typeof message.port === "number") {
        settle();
        resolve(message.port);
      } else {
        fail(`not a ready message: ${line}`);
      }
    });
  });

  const res = await fetch(`http://127.0.0.1:${port}/api/boot`);
  assert.equal(res.status, 200);
  const boot: unknown = await res.json();
  assert.ok(typeof boot === "object" && boot !== null && "currentRepo" in boot);
  // Only a sanity check: the fake gh fails `repo view` wherever it runs. The
  // working-directory assertion is the pwd log below.
  assert.equal(boot.currentRepo, null);

  assert.ok(existsSync(fakeGhLog), "fake gh log must exist");
  const logContent = readFileSync(fakeGhLog, "utf8").trim();
  assert.ok(logContent.length > 0, "fake gh log must be non-empty");

  const expectedRoot = parse(repo).root;
  for (const line of logContent.split("\n")) {
    assert.equal(line, expectedRoot, "no gh call runs in the launch directory");
  }
});

void test(
  "desktopMain reports ready and never sends a gh message",
  { skip: process.platform === "win32" },
  async (t) => {
    const bin = tmpDir(t, "purr-desktop-main-bin-");
    const fakeGh = join(bin, "gh");
    writeFileSync(fakeGh, "#!/bin/sh\necho 'gh version 0.0.0'\n");
    chmodSync(fakeGh, 0o755);
    const path = `${bin}${delimiter}${process.env.PATH ?? ""}`;

    const child = spawn(process.execPath, ["src/desktopMain.ts"], {
      env: {
        ...process.env,
        PATH: path,
        PURR_STATE_DIR: tmpDir(t, "purr-desktop-main-state-"),
        PURR_CACHE_DIR: tmpDir(t, "purr-desktop-main-cache-"),
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    t.after(() => child.kill());

    const messages: unknown[] = [];
    const childClosed = new Promise<void>((resolve) => {
      child.on("close", () => resolve());
    });
    const logged: string[] = [];
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.startsWith(DESKTOP_MESSAGE_PREFIX)) {
        logged.push(line);
        return;
      }
      messages.push(JSON.parse(line.slice(DESKTOP_MESSAGE_PREFIX.length)));
    });

    for (let i = 0; i < 50; i++) {
      if (messages.length >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(messages.length >= 1, "timed out waiting for ready message");

    // The shell going away (stdin EOF) is how the server is asked to stop.
    child.stdin.end();
    await childClosed;

    assert.equal(messages.length, 1);
    const ready = messages[0];
    const secret = String(Reflect.get(Object(ready), "page"));
    assert.match(secret, /^[\w-]{43}$/);
    assert.ok(logged.length > 0);
    assert.ok(!logged.join("\n").includes(secret), "the shell logs every other line");
    assert.ok(typeof ready === "object" && ready !== null);
    assert.equal(Reflect.get(ready, "kind"), "ready");
    const port: unknown = Reflect.get(ready, "port");
    assert.ok(typeof port === "number" && port > 0);
  },
);

void test(
  "desktop startup with no gh reaches ready and omits gh message",
  { skip: process.platform === "win32" },
  async (t) => {
    const emptyBin = tmpDir(t, "purr-desktop-no-gh-bin-");
    const child = spawn(process.execPath, ["src/desktopMain.ts"], {
      env: {
        ...process.env,
        PATH: emptyBin,
        SHELL: "/bin/sh",
        PURR_STATE_DIR: tmpDir(t, "purr-desktop-no-gh-state-"),
        PURR_CACHE_DIR: tmpDir(t, "purr-desktop-no-gh-cache-"),
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    t.after(() => child.kill());

    const messages: unknown[] = [];
    const childClosed = new Promise<void>((resolve) => {
      child.on("close", () => resolve());
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.startsWith(DESKTOP_MESSAGE_PREFIX)) return;
      messages.push(JSON.parse(line.slice(DESKTOP_MESSAGE_PREFIX.length)));
    });

    // Wait until ready message appears
    for (let i = 0; i < 50; i++) {
      if (messages.length > 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(messages.length >= 1, "timed out waiting for ready message");

    // Close stdin and wait for child process to completely exit and drain stdout
    child.stdin.end();
    await childClosed;

    assert.equal(messages.length, 1);
    const ready = messages[0];
    assert.ok(typeof ready === "object" && ready !== null);
    assert.equal(Reflect.get(ready, "kind"), "ready");
    const port: unknown = Reflect.get(ready, "port");
    assert.ok(typeof port === "number" && port > 0);
  },
);

void test(
  "desktopMain reports stored pinned theme before ready and live theme changes from ui-state",
  { skip: process.platform === "win32" },
  async (t) => {
    const emptyBin = tmpDir(t, "purr-desktop-theme-bin-");
    const stateDir = tmpDir(t, "purr-desktop-theme-state-");
    mkdirSync(join(stateDir, "ui"), { recursive: true });
    writeFileSync(
      join(stateDir, "ui", "ui-state.json"),
      JSON.stringify({
        version: 1,
        global: { theme: "dark" },
        prs: {},
        sessions: {},
        touched: {},
        sessionTouched: {},
      }),
    );

    const child = spawn(process.execPath, ["src/desktopMain.ts"], {
      env: {
        ...process.env,
        PATH: emptyBin,
        SHELL: "/bin/sh",
        PURR_STATE_DIR: stateDir,
        PURR_CACHE_DIR: tmpDir(t, "purr-desktop-theme-cache-"),
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    t.after(() => child.kill());

    const messages: unknown[] = [];
    const childClosed = new Promise<void>((resolve) => {
      child.on("close", () => resolve());
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.startsWith(DESKTOP_MESSAGE_PREFIX)) return;
      messages.push(JSON.parse(line.slice(DESKTOP_MESSAGE_PREFIX.length)));
    });

    for (let i = 0; i < 50; i++) {
      if (messages.length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(messages.length, 2, `expected theme + ready, got ${JSON.stringify(messages)}`);
    assert.deepEqual(messages[0], { kind: "theme", theme: "dark" });
    const ready = messages[1];
    assert.ok(typeof ready === "object" && ready !== null);
    assert.equal(Reflect.get(ready, "kind"), "ready");
    const port: unknown = Reflect.get(ready, "port");
    assert.ok(typeof port === "number" && port > 0);

    const origin = `http://127.0.0.1:${port}`;
    const res = await fetch(`${origin}/api/ui-state/global`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ theme: "light" }),
    });
    assert.equal(res.status, 200);

    for (let i = 0; i < 30; i++) {
      if (messages.length >= 3) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(messages[2], { kind: "theme", theme: "light" });

    child.stdin.end();
    await childClosed;
  },
);
