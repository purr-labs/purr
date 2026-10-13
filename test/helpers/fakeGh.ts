// In-process fake `gh` for node:test: answers calls over a unix socket
// from the test process and replays answers byte for byte.
//
// Callers that fire several gh calls concurrently (e.g. `Promise.all`, as
// `reviewPayload` does) spawn multiple fake-gh processes at once, and there is
// no guarantee about which one's process the OS schedules first — so plain
// call-order (FIFO) queuing cannot reliably pin a specific response to a
// specific logical query. `respondWhen` answers by content instead: it matches a
// substring against the invocation's GraphQL query text — or, for a call that has
// none, against its argv — so each concurrent call gets the response for what it
// actually asked, regardless of scheduling order.
//
// `respond` (plain FIFO) still exists for the common case of one gh call per
// test, where order is trivially deterministic.

import type { TestContext } from "node:test";
import { writeFileSync, chmodSync, existsSync, rmSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";

export interface RecordedCall {
  args: string[];
  /** The stdin body, captured only for `--input -` calls (JSON GraphQL bodies). */
  stdin?: string;
}

export interface FakeGh {
  /** Every gh invocation so far, as raw argv arrays. */
  calls: () => string[][];
  /** Every gh invocation with its captured stdin (for `--input -` calls). */
  recorded: () => RecordedCall[];
  /**
   * Queues stdout payloads, consumed FIFO by calls that don't match any
   * `respondWhen` rule. `"!error"` fails the call with a generic stderr;
   * `"!error:<stderr>"` fails it with that exact stderr (e.g. a network
   * shape for connectivity-classifier tests); `"!partial:<body>"` answers
   * `<body>` on stdout AND exits non-zero with gh's own
   * `gh: <first errors[].message>` line — which is exactly what real gh does
   * for a GraphQL 200 carrying both `data` and per-alias `errors[]` (verified
   * live against a 50-alias document; see `github.pullRequestIdentities`).
   * Fine for one gh call per test; concurrent calls should use `respondWhen`
   * instead, since FIFO order across concurrently-spawned processes is not
   * deterministic.
   */
  respond: (...payloads: string[]) => void;
  /**
   * Answers only calls whose content contains `match`: the GraphQL query text (from
   * `-f query=...` or the `--input -` stdin body) for a GraphQL call, and the joined
   * ARGV for everything else — so a REST call can be named too, which is what makes
   * it possible to exercise a REST write under `defaultDeny` at all.
   *
   * Rules are tried in the order registered and each is consumed at most once —
   * register one per expected concurrent call.
   */
  respondWhen: (match: string, payload: string) => void;
  /**
   * Like `respondWhen`, but repeats indefinitely without being consumed.
   * Matching calls always receive this payload (latest-registered repeat rule wins),
   * unless overridden by a matching one-time `respondWhen` rule.
   */
  respondAlways: (match: string, payload: string) => void;
  /**
   * `respondWhen`, but the matching call holds its answer until `release()`:
   * the process signals `reached()` once it has matched, then waits. Lets a
   * test act while a caller is awaiting that exact call. Teardown releases
   * held calls with payload so a failing test never leaves a child waiting.
   */
  respondWhenGated: (
    match: string,
    payload: string,
  ) => { reached: () => Promise<void>; release: () => void };
  idle: (timeoutMs?: number) => Promise<void>;
}

export interface FakeGhOptions {
  /**
   * Refuses (exit 1), for a test that means to exercise READS only:
   *
   *   1. any call no `respondWhen` rule and no queued FIFO payload answers;
   *   2. any GraphQL body containing `mutation` that no `respondWhen` rule
   *      matched — the FIFO queue does NOT satisfy this one;
   *   3. any REST WRITE that no rule matched — `gh api --method POST|PATCH|PUT|
   *      DELETE`, and the implicit-POST form `gh api <endpoint> -f x=y` (gh
   *      switches to POST as soon as a field is supplied, with no `--method` to
   *      grep for).
   */
  defaultDeny?: boolean;
}

class Gate {
  private reached = false;
  private released = false;
  private readonly reachedWaiters: (() => void)[] = [];
  private readonly releaseWaiters: (() => void)[] = [];

  signalReached(): void {
    this.reached = true;
    for (const waiter of this.reachedWaiters) waiter();
    this.reachedWaiters.length = 0;
  }

  release(): void {
    this.released = true;
    for (const waiter of this.releaseWaiters) waiter();
    this.releaseWaiters.length = 0;
  }

  async waitForReached(deadline: number, matchName: string): Promise<void> {
    if (this.reached) return;
    return new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (this.reached) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`no gh call matched gated rule "${matchName}"`));
        }
      }, 5);
      this.reachedWaiters.push(() => {
        clearInterval(timer);
        resolve();
      });
    });
  }

  async waitForRelease(): Promise<void> {
    if (this.released) return;
    return new Promise<void>((resolve) => {
      this.releaseWaiters.push(resolve);
    });
  }
}

const renderShScript = (dir: string, sock: string, fallbackPath?: string): string => `#!/bin/sh
${
  fallbackPath
    ? `if [ "$PURR_FAKE_GH_FORCE_FALLBACK" = "1" ]; then
  exec ${JSON.stringify(fallbackPath)} "$@"
fi
`
    : ""
}call_dir="$(mktemp -d ${JSON.stringify(dir)}/c.XXXXXX)" || exit 1
trap 'rc=$?; : > "$call_dir/done" 2>/dev/null || :; exit $rc' EXIT

req="$call_dir/req"
status_file="$call_dir/status"

printf '%d\\0' "$#" > "$req" || exit 1
has_input_dash=0
prev=""
for a in "$@"; do
  printf '%s\\0' "$a" >> "$req" || exit 1
  if [ "$prev" = "--input" ] && [ "$a" = "-" ]; then
    has_input_dash=1
  fi
  prev="$a"
done
if [ "$has_input_dash" -eq 1 ]; then
  cat >> "$req" || exit 1
fi

call_name="\${call_dir##*/}"
curl_exit=0
curl -q -sS --fail --max-time 120 --unix-socket ${JSON.stringify(sock)} --data-binary "@$req" -o "$status_file" "http://fake-gh/call/$call_name" || curl_exit=$?

if [ "$curl_exit" -ne 0 ] || [ ! -f "$status_file" ]; then
  printf 'fake gh: transport failure\\n' >&2
  exit 1
fi

status="$(cat "$status_file")"
case "$status" in
  ''|*[!0-9]*)
    printf 'fake gh: transport failure\\n' >&2
    exit 1
    ;;
  *)
    if [ "$status" -gt 255 ]; then
      printf 'fake gh: transport failure\\n' >&2
      exit 1
    fi
    ;;
esac

if [ -n "$FAKE_GH_PAUSE_BEFORE_CAT" ]; then
  : > "$call_dir/status_received"
  while [ ! -f "$call_dir/unpause" ]; do
    sleep 0.005 2>/dev/null || sleep 1
  done
fi

cat "$call_dir/stdout" >&1 || exit 1
cat "$call_dir/stderr" >&2 || exit 1

: > "$call_dir/done"
exit "$status"
`;

const renderNodeScript = (dir: string, sock: string): string => `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const fakeDir = ${JSON.stringify(dir)};
const sock = ${JSON.stringify(sock)};

const mk = fs.mkdtempSync;
let callDir;
try {
  callDir = mk(path.join(fakeDir, "c."));
} catch {
  process.exit(1);
}
const doneFile = path.join(callDir, "done");
process.on("exit", () => {
  try { fs.writeFileSync(doneFile, ""); } catch {}
});

const reqFile = path.join(callDir, "req");
const statusFile = path.join(callDir, "status");
const args = process.argv.slice(2);

const parts = [Buffer.from(String(args.length) + "\\0", "utf8")];
let hasInputDash = false;
let prev = "";
for (const a of args) {
  parts.push(Buffer.from(a + "\\0", "utf8"));
  if (prev === "--input" && a === "-") hasInputDash = true;
  prev = a;
}
if (hasInputDash) {
  try {
    parts.push(fs.readFileSync(0));
  } catch {
    process.exit(1);
  }
}
const reqBody = Buffer.concat(parts);
try {
  fs.writeFileSync(reqFile, reqBody);
} catch {
  process.exit(1);
}

const fallbackTimeoutMs = Number(process.env.FAKE_GH_FALLBACK_TIMEOUT_MS) || 120000;
let totalTimer;
const clearDeadline = () => {
  if (totalTimer) clearTimeout(totalTimer);
};

const failTransport = () => {
  clearDeadline();
  process.stderr.write("fake gh: transport failure\\n");
  process.exit(1);
};

const callName = path.basename(callDir);
const req = http.request(
  {
    socketPath: sock,
    path: "/call/" + callName,
    method: "POST",
    headers: {
      "Content-Length": reqBody.length,
    },
  },
  (res) => {
    if (res.statusCode !== 200) failTransport();
    let ended = false;
    res.on("error", failTransport);
    res.on("aborted", failTransport);
    res.on("close", () => {
      if (!ended || !res.complete) failTransport();
    });

    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => {
      ended = true;
      clearDeadline();
      const body = Buffer.concat(chunks);
      const contentLength = res.headers["content-length"];
      if (contentLength !== undefined && body.length !== Number.parseInt(contentLength, 10)) {
        failTransport();
      }
      if (!res.complete) {
        failTransport();
      }

      const statusText = body.toString("utf8").trim();
      fs.writeFileSync(statusFile, statusText + "\\n");
      const status = Number.parseInt(statusText, 10);
      if (!/^\\d+$/.test(statusText) || Number.isNaN(status) || status < 0 || status > 255) {
        failTransport();
      }
      if (process.env.FAKE_GH_PAUSE_BEFORE_CAT) {
        fs.writeFileSync(path.join(callDir, "status_received"), "");
        while (!fs.existsSync(path.join(callDir, "unpause"))) {
          const pause = new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(pause, 0, 0, 5);
        }
      }
      const writeAll = (fd, buffer) => {
        let offset = 0;
        while (offset < buffer.length) {
          offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
        }
      };
      try {
        const out = fs.readFileSync(path.join(callDir, "stdout"));
        writeAll(1, out);
      } catch {
        process.exit(1);
      }
      try {
        const err = fs.readFileSync(path.join(callDir, "stderr"));
        writeAll(2, err);
      } catch {
        process.exit(1);
      }
      try { fs.writeFileSync(doneFile, ""); } catch {}
      process.exit(status);
    });
  },
);

totalTimer = setTimeout(() => {
  req.destroy();
  failTransport();
}, fallbackTimeoutMs);
totalTimer.unref();

req.on("error", failTransport);
req.end(reqBody);
`;

const probeTransport = async (): Promise<"sh" | "node"> => {
  if (process.env.PURR_FAKE_GH_FORCE_FALLBACK === "1") {
    return "node";
  }
  const makeTemp = mkdtempSync;
  let probeDir: string | undefined;
  let server: Server | undefined;
  try {
    const base = existsSync("/tmp") ? "/tmp" : tmpdir();
    probeDir = makeTemp(join(base, "p-probe-"));
    chmodSync(probeDir, 0o700);
    const sock = join(probeDir, "probe.sock");

    server = createServer((req, res) => {
      try {
        const callName = decodeURIComponent(req.url?.slice("/call/".length) ?? "");
        const callDir = join(probeDir!, callName);
        writeFileSync(join(callDir, "stdout"), "probe-ok\n");
        writeFileSync(join(callDir, "stderr"), "");
        res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
        res.end("0\n");
      } catch {
        res.writeHead(500, { Connection: "close" });
        res.end();
      }
    });

    await new Promise<void>((resolve, reject) => {
      server!.on("error", reject);
      server!.listen(sock, () => resolve());
    });

    const script = renderShScript(probeDir, sock);
    const scriptPath = join(probeDir, "probe_gh");
    writeFileSync(scriptPath, script, { mode: 0o755 });

    const child = spawn(scriptPath, ["probe-arg"], {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    const stdoutChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {}
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.stdin?.destroy();
        } catch {}
        child.unref();
        reject(new Error("probe timed out"));
      }, 5_000);
      timer.unref();
    });

    const exitPromise = new Promise<{ code: number | null }>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        resolve({ code });
      });
    });

    const { code } = await Promise.race([exitPromise, timeout]);
    const stdout = Buffer.concat(stdoutChunks).toString("utf8");

    if (code === 0 && stdout === "probe-ok\n") {
      return "sh";
    }
    return "node";
  } catch {
    return "node";
  } finally {
    if (server) {
      server.close();
    }
    if (probeDir) {
      try {
        rmSync(probeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  }
};

export const fakeGhTransport: "sh" | "node" = await probeTransport();

/**
 * Installs a fake `gh` first on PATH that forwards calls over a unix socket
 * to the in-process server; uninstalled after the test.
 */
export const installFakeGh = (
  t: TestContext,
  { defaultDeny = false }: FakeGhOptions = {},
): FakeGh => {
  const makeTemp = mkdtempSync;
  const baseDir = existsSync("/tmp") ? "/tmp" : tmpdir();
  const dir = makeTemp(join(baseDir, "p-gh-"));
  chmodSync(dir, 0o700);

  const sock = join(dir, "gh.sock");

  const queue: string[] = [];
  interface RuleEntry {
    match: string;
    payload: string;
    gate?: Gate;
    repeat?: boolean;
    claimed?: boolean;
  }
  const allRules: RuleEntry[] = [];
  const allGates: Gate[] = [];
  const recordedCalls: RecordedCall[] = [];
  let callCounter = 0;
  const acceptedCallDirs = new Set<string>();

  const server = createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.startsWith("/call/")) {
      res.writeHead(404, { Connection: "close" });
      res.end();
      return;
    }
    const callName = decodeURIComponent(req.url.slice("/call/".length));
    const callDir = callName.startsWith("/") ? callName : join(dir, callName);
    acceptedCallDirs.add(callDir);

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        try {
          const bodyBuffer = Buffer.concat(chunks);
          const firstNul = bodyBuffer.indexOf(0);
          if (firstNul === -1) {
            res.writeHead(400, { Connection: "close" });
            res.end();
            return;
          }

          const argCount = Number.parseInt(bodyBuffer.subarray(0, firstNul).toString("utf8"), 10);
          const args: string[] = [];
          let offset = firstNul + 1;
          for (let i = 0; i < argCount; i++) {
            const nextNul = bodyBuffer.indexOf(0, offset);
            if (nextNul === -1) {
              res.writeHead(400, { Connection: "close" });
              res.end();
              return;
            }
            args.push(bodyBuffer.subarray(offset, nextNul).toString("utf8"));
            offset = nextNul + 1;
          }

          const inputAt = args.indexOf("--input");
          const hasStdin = inputAt >= 0 && args[inputAt + 1] === "-";
          const stdin = hasStdin ? bodyBuffer.subarray(offset).toString("utf8") : undefined;

          // Indexing: Every call takes the next index when it arrives (after its stdin)
          const callIndex = callCounter++;
          recordedCalls.push(stdin === undefined ? { args } : { args, stdin });

          const queryArg = args.find((a) => typeof a === "string" && a.startsWith("query="));
          let queryText = queryArg ? queryArg.slice("query=".length) : undefined;
          if (queryText === undefined && stdin !== undefined) {
            try {
              queryText = JSON.parse(stdin).query;
            } catch {
              // stdin wasn't the expected {query, variables} shape; fall through to FIFO.
            }
          }

          let next: string | undefined;
          let matched = false;
          let matchedGate: Gate | undefined;
          const matchTarget = queryText !== undefined ? queryText : args.join(" ");

          // 1. One-shot rules oldest-first, each claimed once
          for (let i = 0; i < allRules.length; i++) {
            const rule = allRules[i]!;
            if (rule.repeat) continue;
            if (!matchTarget.includes(rule.match)) continue;
            if (rule.claimed) continue;
            rule.claimed = true;
            next = rule.payload;
            matched = true;
            matchedGate = rule.gate;
            break;
          }

          // 2. Repeat rules newest-first
          if (!matched) {
            for (let i = allRules.length - 1; i >= 0; i--) {
              const rule = allRules[i]!;
              if (!rule.repeat) continue;
              if (!matchTarget.includes(rule.match)) continue;
              next = rule.payload;
              matched = true;
              break;
            }
          }

          // 3. Queue[callIndex]
          if (!matched) {
            next = queue[callIndex];
          }

          let status = 0;
          let stdoutData = Buffer.alloc(0);
          let stderrData = Buffer.alloc(0);

          const finishAndSend = async (): Promise<void> => {
            if (matchedGate) {
              matchedGate.signalReached();
              await matchedGate.waitForRelease();
            }
            writeFileSync(join(callDir, "stdout"), stdoutData);
            writeFileSync(join(callDir, "stderr"), stderrData);
            res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
            res.end(`${status}\n`);
          };

          // 4. defaultDeny
          if (defaultDeny) {
            const body = [queryText, stdin].filter((text) => typeof text === "string").join("\n");
            if (/mutation/.test(body) && !matched) {
              status = 1;
              stderrData = Buffer.from(
                "fake gh (default-deny): refused an unregistered mutation body",
              );
              await finishAndSend();
              return;
            }
            const isGraphql = args.includes("graphql");
            const explicitWrite = args.some((a, i) =>
              a === "--method" || a === "-X"
                ? /^(POST|PATCH|PUT|DELETE)$/i.test(args[i + 1] ?? "")
                : false,
            );
            const implicitWrite =
              !isGraphql &&
              args.some((a) => a === "-f" || a === "-F" || a === "--field" || a === "--raw-field");
            if (args[0] === "api" && (explicitWrite || implicitWrite) && !matched) {
              status = 1;
              stderrData = Buffer.from(
                "fake gh (default-deny): refused an unregistered REST write: " + args.join(" "),
              );
              await finishAndSend();
              return;
            }
            if (next === undefined) {
              status = 1;
              stderrData = Buffer.from("fake gh (default-deny): no rule for: " + args.join(" "));
              await finishAndSend();
              return;
            }
          }

          // 5. Payload forms
          if (typeof next === "string" && next.startsWith("!partial:")) {
            const body = next.slice("!partial:".length);
            stdoutData = Buffer.from(body, "utf8");
            let message = "gh: request failed";
            try {
              const first = JSON.parse(body).errors?.[0]?.message;
              if (first) message = "gh: " + first;
            } catch {
              // generic stands
            }
            stderrData = Buffer.from(message, "utf8");
            status = 1;
          } else if (typeof next === "string" && next.startsWith("!error")) {
            const errText = next.startsWith("!error:")
              ? next.slice("!error:".length)
              : "gh: kaboom";
            stderrData = Buffer.from(errText, "utf8");
            status = 1;
          } else {
            stdoutData = Buffer.from(next ?? "{}", "utf8");
            status = 0;
          }

          await finishAndSend();
        } catch {
          res.writeHead(500, { Connection: "close" });
          res.end();
        }
      })();
    });
  });

  const activeSockets = new Set<Socket>();
  server.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
  });

  let inFlightRequests = 0;
  server.on("request", (_req, res) => {
    inFlightRequests++;
    let done = false;
    const onDone = (): void => {
      if (!done) {
        done = true;
        inFlightRequests--;
      }
    };
    res.on("finish", onDone);
    res.on("close", onDone);
  });

  server.listen(sock);

  const fallbackScript = renderNodeScript(dir, sock);
  const fallbackPath = join(dir, "gh_node");
  writeFileSync(fallbackPath, fallbackScript, { mode: 0o755 });

  const script =
    fakeGhTransport === "sh" ? renderShScript(dir, sock, fallbackPath) : fallbackScript;
  writeFileSync(join(dir, "gh"), script, { mode: 0o755 });

  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${previousPath ?? ""}`;

  t.after(async () => {
    server.close();
    for (const gate of allGates) {
      gate.release();
    }
    const timeoutBound = Number(process.env.PURR_FAKE_GH_TEARDOWN_TIMEOUT_MS) || 10_000;
    const deadline = Date.now() + timeoutBound;
    while (Date.now() < deadline) {
      let allDone = inFlightRequests === 0;
      if (allDone) {
        for (const callDir of acceptedCallDirs) {
          if (!existsSync(join(callDir, "done"))) {
            allDone = false;
            break;
          }
        }
      }
      if (allDone && activeSockets.size === 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const missing: string[] = [];
    for (const callDir of acceptedCallDirs) {
      if (!existsSync(join(callDir, "done"))) {
        missing.push(callDir);
      }
    }
    const stragglers = inFlightRequests + activeSockets.size;

    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    for (const socket of activeSockets) {
      socket.destroy();
    }
    activeSockets.clear();

    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
    process.env.PATH = previousPath;

    if (missing.length > 0 || stragglers > 0) {
      throw new Error(
        `fake gh: timed out waiting for ${missing.length + stragglers} client(s)/connection(s) to finish: ${missing.join(", ")}`,
      );
    }
  });

  const recorded = (): RecordedCall[] =>
    recordedCalls.map((call) => ({
      args: [...call.args],
      ...(call.stdin !== undefined ? { stdin: call.stdin } : {}),
    }));

  return {
    recorded,
    calls: () => recorded().map((call) => call.args),
    respond: (...payloads: string[]): void => {
      queue.push(...payloads);
    },
    respondWhen: (match: string, payload: string): void => {
      allRules.push({ match, payload });
    },
    respondAlways: (match: string, payload: string): void => {
      allRules.push({ match, payload, repeat: true });
    },
    respondWhenGated: (
      match: string,
      payload: string,
    ): { reached: () => Promise<void>; release: () => void } => {
      const gate = new Gate();
      allGates.push(gate);
      allRules.push({ match, payload, gate });
      return {
        reached: async (): Promise<void> => {
          const deadline = Date.now() + 10_000;
          await gate.waitForReached(deadline, match);
        },
        release: (): void => {
          gate.release();
        },
      };
    },
    idle: async (timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (!existsSync(dir)) return;
        let allDone = true;
        for (const callDir of acceptedCallDirs) {
          if (!existsSync(join(callDir, "done"))) {
            allDone = false;
            break;
          }
        }
        if (allDone) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("Timed out waiting for fake gh to be idle");
    },
  };
};
