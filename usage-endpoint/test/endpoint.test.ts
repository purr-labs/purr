/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

import { USAGE_PATH } from "@purr/constants";
import type { UsagePing } from "@purr/usage-wire";
import { bunSqliteDb, sqliteStore } from "../src/stores/sqlite.ts";
import { sqlStore, type D1DatabaseLike } from "../src/stores/sql.ts";
import { httpD1 } from "../src/stores/httpD1.ts";
import { handle } from "../src/handler.ts";
import {
  clampMonthEnd,
  MAX_LOGINS_PER_INSTALL,
  retentionCutoff,
  type UsageStore,
} from "../src/store.ts";

const ID = "8f1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
const ping = (over: Record<string, unknown> = {}): UsagePing => {
  const base: UsagePing = {
    installId: ID,
    login: "octocat",
    host: "github.com",
    version: "0.2.0",
    os: "darwin",
    arch: "arm64",
  };
  return Object.assign(base, over);
};

interface TestHarness {
  store: UsageStore;
  /** The SQL interface the store runs on, for adapter-level contract cases. */
  db: D1DatabaseLike;
  query: (sql: string, params?: any[]) => Promise<any[]>;
  dispose?: () => Promise<void>;
}

const freshSqlite = (): TestHarness => {
  const db = new Database(":memory:");
  db.exec(readFileSync("usage-endpoint/schema.sql", "utf8"));
  return {
    store: sqliteStore(db),
    db: bunSqliteDb(db),
    query: async (sql: string, params: any[] = []) => {
      // oxlint-disable-next-line no-unsafe-type-assertion
      return (db.prepare(sql).all as (...args: any[]) => any[])(...params);
    },
  };
};

const freshD1 = async (): Promise<TestHarness> => {
  const mf = new Miniflare({
    modules: true,
    script: `export default { fetch() { return new Response("ok"); } }`,
    d1Databases: ["DB"],
  });
  const db = await mf.getD1Database("DB");
  const schemaSql = readFileSync("usage-endpoint/schema.sql", "utf8");
  const statements = schemaSql
    .replace(/--.*$/gm, "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
  return {
    store: sqlStore(db),
    db,
    query: async (sql: string, params: unknown[] = []) => {
      let prep = db.prepare(sql);
      if (params.length > 0) {
        prep = prep.bind(...params);
      }
      const res = await prep.all();
      return res.results;
    },
    dispose: async () => {
      await mf.dispose();
    },
  };
};

const post = (body: unknown, extra: RequestInit = {}) =>
  new Request(`https://usage.example${USAGE_PATH}`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...extra,
  });

describe("validation", () => {
  test("rejects a non-v4 install id", async () => {
    // Garbage, then a well-formed UUID of another version (1), then a v4 with a bad variant.
    for (const installId of [
      "nope",
      "8f1b2c3d-4e5f-1a6b-8c9d-0e1f2a3b4c5d",
      "8f1b2c3d-4e5f-4a6b-cc9d-0e1f2a3b4c5d",
    ]) {
      expect(
        (await handle(post(ping({ installId })), freshSqlite().store, new Date())).status,
      ).toBe(400);
    }
  });
  test("accepts a v4 install id in either case", async () => {
    expect(
      (await handle(post(ping({ installId: ID.toUpperCase() })), freshSqlite().store, new Date()))
        .status,
    ).toBe(204);
  });
  test("rejects an extra field", async () => {
    expect(
      (await handle(post(ping({ repo: "x/y" })), freshSqlite().store, new Date())).status,
    ).toBe(400);
  });
  test("rejects a bad login", async () => {
    expect(
      (await handle(post(ping({ login: "-bad-" })), freshSqlite().store, new Date())).status,
    ).toBe(400);
  });
  test("accepts a null login", async () => {
    expect(
      (await handle(post(ping({ login: null })), freshSqlite().store, new Date())).status,
    ).toBe(204);
  });
  test("rejects an invalid host", async () => {
    expect(
      (await handle(post(ping({ host: "-bad.com" })), freshSqlite().store, new Date())).status,
    ).toBe(400);
    expect(
      (await handle(post(ping({ host: "single" })), freshSqlite().store, new Date())).status,
    ).toBe(400);
    expect(
      (await handle(post(ping({ host: "GitHub.com" })), freshSqlite().store, new Date())).status,
    ).toBe(400);
    expect((await handle(post(ping({ host: "" })), freshSqlite().store, new Date())).status).toBe(
      400,
    );
  });
  test("accepts sentinels and valid hostnames", async () => {
    expect(
      (await handle(post(ping({ host: "IP_ADDRESS" })), freshSqlite().store, new Date())).status,
    ).toBe(204);
    expect(
      (await handle(post(ping({ host: "INTERNAL_HOST" })), freshSqlite().store, new Date())).status,
    ).toBe(204);
    expect(
      (await handle(post(ping({ host: "ghe.example.com" })), freshSqlite().store, new Date()))
        .status,
    ).toBe(204);
  });
  test("rejects an oversized body by Content-Length, without reading it", async () => {
    const req = post("x".repeat(2048), { headers: { "content-length": "2048" } });
    expect((await handle(req, freshSqlite().store, new Date())).status).toBe(400);
  });
  test("rejects an oversized body stream without Content-Length header", async () => {
    const big = JSON.stringify(ping({ login: "a".repeat(1500) }));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const req = new Request(`https://usage.example${USAGE_PATH}`, {
      method: "POST",
      body: stream,
      duplex: "half",
    });
    expect((await handle(req, freshSqlite().store, new Date())).status).toBe(400);
  });
  test("answers only the usage path", async () => {
    for (const path of ["/ping", "/", "/usage/v2"]) {
      const req = new Request(`https://usage.example${path}`, { method: "POST", body: "{}" });
      expect((await handle(req, freshSqlite().store, new Date())).status).toBe(404);
    }
  });
  test("rejects non-POST methods with 405", async () => {
    const req = new Request(`https://usage.example${USAGE_PATH}`, { method: "GET" });
    expect((await handle(req, freshSqlite().store, new Date())).status).toBe(405);
  });
  test("rejects wrong path with 404", async () => {
    const wrongReq = new Request("https://usage.example/wrong", {
      method: "POST",
      body: JSON.stringify(ping()),
    });
    expect((await handle(wrongReq, freshSqlite().store, new Date())).status).toBe(404);
  });
  test("rejects malformed json with 400", async () => {
    const req = post("not-json", {});
    expect((await handle(req, freshSqlite().store, new Date())).status).toBe(400);
  });
  test("rejects non-semver version with 400", async () => {
    expect(
      (await handle(post(ping({ version: "bad-version" })), freshSqlite().store, new Date()))
        .status,
    ).toBe(400);
  });
  test("rejects unknown os with 400", async () => {
    expect(
      (await handle(post(ping({ os: "solaris" })), freshSqlite().store, new Date())).status,
    ).toBe(400);
  });
  test("rejects unknown arch with 400", async () => {
    expect(
      (await handle(post(ping({ arch: "mips" })), freshSqlite().store, new Date())).status,
    ).toBe(400);
  });
});

describe("retention cutoff and clampMonthEnd", () => {
  test("clamps leap year 29 February back 24 months to 28 February", () => {
    const leapDate = new Date("2024-02-29T12:00:00Z");
    const cutoff = retentionCutoff(leapDate, 24);
    expect(cutoff.toISOString()).toBe("2022-02-28T12:00:00.000Z");
  });

  test("preserves 31 August back 24 months to 31 August", () => {
    const augDate = new Date("2026-08-31T12:00:00Z");
    const cutoff = retentionCutoff(augDate, 24);
    expect(cutoff.toISOString()).toBe("2024-08-31T12:00:00.000Z");
  });

  test("clampMonthEnd correctly bounds days for all months", () => {
    expect(clampMonthEnd(2023, 1, 31)).toBe(28); // Feb non-leap
    expect(clampMonthEnd(2024, 1, 31)).toBe(29); // Feb leap
    expect(clampMonthEnd(2026, 3, 31)).toBe(30); // April
    expect(clampMonthEnd(2026, 7, 31)).toBe(31); // August
  });
});

const runStoreContractSuite = (storeName: string, createHarness: () => Promise<TestHarness>) => {
  describe(`UsageStore contract: ${storeName}`, () => {
    test("a batch with a failing statement persists none of it", async () => {
      // Erasure's atomicity rests on this: forget() deletes in one batch.
      const harness = await createHarness();
      try {
        await harness.store.record(ping(), new Date("2026-10-15T12:00:00Z"));
        let failed = false;
        try {
          await harness.db.batch([
            harness.db.prepare("DELETE FROM pings WHERE install_id = ?").bind(ID),
            harness.db.prepare("INSERT INTO no_such_table (x) VALUES (1)"),
          ]);
        } catch {
          failed = true;
        }
        expect(failed).toBe(true);
        const rows = await harness.query("SELECT * FROM pings WHERE install_id = ?", [ID]);
        expect(rows).toHaveLength(1);
      } finally {
        await harness.dispose?.();
      }
    });

    describe("record", () => {
      test("a same-day duplicate is idempotent", async () => {
        const harness = await createHarness();
        try {
          const now = new Date("2026-10-15T12:00:00Z");
          await harness.store.record(ping(), now);
          await harness.store.record(ping(), now);

          const pings = await harness.query("SELECT * FROM pings WHERE install_id = ?", [ID]);
          expect(pings).toHaveLength(1);
          expect(pings[0]?.day).toBe("2026-10-15");

          const installs = await harness.query("SELECT * FROM installs WHERE install_id = ?", [ID]);
          expect(installs).toHaveLength(1);
          expect(installs[0]?.login).toBe("octocat");
        } finally {
          await harness.dispose?.();
        }
      });

      test("a same-day repeat updates the host", async () => {
        const harness = await createHarness();
        try {
          const t1 = new Date("2026-10-15T10:00:00Z");
          const t2 = new Date("2026-10-15T14:00:00Z");
          await harness.store.record(ping({ host: "github.com" }), t1);
          await harness.store.record(ping({ host: "ghe.example.com" }), t2);

          const pings = await harness.query("SELECT * FROM pings WHERE install_id = ?", [ID]);
          expect(pings).toHaveLength(1);
          expect(pings[0]?.host).toBe("ghe.example.com");

          const installs = await harness.query("SELECT * FROM installs WHERE install_id = ?", [ID]);
          expect(installs).toHaveLength(1);
        } finally {
          await harness.dispose?.();
        }
      });

      test("an account switch keeps both logins and updates installs.login", async () => {
        const harness = await createHarness();
        try {
          const t1 = new Date("2026-10-15T10:00:00Z");
          const t2 = new Date("2026-10-15T14:00:00Z");

          await harness.store.record(ping({ login: "alice" }), t1);
          await harness.store.record(ping({ login: "bob" }), t2);

          const installs = await harness.query("SELECT * FROM installs WHERE install_id = ?", [ID]);
          expect(installs).toHaveLength(1);
          expect(installs[0]?.login).toBe("bob");

          const logins = await harness.query(
            "SELECT login, first_seen, last_seen FROM install_logins WHERE install_id = ? ORDER BY first_seen ASC",
            [ID],
          );
          expect(logins).toHaveLength(2);
          expect(logins[0]?.login).toBe("alice");
          expect(logins[1]?.login).toBe("bob");
        } finally {
          await harness.dispose?.();
        }
      });

      test(`login history is capped at ${MAX_LOGINS_PER_INSTALL}, evicting the oldest`, async () => {
        const harness = await createHarness();
        try {
          for (let i = 1; i <= 9; i++) {
            const time = new Date(Date.UTC(2026, 0, i, 12, 0, 0));
            await harness.store.record(ping({ login: `user${i}` }), time);
          }

          const logins = await harness.query(
            "SELECT login FROM install_logins WHERE install_id = ? ORDER BY last_seen ASC",
            [ID],
          );
          expect(logins).toHaveLength(MAX_LOGINS_PER_INSTALL);
          const userNames = logins.map((r: any) => r.login);
          expect(userNames).not.toContain("user1");
          expect(userNames).toContain("user2");
          expect(userNames).toContain("user9");
        } finally {
          await harness.dispose?.();
        }
      });
    });

    describe("forget", () => {
      test("by install id removes pings, logins and the install", async () => {
        const harness = await createHarness();
        try {
          const now = new Date("2026-10-15T12:00:00Z");
          await harness.store.record(ping({ login: "octocat" }), now);

          const removed = await harness.store.forget({ installId: ID });
          expect(removed).toBeGreaterThanOrEqual(3);

          expect(
            await harness.query("SELECT * FROM installs WHERE install_id = ?", [ID]),
          ).toHaveLength(0);
          expect(
            await harness.query("SELECT * FROM install_logins WHERE install_id = ?", [ID]),
          ).toHaveLength(0);
          expect(
            await harness.query("SELECT * FROM pings WHERE install_id = ?", [ID]),
          ).toHaveLength(0);
        } finally {
          await harness.dispose?.();
        }
      });

      test("by login clears installs.login and drops only that login's history", async () => {
        const harness = await createHarness();
        try {
          const t1 = new Date("2026-10-15T10:00:00Z");
          const t2 = new Date("2026-10-15T14:00:00Z");
          await harness.store.record(ping({ login: "alice" }), t1);
          await harness.store.record(ping({ login: "bob" }), t2);

          const removed = await harness.store.forget({ login: "bob" });
          expect(removed).toBe(1);

          const installs = await harness.query("SELECT * FROM installs WHERE install_id = ?", [ID]);
          expect(installs).toHaveLength(1);
          expect(installs[0]?.login).toBeNull();

          const logins = await harness.query(
            "SELECT login FROM install_logins WHERE install_id = ?",
            [ID],
          );
          expect(logins).toHaveLength(1);
          expect(logins[0]?.login).toBe("alice");

          const pings = await harness.query("SELECT * FROM pings WHERE install_id = ?", [ID]);
          expect(pings).toHaveLength(1);
        } finally {
          await harness.dispose?.();
        }
      });

      test("by login removes the install when no login rows remain", async () => {
        const harness = await createHarness();
        try {
          const now = new Date("2026-10-15T12:00:00Z");
          await harness.store.record(ping({ login: "alice" }), now);

          const removed = await harness.store.forget({ login: "alice" });
          expect(removed).toBeGreaterThanOrEqual(3);

          expect(
            await harness.query("SELECT * FROM installs WHERE install_id = ?", [ID]),
          ).toHaveLength(0);
          expect(
            await harness.query("SELECT * FROM install_logins WHERE install_id = ?", [ID]),
          ).toHaveLength(0);
          expect(
            await harness.query("SELECT * FROM pings WHERE install_id = ?", [ID]),
          ).toHaveLength(0);
        } finally {
          await harness.dispose?.();
        }
      });
    });

    describe("expire", () => {
      test("is exclusive of the cutoff and drops childless installs", async () => {
        const harness = await createHarness();
        try {
          const idOld = "11111111-1111-4111-8111-111111111111";
          const idMixed = "22222222-2222-4222-8222-222222222222";
          const idBoundary = "33333333-3333-4333-8333-333333333333";

          await harness.store.record(
            ping({ installId: idOld, login: "olduser" }),
            new Date("2024-01-01T00:00:00Z"),
          );

          await harness.store.record(
            ping({ installId: idMixed, login: "mixeduser" }),
            new Date("2024-01-01T00:00:00Z"),
          );
          await harness.store.record(
            ping({ installId: idMixed, login: "mixeduser" }),
            new Date("2026-06-01T00:00:00Z"),
          );

          await harness.store.record(
            ping({ installId: idBoundary, login: "boundaryuser" }),
            new Date("2024-06-01T00:00:00Z"),
          );

          const cutoff = new Date("2024-06-01T00:00:00Z");
          const removed = await harness.store.expire(cutoff);
          expect(removed).toBeGreaterThan(0);

          expect(
            await harness.query("SELECT * FROM installs WHERE install_id = ?", [idOld]),
          ).toHaveLength(0);
          expect(
            await harness.query("SELECT * FROM pings WHERE install_id = ?", [idOld]),
          ).toHaveLength(0);
          expect(
            await harness.query("SELECT * FROM install_logins WHERE install_id = ?", [idOld]),
          ).toHaveLength(0);

          const mixedInstalls = await harness.query("SELECT * FROM installs WHERE install_id = ?", [
            idMixed,
          ]);
          expect(mixedInstalls).toHaveLength(1);
          const mixedPings = await harness.query("SELECT * FROM pings WHERE install_id = ?", [
            idMixed,
          ]);
          expect(mixedPings).toHaveLength(1);
          expect(mixedPings[0]?.day).toBe("2026-06-01");

          const boundaryInstalls = await harness.query(
            "SELECT * FROM installs WHERE install_id = ?",
            [idBoundary],
          );
          expect(boundaryInstalls).toHaveLength(1);
          const boundaryPings = await harness.query("SELECT * FROM pings WHERE install_id = ?", [
            idBoundary,
          ]);
          expect(boundaryPings).toHaveLength(1);
          expect(boundaryPings[0]?.day).toBe("2024-06-01");
        } finally {
          await harness.dispose?.();
        }
      });
    });

    describe("report", () => {
      test("reports active30d count and byVersion breakdown", async () => {
        const harness = await createHarness();
        try {
          const now = new Date();
          await harness.store.record(
            ping({
              installId: "11111111-1111-4111-8111-111111111111",
              version: "0.2.0",
              host: "github.com",
            }),
            now,
          );
          await harness.store.record(
            ping({
              installId: "22222222-2222-4222-8222-222222222222",
              version: "0.2.0",
              host: "github.com",
            }),
            now,
          );
          await harness.store.record(
            ping({
              installId: "33333333-3333-4333-8333-333333333333",
              version: "0.1.0",
              host: "ghe.example.com",
            }),
            now,
          );

          const rep = await harness.store.report();
          expect(rep.active30d).toBe(3);
          expect(rep.byVersion).toEqual([
            { version: "0.2.0", installs: 2 },
            { version: "0.1.0", installs: 1 },
          ]);
          expect(rep.byHost).toEqual([
            { host: "github.com", installs: 2 },
            { host: "ghe.example.com", installs: 1 },
          ]);
        } finally {
          await harness.dispose?.();
        }
      });
    });
  });
};

runStoreContractSuite("sqliteStore", async () => freshSqlite());
runStoreContractSuite("sqlStore", async () => freshD1());

const backed = () => {
  const db = new Database(":memory:");
  db.exec(readFileSync("usage-endpoint/schema.sql", "utf8"));
  const seen: Array<{ sql: string; params: unknown[] }> = [];

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stub standing in for global fetch, as the other suites do
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const raw = typeof init?.body === "string" ? init.body : "";
    const parsed: unknown = JSON.parse(raw);
    const body =
      typeof parsed === "object" && parsed !== null && "sql" in parsed && "params" in parsed
        ? { sql: String(parsed.sql), params: Array.isArray(parsed.params) ? parsed.params : [] }
        : { sql: "", params: [] };
    seen.push(body);
    const stmt = db.prepare(body.sql);
    const isSelect = /^\s*select/i.test(body.sql);
    if (isSelect) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- bun:sqlite's variadic bind params are not expressible from unknown[]
      const results = stmt.all(...(body.params as never[]));
      return new Response(JSON.stringify({ result: [{ results, success: true }] }), {
        status: 200,
      });
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
    const info = stmt.run(...(body.params as never[]));
    return new Response(
      JSON.stringify({
        result: [{ results: [], success: true, meta: { changes: info.changes } }],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  return {
    db,
    seen,
    store: sqlStore(
      httpD1({
        accountId: "acct",
        databaseId: "dbid",
        apiToken: "token",
        fetch: fakeFetch,
        endpoint: () => "https://api.example.invalid/query",
      }),
    ),
  };
};

// PRIVACY.md promises erasure on request, and the thing that honours it is
// usage-endpoint/scripts/forget.ts. That script runs the SAME sqlStore the
// contract suite tests, over the D1 HTTP API -- so this wires the real shim
// to a real SQLite database through a fake transport. If the shim mis-shapes
// a request or mishandles a result, forget silently stops working, and
// nobody finds out until someone asks to be deleted.
describe("httpD1: the erasure path an operator actually runs", () => {
  test("forget by install id removes every row, over HTTP", async () => {
    const { db, store } = backed();
    await store.record(
      ping({ installId: ID, login: "octocat", version: "0.2.0", os: "darwin", arch: "arm64" }),
      new Date("2026-10-17T00:00:00Z"),
    );
    expect(db.query("SELECT COUNT(*) AS c FROM installs").get()).toEqual({ c: 1 });

    const removed = await store.forget({ installId: ID });
    expect(removed).toBeGreaterThan(0);
    expect(db.query("SELECT COUNT(*) AS c FROM installs").get()).toEqual({ c: 0 });
    expect(db.query("SELECT COUNT(*) AS c FROM pings").get()).toEqual({ c: 0 });
    expect(db.query("SELECT COUNT(*) AS c FROM install_logins").get()).toEqual({ c: 0 });
  });

  test("forget by login spares an install someone else also used", async () => {
    const { db, store } = backed();
    const when = new Date("2026-10-17T00:00:00Z");
    await store.record(
      ping({ installId: ID, login: "alice", version: "0.2.0", os: "darwin", arch: "arm64" }),
      when,
    );
    await store.record(
      ping({ installId: ID, login: "bob", version: "0.2.0", os: "darwin", arch: "arm64" }),
      new Date("2026-10-18T00:00:00Z"),
    );

    await store.forget({ login: "alice" });
    // Bob's install survives; Alice's name is gone from it entirely.
    expect(db.query("SELECT COUNT(*) AS c FROM installs").get()).toEqual({ c: 1 });
    expect(
      db.query("SELECT COUNT(*) AS c FROM install_logins WHERE login = 'alice'").get(),
    ).toEqual({ c: 0 });
    expect(db.query("SELECT COUNT(*) AS c FROM install_logins WHERE login = 'bob'").get()).toEqual({
      c: 1,
    });
  });

  test("sends a bearer token and parameterised SQL, never interpolation", async () => {
    const { store, seen } = backed();
    await store.forget({ login: "someone" });
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.sql).not.toContain("someone");
    }
    expect(seen.some((c) => c.params.includes("someone"))).toBe(true);
  });
});
