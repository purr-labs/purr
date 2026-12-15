import cp from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChromeClient, getFreePort } from "../.smoke/cdp.mjs";
import { bootFixture } from "./fixture.mjs";
import { runScenario } from "./perf.mjs";
import { SCENARIOS } from "./scenarios.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
);
export const repoRoot = cp
  .execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: scriptDir,
    env: cleanEnv,
  })
  .toString()
  .trim();
export const intendedRev = cp
  .execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    env: cleanEnv,
  })
  .toString()
  .trim();

export class OwnedResources {
  ownedDirs = new Set();
  ownedWorktrees = new Set();
  ownedProcesses = [];
  cleanupFailed = false;

  createTempDir(prefix) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    this.ownedDirs.add(d);
    return d;
  }

  createWorktree(prefix, rev = intendedRev) {
    const wtDir = path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}`);
    this.ownedDirs.add(wtDir);
    this.ownedWorktrees.add(wtDir);
    cp.execFileSync("git", ["worktree", "add", "-d", wtDir, rev], {
      cwd: repoRoot,
      env: cleanEnv,
      stdio: "pipe",
    });
    return wtDir;
  }

  registerProcess(stopFn) {
    this.ownedProcesses.push(stopFn);
  }

  async dispose() {
    for (const stopFn of this.ownedProcesses) {
      try {
        await stopFn();
      } catch (err) {
        console.error("Process stop failure:", err);
        this.cleanupFailed = true;
      }
    }

    for (const wtDir of this.ownedWorktrees) {
      try {
        cp.execFileSync("git", ["worktree", "unlock", wtDir], {
          cwd: repoRoot,
          env: cleanEnv,
          stdio: "ignore",
        });
      } catch {}
      try {
        cp.execFileSync("git", ["worktree", "remove", "--force", wtDir], {
          cwd: repoRoot,
          env: cleanEnv,
          stdio: "ignore",
        });
      } catch {}
      if (fs.existsSync(wtDir)) {
        try {
          fs.rmSync(wtDir, { recursive: true, force: true });
        } catch (err) {
          console.error("Failed to remove worktree directory:", wtDir, err);
          this.cleanupFailed = true;
        }
      }
    }

    try {
      cp.execFileSync("git", ["worktree", "prune", "--expire", "now"], {
        cwd: repoRoot,
        env: cleanEnv,
        stdio: "ignore",
      });
    } catch {}

    for (const d of this.ownedDirs) {
      if (fs.existsSync(d)) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch (err) {
          console.error("Failed to delete owned directory:", d, err);
          this.cleanupFailed = true;
        }
      }
    }

    try {
      const list = cp.execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: repoRoot,
        env: cleanEnv,
        text: true,
      });
      for (const wtDir of this.ownedWorktrees) {
        if (list.includes(wtDir)) {
          console.error("Leftover worktree registration:", wtDir);
          this.cleanupFailed = true;
        }
      }
    } catch (err) {
      console.error("Failed to check worktree registrations:", err);
      this.cleanupFailed = true;
    }

    return !this.cleanupFailed;
  }
}

const focusBase = SCENARIOS.find((s) => s.name === "request-focus");
const memoryBase = SCENARIOS.find((s) => s.name === "memory-tabs");
if (!focusBase || !memoryBase) {
  console.error("Required scenarios not found");
  process.exit(1);
}

const resources = new OwnedResources();
let failed = false;

try {
  const fixtureDir = resources.createTempDir("purr-controls-fixture-");
  const chromeDir = resources.createTempDir("purr-controls-chrome-");
  const server = await bootFixture({
    root: repoRoot,
    port: await getFreePort(),
    dir: fixtureDir,
  });
  resources.registerProcess(() => server.stop());

  const chrome = await ChromeClient.launch(chromeDir, {
    extraArgs: ["--enable-precise-memory-info"],
  });
  resources.registerProcess(() => chrome.close());

  // Control 1: unmeasured-row-render
  {
    let injected = false;
    const scenario = {
      ...focusBase,
      run: (ctx) =>
        focusBase.run({
          ...ctx,
          evaluate: async (expression) => {
            if (
              !injected &&
              !expression.includes("const focusChecks") &&
              expression.includes("let unwantedRenders = 0")
            ) {
              const injectedVal = await ctx.evaluate(`(() => {
                const el = document.querySelector('[data-panel-id="' + window.__P1 + '"] [data-right-key="RIGHT:52"]');
                if (!el) throw new Error("Element not found: line 52");
                if (el) el.click();
                return "row:" + window.__P1 + ":src/engine/engine.ts:RIGHT:52";
              })()`);
              if (/^row:panel-\d+:src\/engine\/engine\.ts:RIGHT:52$/.test(injectedVal)) {
                injected = true;
              }
            }
            return ctx.evaluate(expression);
          },
        }),
    };

    let errorCaught = null;
    try {
      await runScenario(chrome, server.url, scenario, { heap: false });
    } catch (err) {
      errorCaught = err;
    }

    if (!injected) {
      console.error("Assertion failed: unmeasured-row-render was not injected!");
      failed = true;
    } else if (!errorCaught) {
      console.error("Assertion failed: unmeasured-row-render scenario unexpectedly passed!");
      failed = true;
    } else {
      const errorMsg =
        errorCaught instanceof Error ? errorCaught.message : JSON.stringify(errorCaught);
      if (!errorMsg.includes("Unwanted renders on focus/reconnect: 1")) {
        console.error("Assertion failed: unexpected error for unmeasured-row-render:", errorMsg);
        failed = true;
      } else {
        console.log(
          JSON.stringify({
            mutation: "unmeasured-row-render",
            injected: true,
            passed: false,
            expectedFailureCaught: true,
          }),
        );
      }
    }
  }

  // Control 2: forbidden-real-route via isolated mutated worktree
  {
    const wtDir = resources.createWorktree("purr-focus-wt");
    const sessionTsPath = path.join(wtDir, "web/src/queries/session.ts");
    let code = fs.readFileSync(sessionTsPath, "utf-8");
    code = code.replace(
      'route: "GET session",',
      'route: "GET session",\nrefetchOnWindowFocus: "always",',
    );
    fs.writeFileSync(sessionTsPath, code);

    const buildEnv = {
      ...cleanEnv,
      PATH: `${wtDir}/node_modules/.bin:${process.env.HOME}/.bun/bin:${process.env.PATH}`,
    };
    cp.execFileSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: wtDir,
      env: buildEnv,
      stdio: "pipe",
    });
    cp.execFileSync("bun", ["run", "build:web:perf"], {
      cwd: wtDir,
      env: buildEnv,
      stdio: "pipe",
    });

    const wtFixDir = resources.createTempDir("purr-wt-fix-");
    const wtServer = await bootFixture({
      root: wtDir,
      port: await getFreePort(),
      dir: wtFixDir,
    });
    resources.registerProcess(() => wtServer.stop());

    let errorCaught = null;
    try {
      await runScenario(chrome, wtServer.url, focusBase, { heap: false });
    } catch (err) {
      errorCaught = err;
    }

    if (!errorCaught) {
      console.error("Assertion failed: forbidden-real-route scenario unexpectedly passed!");
      failed = true;
    } else {
      const errorMsg =
        errorCaught instanceof Error ? errorCaught.message : JSON.stringify(errorCaught);
      if (!errorMsg.includes("Unwanted requests on focus/reconnect")) {
        console.error("Assertion failed: unexpected error for forbidden-real-route:", errorMsg);
        failed = true;
      } else {
        console.log(
          JSON.stringify({
            mutation: "forbidden-real-route",
            injected: true,
            passed: false,
            expectedFailureCaught: true,
          }),
        );
      }
    }
  }

  // Control 3: background-tab-fetch
  {
    let injected = false;
    const scenario = {
      ...memoryBase,
      run: (ctx) =>
        memoryBase.run({
          ...ctx,
          evaluate: async (expr) => {
            if (
              !injected &&
              expr.includes('location.hash = "#pr=github%3Agithub.com%3Aocto%2Fsmoke%23101"')
            ) {
              injected = true;
              expr = expr.replace(
                'location.hash = "#pr=github%3Agithub.com%3Aocto%2Fsmoke%23101"',
                'location.hash = "#pr=github%3Agithub.com%3Aocto%2Fsmoke%23107"; await wait(500); location.hash = "#pr=github%3Agithub.com%3Aocto%2Fsmoke%23101"',
              );
            }
            return ctx.evaluate(expr);
          },
        }),
    };

    let errorCaught = null;
    try {
      await runScenario(chrome, server.url, scenario, { heap: false });
    } catch (err) {
      errorCaught = err;
    }

    if (!injected) {
      console.error("Assertion failed: background-tab-fetch was not injected!");
      failed = true;
    } else if (!errorCaught) {
      console.error("Assertion failed: background-tab-fetch scenario unexpectedly passed!");
      failed = true;
    } else {
      const errorMsg =
        errorCaught instanceof Error ? errorCaught.message : JSON.stringify(errorCaught);
      if (!errorMsg.includes("Background tabs received requests")) {
        console.error("Assertion failed: unexpected error for background-tab-fetch:", errorMsg);
        failed = true;
      } else {
        console.log(
          JSON.stringify({
            mutation: "background-tab-fetch",
            injected: true,
            passed: false,
            expectedFailureCaught: true,
          }),
        );
      }
    }
  }
} finally {
  const ok = await resources.dispose();
  if (!ok) {
    failed = true;
  }
}

if (failed) {
  process.exit(1);
}
