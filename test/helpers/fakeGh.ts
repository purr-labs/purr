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
import {
  createFakeGhEngine,
  type FakeGh as FakeGhBase,
  type FakeGhOptions,
  type RecordedCall,
} from "./fakeGhEngine.ts";

export interface FakeSubprocessGh extends FakeGhBase {
  dir: string;
}

export type FakeGh = FakeGhBase;
export type { RecordedCall, FakeGhOptions };

const renderShScript = (dir: string, sock: string, fallbackPath?: string): string => `#!/bin/sh
${
  fallbackPath
    ? `if [ "$PURR_FAKE_GH_FORCE_FALLBACK" = "1" ]; then
  exec ${JSON.stringify(fallbackPath)} "$@"
fi
`
    : ""
}call_dir="$(mktemp -d ${JSON.stringify(dir)}/c.XXXXXX)" || exit 1
curl_pid=""
trap 'rc=$?; [ -n "$curl_pid" ] && kill $curl_pid 2>/dev/null; : > "$call_dir/done" 2>/dev/null || :; exit $rc' EXIT HUP INT QUIT TERM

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
curl -q -sS --fail --max-time 120 --unix-socket ${JSON.stringify(sock)} --data-binary "@$req" -o "$status_file" "http://fake-gh/call/$call_name" &
curl_pid=$!
curl_exit=0
wait $curl_pid || curl_exit=$?
curl_pid=""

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
  # Bounded, and gone with the call dir, so an orphaned client exits.
  waited=0
  while [ ! -f "$call_dir/unpause" ]; do
    [ -d "$call_dir" ] || exit 1
    waited=$((waited+1))
    [ "$waited" -lt 12000 ] || break
    sleep 0.005 2>/dev/null || sleep 1
  done
fi

cat "$call_dir/stdout" >&1 || exit 1
cat "$call_dir/stderr" >&2 || exit 1

: > "$call_dir/done"
exit "$status"
`;

/** The fallback client: a JS script the current runtime runs when the sh client cannot reach the socket. */
const renderScriptClient = (dir: string, sock: string): string => `#!${process.execPath}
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
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => {
    try { fs.writeFileSync(doneFile, ""); } catch {}
    process.exit(1);
  });
}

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

// A test that guards the deadline names a file here; the client writes how
// long it ran before giving up, so the test needs no wall clock of its own.
const startedAt = performance.now();
const failTransport = () => {
  clearDeadline();
  if (process.env.FAKE_GH_GAVE_UP_AFTER_FILE) {
    try {
      fs.writeFileSync(
        process.env.FAKE_GH_GAVE_UP_AFTER_FILE,
        String(Math.round(performance.now() - startedAt)),
      );
    } catch {}
  }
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
        // Bounded, and gone with the call dir: a test that never unpauses
        // (or a run that was killed) must not leave this process spinning.
        for (let i = 0; i < 12000 && !fs.existsSync(path.join(callDir, "unpause")); i++) {
          if (!fs.existsSync(callDir)) process.exit(1);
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

const probeTransport = async (): Promise<"sh" | "script"> => {
  if (process.env.PURR_FAKE_GH_FORCE_FALLBACK === "1") {
    return "script";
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
    return "script";
  } catch {
    return "script";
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

export const fakeGhTransport: "sh" | "script" = await probeTransport();

/**
 * Installs a fake `gh` first on PATH that forwards calls over a unix socket
 * to the in-process server; uninstalled after the test.
 */
export const installFakeGh = (
  t: TestContext,
  { defaultDeny = false }: FakeGhOptions = {},
): FakeSubprocessGh => {
  const makeTemp = mkdtempSync;
  const baseDir = existsSync("/tmp") ? "/tmp" : tmpdir();
  const dir = makeTemp(join(baseDir, "p-gh-"));
  chmodSync(dir, 0o700);

  const sock = join(dir, "gh.sock");

  const engine = createFakeGhEngine({ defaultDeny });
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
          const rawStdin = hasStdin ? bodyBuffer.subarray(offset) : undefined;

          const { status, stdout, stderr } = await engine.execute(args, rawStdin);

          writeFileSync(join(callDir, "stdout"), stdout);
          writeFileSync(join(callDir, "stderr"), stderr);
          res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
          res.end(`${status}\n`);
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

  const fallbackScript = renderScriptClient(dir, sock);
  const fallbackPath = join(dir, "gh_script");
  writeFileSync(fallbackPath, fallbackScript, { mode: 0o755 });

  const script =
    fakeGhTransport === "sh" ? renderShScript(dir, sock, fallbackPath) : fallbackScript;
  writeFileSync(join(dir, "gh"), script, { mode: 0o755 });

  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${previousPath ?? ""}`;

  t.after(async () => {
    server.close();
    engine.dispose();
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

  return {
    dir,
    recorded: engine.recorded,
    calls: engine.calls,
    respond: engine.respond,
    respondWhen: engine.respondWhen,
    respondAlways: engine.respondAlways,
    respondWhenGated: engine.respondWhenGated,
    reset: engine.reset,
    idle: async (timeoutMs = 5_000): Promise<void> => {
      const start = Date.now();
      await engine.idle(timeoutMs);
      const elapsed = Date.now() - start;
      const remaining = Math.max(0, timeoutMs - elapsed);
      const deadline = Date.now() + remaining;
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
