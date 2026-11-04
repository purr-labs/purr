import { strict as assert } from "node:assert";
import { test } from "node:test";

// @ts-expect-error — a plain .mjs module without types
import { runScenario } from "../perf/perf.mjs";

// A scenario with its own `run` gets the checkout being measured, so a
// `--base` comparison boots the base revision's fixture, not HEAD's.
void test("runScenario passes the measured checkout root to the scenario", async () => {
  const chrome = {
    createTarget: async () => ({ targetId: "t", sessionId: "s" }),
    send: async () => ({}),
  };
  const seen: string[] = [];
  const scenario = {
    name: "probe",
    run: async ({ root }: { root: string }) => {
      seen.push(root);
      return {};
    },
  };
  await runScenario(chrome, "http://127.0.0.1:1/", scenario, {
    heap: false,
    root: "/checkout/base",
  });
  await runScenario(chrome, "http://127.0.0.1:1/", scenario, {
    heap: false,
    root: "/checkout/head",
  });
  assert.deepEqual(seen, ["/checkout/base", "/checkout/head"]);
});
