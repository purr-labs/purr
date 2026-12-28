// The one shutdown sequence the CLI and the desktop entry share
// (`createShutdown` in src/launch.ts), driven with fakes: no process, no timer.
// test/shutdown.test.ts covers it end to end through a real `purr`.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createShutdown, SHUTDOWN_GRACE_MS, stopDownloads } from "../src/launch.ts";

const setup = () => {
  const events: string[] = [];
  let onClose: (() => void) | undefined;
  let timer: { fn: () => void; ms: number; unref: boolean } | undefined;
  const server = {
    close: (cb: () => void) => {
      events.push("close");
      onClose = cb;
    },
    closeAllConnections: () => events.push("closeAllConnections"),
  };
  const shutdown = createShutdown(server, () => events.push("stop"), {
    exit: () => events.push("exit"),
    startTimer: (fn, ms) => {
      const entry = { fn, ms, unref: false };
      timer = entry;
      return {
        unref: () => {
          entry.unref = true;
        },
      };
    },
  });
  return { events, shutdown, server, fireClose: () => onClose?.(), timer: () => timer };
};

void test("stops the background jobs first, then closes the server and its connections", () => {
  const { events, shutdown } = setup();
  shutdown();
  assert.deepEqual(events, ["stop", "close", "closeAllConnections"]);
});

void test("arms an unref'd backstop of the grace period that stops jobs again, then exits", () => {
  const { events, shutdown, timer } = setup();
  shutdown();
  const armed = timer();
  assert.ok(armed);
  assert.equal(armed.ms, SHUTDOWN_GRACE_MS);
  assert.equal(armed.unref, true);
  events.length = 0;
  armed.fn();
  assert.deepEqual(events, ["stop", "exit"]);
});

void test("the server's close callback also stops jobs again, then exits", () => {
  const { events, shutdown, fireClose } = setup();
  shutdown();
  events.length = 0;
  fireClose();
  assert.deepEqual(events, ["stop", "exit"]);
});

void test("a second call does nothing", () => {
  const { events, shutdown } = setup();
  shutdown();
  events.length = 0;
  shutdown();
  assert.deepEqual(events, []);
});

void test("downloads that fail to stop keep neither the others going nor the shutdown from its end", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const stopped: string[] = [];
  stopDownloads([
    {
      host: "github.com",
      deepen: {
        stopAll: () => {
          throw new Error("no such process");
        },
      },
    },
    { host: "ghe.example", deepen: { stopAll: () => void stopped.push("ghe.example") } },
  ]);
  assert.deepEqual(stopped, ["ghe.example"]);
  assert.deepEqual(
    logged.mock.calls.map(({ arguments: [, host] }) => host),
    ["github.com"],
  );
});
