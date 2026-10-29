import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDir } from "./helpers/tmp.ts";
import { createOutbound } from "../src/dependencies/fetch.ts";
import { createTtlCache } from "../src/dependencies/cache.ts";
import { createDisposerScope } from "../src/cache.ts";

const testScope = createDisposerScope();

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

void test("outbound: ok, 404, 5xx negative-cached 60 s, fresh bypass, user agent", async () => {
  let now = 0;
  const seen: { url: string; ua: string | null }[] = [];
  const answers: Response[] = [
    json(200, { a: 1 }),
    json(404, {}),
    json(503, {}),
    json(200, { b: 2 }),
  ];
  const out = createOutbound({
    now: () => now,
    scope: testScope,
    fetch: async (url, init) => {
      seen.push({ url, ua: new Headers(init?.headers).get("user-agent") });
      return answers.shift()!;
    },
  });
  assert.deepEqual(await out.json("https://x/a"), { kind: "ok", value: { a: 1 } });
  assert.deepEqual(await out.json("https://x/b"), { kind: "not-found" });
  assert.deepEqual(await out.json("https://x/c"), { kind: "unavailable" });
  assert.deepEqual(await out.json("https://x/c"), { kind: "unavailable" }); // negative cache, no call
  assert.equal(seen.length, 3);
  now = 61_000;
  assert.deepEqual(await out.json("https://x/c"), { kind: "ok", value: { b: 2 } });
  assert.match(seen[0]!.ua ?? "", /^purr\/\d+\.\d+\.\d+/);
});

void test("outbound: 429 honours Retry-After, capped at 600 s", async () => {
  let now = 0;
  let calls = 0;
  const out = createOutbound({
    now: () => now,
    scope: testScope,
    fetch: async () => (calls++, json(429, {}, { "retry-after": "3600" })),
  });
  await out.json("https://x/r");
  now = 599_000;
  await out.json("https://x/r");
  assert.equal(calls, 1);
  now = 601_000;
  await out.json("https://x/r");
  assert.equal(calls, 2);
});

void test("outbound: timeout is unavailable; at most maxInFlight concurrent", async () => {
  const slow = createOutbound({
    now: () => 0,
    timeoutMs: 20,
    scope: testScope,
    fetch: (_u, init) =>
      new Promise((_r, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      ),
  });
  assert.deepEqual(await slow.json("https://x/t"), { kind: "unavailable" });
  let inFlight = 0;
  let peak = 0;
  const capped = createOutbound({
    now: () => 0,
    maxInFlight: 2,
    scope: testScope,
    fetch: async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return json(200, {});
    },
  });
  await Promise.all(Array.from({ length: 7 }, (_, i) => capped.json(`https://x/${i}`)));
  assert.equal(peak, 2);
});

void test("ttl cache: shares in-flight loads, honours TTL, persists to disk, never caches unavailable", async (t) => {
  const dir = tmpDir(t, "purr-pkg-cache-");
  let now = 0;
  let loads = 0;
  const load = async () => (loads++, { kind: "ok" as const, value: loads });
  const cache = createTtlCache({ now: () => now, dir, scope: testScope });
  const [a, b] = await Promise.all([cache.get("k", 1000, load), cache.get("k", 1000, load)]);
  assert.deepEqual([a, b, loads], [{ kind: "ok", value: 1 }, { kind: "ok", value: 1 }, 1]);
  const reopened = createTtlCache({ now: () => now, dir, scope: testScope });
  assert.deepEqual(await reopened.get("k", 1000, load), { kind: "ok", value: 1 });
  now = 1001;
  assert.deepEqual(await reopened.get("k", 1000, load), { kind: "ok", value: 2 });
  let u = 0;
  const unavailable = async () => (u++, { kind: "unavailable" as const });
  await cache.get("u", 1000, unavailable);
  await cache.get("u", 1000, unavailable);
  assert.equal(u, 2);
});

void test("ttl cache: memory bound evicts least recently used entry", async () => {
  let loads = 0;
  const load = async () => (loads++, { kind: "ok" as const, value: loads });
  const cache = createTtlCache({ now: () => 0, dir: null, maxEntries: 3, scope: testScope });

  // Load keys 1, 2, 3
  await cache.get("k1", 1000, load);
  await cache.get("k2", 1000, load);
  await cache.get("k3", 1000, load);
  assert.equal(loads, 3);

  // Access k1 so k2 becomes least recently used
  await cache.get("k1", 1000, load);
  assert.equal(loads, 3);

  // Load 4th key k4 -> should evict k2 (LRU)
  await cache.get("k4", 1000, load);
  assert.equal(loads, 4);

  // k1 and k3 are still cached:
  await cache.get("k1", 1000, load);
  await cache.get("k3", 1000, load);
  assert.equal(loads, 4);

  // k2 was evicted: its next get loads again!
  await cache.get("k2", 1000, load);
  assert.equal(loads, 5);
});

void test("outbound: queued requests are not timed out by their wait for a slot", async () => {
  const out = createOutbound({
    now: () => 0,
    timeoutMs: 50,
    maxInFlight: 1,
    scope: testScope,
    fetch: async () => {
      await new Promise((r) => setTimeout(r, 30));
      return json(200, { ok: true });
    },
  });
  // Three requests at 30 ms each through one slot take ~90 ms in total; each one alone is under 50 ms.
  const results = await Promise.all([
    out.json("https://x/1"),
    out.json("https://x/2"),
    out.json("https://x/3"),
  ]);
  assert.deepEqual(
    results.map((r) => r.kind),
    ["ok", "ok", "ok"],
  );
});

void test("outbound: a body that never finishes is a timeout (unavailable)", async () => {
  const out = createOutbound({
    now: () => 0,
    timeoutMs: 30,
    scope: testScope,
    fetch: async (_u, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  assert.deepEqual(await out.json("https://x/slow-body"), { kind: "unavailable" });
});
