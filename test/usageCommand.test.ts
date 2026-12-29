// `purr telemetry` and the one heartbeat call site in bin/purr.ts.
//
// The exit-latency test here is the only one that can prove the promise in
// spec §2.4: a mocked fetch cannot tell you what a real process does when the
// endpoint is a black hole. Everything else about the module is unit-tested
// in test/usage.test.ts.
import { afterEach, describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

import { withEnv } from "./helpers/env.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { heldAccount, launched, ownDirectories } from "./helpers/launchedWeb.ts";
import { eventually } from "./helpers/multiAccountServer.ts";
import { processTmpDir } from "./helpers/tmp.ts";

import { githubServer, slotOf } from "../src/hostSource.ts";
import { slotsOf } from "../src/server.ts";
import {
  DISCLOSURE_VERSION,
  accountIdentities,
  accountsIdentities,
  disarmHeartbeat,
  formatTelemetryStatus,
  heartbeat,
  recordDisclosure,
  updateUsage,
} from "../src/usage.ts";

const dirs: string[] = [];
const scratch = (): string => {
  // processTmpDir, not mkdtempSync: test/helpers/tmp.ts is the single owner
  // of scratch-directory policy, and a repo convention test enforces it.
  const dir = processTmpDir("purr-usage-cmd-");
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** State for someone already disclosed and opted in, so a run actually sends. */
const seedDisclosed = (dir: string): void =>
  writeFileSync(
    join(dir, "usage.json"),
    JSON.stringify({
      version: 1,
      installId: randomUUID(),
      optOut: false,
      noticeVersion: DISCLOSURE_VERSION,
      lastAttemptAt: null,
    }),
  );

void describe("formatTelemetryStatus", () => {
  // `env` is always explicit: the test runner sets CI, and inheriting it
  // would make every one of these report "disabled" for the wrong reason.
  void test("a clean install reports NOT sending, because nobody has accepted yet", () => {
    // "enabled" would be untrue: with no accepted disclosure the heartbeat
    // refuses to send, and the status line must describe what will happen.
    const status = formatTelemetryStatus({ PURR_STATE_DIR: scratch() });
    assert.ok(status.includes("status: disabled"));
    assert.ok(status.includes("nobody has accepted the notice"));
  });

  void test("reports enabled once the disclosure has been accepted", async () => {
    const dir = scratch();
    await recordDisclosure("cli", { PURR_STATE_DIR: dir }, true);
    assert.ok(formatTelemetryStatus({ PURR_STATE_DIR: dir }).includes("status: enabled"));
  });

  void test("names WHICH switch turned it off, not just that it is off", () => {
    const dir = scratch();
    assert.ok(
      formatTelemetryStatus({ PURR_STATE_DIR: dir, DO_NOT_TRACK: "1" }).includes(
        "off because DO_NOT_TRACK is set",
      ),
    );
    assert.ok(
      formatTelemetryStatus({ PURR_STATE_DIR: dir, PURR_TELEMETRY: "0" }).includes(
        "off because PURR_TELEMETRY=0 is set",
      ),
    );
    assert.ok(
      formatTelemetryStatus({ PURR_STATE_DIR: dir, CI: "" }).includes("off because CI is set"),
    );
  });

  void test("distinguishes an explicit opt-out from an environment one", () => {
    const dir = scratch();
    writeFileSync(
      join(dir, "usage.json"),
      JSON.stringify({
        version: 1,
        installId: randomUUID(),
        optOut: true,
        noticeVersion: DISCLOSURE_VERSION,
      }),
    );
    assert.ok(
      formatTelemetryStatus({ PURR_STATE_DIR: dir }).includes("off because you turned it off"),
    );
  });

  void test("labels the timestamp an attempt, never a send", () => {
    // lastAttemptAt is stamped BEFORE the request, so calling it "last sent"
    // would be a lie in the one view whose whole job is to be checkable.
    const status = formatTelemetryStatus({ PURR_STATE_DIR: scratch() });
    assert.ok(status.includes("last attempted:"));
    assert.ok(!status.includes("last sent"));
  });

  void test("shows the prospective payload and nothing outside the report fields", () => {
    const status = formatTelemetryStatus({ PURR_STATE_DIR: scratch() });
    for (const field of ["installId", "identities", "provider", "host", "handle", "company"]) {
      assert.ok(status.includes(`"${field}"`));
    }
    for (const field of ["version", "os", "arch"]) assert.ok(status.includes(`"${field}"`));
    for (const forbidden of ["repo", "path", "branch", "token", "email"]) {
      assert.ok(!status.includes(`"${forbidden}"`));
    }
  });
});

const settingsWith = (dir: string, logins: string[]): void =>
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({
      mode: "auto",
      activeUserId: "1",
      identities: logins.map((login, i) => ({
        userId: String(i + 1),
        login,
        source: "token",
        confirmed: true,
        addedAt: "2026-10-01T00:00:00.000Z",
      })),
    }),
  );

void describe("purr telemetry lists the stored identities", () => {
  void test("purr telemetry lists the stored identities of the selected host", () => {
    const dir = scratch();
    settingsWith(dir, ["octocat", "hubot"]);
    const status = formatTelemetryStatus({ PURR_STATE_DIR: dir });
    const payload = JSON.parse(status.slice(status.indexOf("{")));
    assert.deepEqual(
      payload.identities.map((entry: { handle: string | null }) => entry.handle),
      ["octocat", "hubot"],
    );
  });

  void test("... and writes nothing", () => {
    const dir = scratch();
    settingsWith(dir, ["octocat"]);
    const before = readdirSync(dir).toSorted();
    const settingsBefore = readFileSync(join(dir, "settings.json"), "utf8");
    formatTelemetryStatus({ PURR_STATE_DIR: dir });
    assert.deepEqual(readdirSync(dir).toSorted(), before);
    assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), settingsBefore);

    const empty = scratch();
    formatTelemetryStatus({ PURR_STATE_DIR: empty });
    assert.deepEqual(readdirSync(empty), []);
  });
});

void describe("the CLI call site", () => {
  void test("`purr telemetry` outside a clone still works", async () => {
    // The handler sits before the insideRepo() guard on purpose: someone who
    // wants telemetry off must not have to find a git clone first.
    const dir = scratch();
    const cwd = processTmpDir("purr-not-a-repo-");
    dirs.push(cwd);
    const child = spawn(process.execPath, [join(process.cwd(), "bin/purr.ts"), "telemetry"], {
      cwd,
      env: { ...process.env, PURR_STATE_DIR: dir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("close", resolve);
    });
    assert.equal(exitCode, 0);
    assert.ok(stdout.includes("status:"));
  });

  void test(
    "a stalled endpoint does not delay exit beyond the budget",
    { timeout: 20000 },
    async () => {
      // A raw TCP listener that accepts and never speaks: the TLS handshake
      // never completes, so the request hangs exactly as a black-holed
      // endpoint would -- and no certificate has to exist for that to be true,
      // which keeps purr's https-only rule intact with no loopback exemption.
      let reached = false;
      const sockets = new Set<net.Socket>();
      const server = net.createServer((socket) => {
        reached = true;
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      const port = addr.port;
      const dir = scratch();
      seedDisclosed(dir);

      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) env[key] = value;
      }
      // The runner sets CI; inheriting it would make this pass by sending nothing.
      delete env.CI;
      delete env.DO_NOT_TRACK;
      delete env.PURR_TELEMETRY;
      env.PURR_STATE_DIR = dir;
      env.PURR_USAGE_ENDPOINT = `https://127.0.0.1:${port}/ping`;
      // `purr telemetry` never signs in, so it sends nothing; `gc` does sign
      // in, and signed out (a gh with no token) still reports, with login null.
      const binDir = join(dir, "bin");
      mkdirSync(binDir);
      writeFileSync(join(binDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      env.PATH = `${binDir}:${env.PATH ?? ""}`;

      const started = Date.now();
      const child = spawn(
        process.execPath,
        [join(process.cwd(), "bin/purr.ts"), "gc", "--dry-run"],
        {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const exitCode = await new Promise<number | null>((resolve) => {
        child.on("close", resolve);
      });
      const elapsed = Date.now() - started;
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });

      assert.equal(exitCode, 0);
      // Without this the test passes when nothing was sent at all, which is the
      // regression most likely to be introduced later.
      assert.equal(reached, true);
      // Measured: ~2130ms against a black hole (2000ms budget + process start),
      // vs ~130ms with no endpoint. 3000 catches a regression to unbounded
      // without being flaky on a loaded machine.
      assert.ok(elapsed < 3000);
    },
  );
});

void describe("the long-lived surfaces", () => {
  void test("launchWeb arms the usage timer, so desktop sessions are counted", () => {
    // The hole this closes: scripts/build-desktop-sidecar.ts bundles
    // src/desktopMain.ts as the server and bin/purr.ts separately as
    // cli.mjs, so a CLI-only call site counted no desktop users at all --
    // and desktop is most of the usage. Both long-lived surfaces come
    // through launchWeb, so the timer is armed there, once.
    const source = readFileSync("src/launch.ts", "utf8");
    assert.ok(source.includes("scheduleHeartbeat"));
    // And a sign-in or account switch reports the new identity at once.
    assert.ok(source.includes("reportOnAccountChange(accounts)"));
  });

  /**
   * Counts the usage reports sent from now on, each as the identities it names, with someone who
   * accepted the notice and never sent one.
   */
  const reportsOf = (t: TestContext): unknown[] => {
    const stateDirectory = ownDirectories(t);
    mkdirSync(stateDirectory, { recursive: true });
    seedDisclosed(stateDirectory);
    withEnv(t, {
      CI: undefined,
      DO_NOT_TRACK: undefined,
      PURR_TELEMETRY: undefined,
      PURR_USAGE_ENDPOINT: "https://usage.example/ping",
    });
    t.after(disarmHeartbeat);
    const sent: unknown[] = [];
    t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
      assert.equal(url, "https://usage.example/ping");
      assert.ok(typeof init?.body === "string");
      const body: unknown = JSON.parse(init.body);
      assert.ok(typeof body === "object" && body !== null && "identities" in body);
      sent.push(body.identities);
      return new Response(null, { status: 204 });
    });
    return sent;
  };
  const PATIENCE_MS = 20_000;
  const reported = (sent: unknown[], count: number): Promise<void> =>
    eventually(() => sent.length >= count, `${count} reports`, PATIENCE_MS);

  void test("a launch reports once its window can open, once, and again on a switch", async (t) => {
    const sent = reportsOf(t);
    const gh = fakeGitHub(t);
    const { opened, reportUsage } = await launched(t, {
      servers: [githubServer("github.com", () => gh)],
    });
    await opened;
    const first = accountIdentities(gh.account);
    // The report the command ends with finds that one made.
    await reportUsage();
    await reported(sent, 1);
    assert.deepEqual(sent, [first]);

    await gh.account.switchUser("gho_hubot", { id: "U_hubot", login: "hubot" });
    await reported(sent, 2);
    await reportUsage();
    assert.deepEqual(sent, [first, accountIdentities(gh.account)]);
  });

  void test("two servers are named in one report, however late the second", async (t) => {
    const sent = reportsOf(t);
    const late = heldAccount();
    const dotcom = fakeGitHub(t);
    const ghe = fakeGitHub(t, { ...late.options, host: "ghe.example.com" });
    const { opened, reportUsage } = await launched(t, {
      servers: [
        githubServer("github.com", () => dotcom),
        githubServer("ghe.example.com", () => ghe),
      ],
    });
    await opened;
    const reporting = reportUsage();
    // Behind the lock a report is claimed under: one begun by now would be on record.
    const claims: (string | null)[] = [];
    await updateUsage((state) => {
      claims.push(state.lastAttemptAt);
      return { verdict: "read" };
    });
    assert.deepEqual(claims, [null], "nothing is reported before the second is read");
    late.settle();
    await reporting;
    await reported(sent, 1);
    assert.deepEqual(sent, [accountsIdentities([dotcom.account, ghe.account])]);
  });

  void test("a server tried again is reported once it is ready, and followed from then on", async (t) => {
    t.mock.method(console, "error", () => {});
    const sent = reportsOf(t);
    const dotcom = fakeGitHub(t);
    const ghe = fakeGitHub(t, { host: "ghe.example.com" });
    let tries = 0;
    const { server, reportUsage } = await launched(t, {
      servers: [
        githubServer("github.com", () => dotcom),
        githubServer("ghe.example.com", () => {
          tries += 1;
          if (tries === 1) throw new Error("settings unreadable");
          return ghe;
        }),
      ],
    });
    await reportUsage();
    await reported(sent, 1);
    slotsOf(server)?.retry("ghe.example.com");
    await reported(sent, 2);
    await reportUsage();
    assert.deepEqual(sent, [
      accountIdentities(dotcom.account),
      accountsIdentities([dotcom.account, ghe.account]),
    ]);
    // Each account is heard once, github.com's as well after the other one came.
    await dotcom.account.switchUser("gho_hubot", { id: "U_hubot", login: "hubot" });
    await reported(sent, 3);
    await reportUsage();
    assert.deepEqual(sent.slice(2), [accountsIdentities([dotcom.account, ghe.account])]);
  });

  void test("a launch that fails reports nothing", async (t) => {
    const sent = reportsOf(t);
    const gh = fakeGitHub(t);
    const { opened, stopBackground } = await launched(t, {
      servers: [
        slotOf({
          github: gh.github,
          connectivity: gh.connectivity,
          account: gh.account,
          openFn: () => {
            throw new Error("no such pull request");
          },
        }),
      ],
      asked: { target: "octo/smoke#1" },
    });
    await assert.rejects(opened, /no such pull request/);
    stopBackground();
    await gh.account.switchUser("gho_hubot", { id: "U_hubot", login: "hubot" });
    assert.equal(await heartbeat({ identities: () => accountIdentities(gh.account) }), "sent");
    assert.deepEqual(sent, [accountIdentities(gh.account)], "only the one made here");
  });
});

const runWriteOptOut = async (dir: string): Promise<void> => {
  const script = readFileSync("install/install.sh", "utf8").replace(/\nmain "\$@"\n/, "\n");
  const probe = join(dir, "probe.sh");
  writeFileSync(probe, `${script}\nwrite_opt_out\n`);
  const child = spawn("sh", [probe], {
    env: { ...process.env, PURR_STATE_DIR: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exitCode = await new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });
  assert.equal(exitCode, 0);
};

void describe("install.sh --no-telemetry", () => {
  // The state path is implemented twice -- once in src/usage.ts and once in
  // install/install.sh -- so these assert the two agree. A drift here is
  // silent: the installer writes a file purr never reads, and someone who
  // asked for telemetry off gets it on.

  void test("writes a file purr reads as opted out", async () => {
    const dir = scratch();
    await runWriteOptOut(dir);
    const raw = readFileSync(join(dir, "usage.json"), "utf8");
    const state = JSON.parse(raw);
    assert.equal(state.version, 1);
    assert.equal(state.optOut, true);
    assert.equal(state.lastAttemptAt, null);
    assert.ok(formatTelemetryStatus({ PURR_STATE_DIR: dir }).includes("disabled"));
  });

  void test("leaves noticeVersion at 0, so `telemetry on` still shows the notice", async () => {
    // Stamping the current disclosure at install time would record an
    // acknowledgement nobody saw, and `telemetry on` would then start
    // sending with no notice ever displayed.
    const dir = scratch();
    await runWriteOptOut(dir);
    const raw = readFileSync(join(dir, "usage.json"), "utf8");
    const state = JSON.parse(raw);
    assert.equal(state.noticeVersion, 0);
    assert.ok(0 < DISCLOSURE_VERSION);
  });

  void test("writes no install ID: purr mints one only at the first send", async () => {
    const dir = scratch();
    await runWriteOptOut(dir);
    const state = JSON.parse(readFileSync(join(dir, "usage.json"), "utf8"));
    assert.equal(state.installId, null);
  });
});
