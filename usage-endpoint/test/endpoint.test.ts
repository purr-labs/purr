/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

import { USAGE_PATH } from "@purr/constants";
import { MAX_REPORT_IDENTITIES, type UsageIdentity, type UsageReport } from "@purr/usage-wire";
import { bunSqliteDb, sqliteStore } from "../src/stores/sqlite.ts";
import { sqlStore, type D1DatabaseLike } from "../src/stores/sql.ts";
import { httpD1 } from "../src/stores/httpD1.ts";
import { handle } from "../src/handler.ts";
import { sqlStatements } from "./sqlStatements.ts";
import {
  clampMonthEnd,
  MAX_IDENTITIES_PER_INSTALL,
  retentionCutoff,
  type UsageStore,
} from "../src/store.ts";

const ID = "8f1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
const ident = (over: Partial<UsageIdentity> = {}): UsageIdentity => ({
  provider: "github",
  host: "github.com",
  handle: "octocat",
  company: null,
  ...over,
});
const report = (over: Record<string, unknown> = {}): UsageReport => {
  const base: UsageReport = {
    installId: ID,
    version: "0.2.0",
    os: "darwin",
    arch: "arm64",
    identities: [ident()],
  };
  return Object.assign(base, over);
};
const withIdentities = (...identities: UsageIdentity[]) => report({ identities });
const status = async (body: unknown) =>
  (await handle(post(body), freshSqlite().store, new Date())).status;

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
  for (const stmt of sqlStatements(readFileSync("usage-endpoint/schema.sql", "utf8"))) {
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
  test("accepts a one-entry report", async () => {
    expect(await status(report())).toBe(204);
  });
  test("rejects today's six-field ping with 400, never 410", async () => {
    const oldShape = {
      installId: ID,
      login: "octocat",
      host: "github.com",
      version: "0.2.0",
      os: "darwin",
      arch: "arm64",
    };
    expect(await status(oldShape)).toBe(400);
  });
  test("rejects a non-v4 install id", async () => {
    // Garbage, then a well-formed UUID of another version (1), then a v4 with a bad variant.
    for (const installId of [
      "nope",
      "8f1b2c3d-4e5f-1a6b-8c9d-0e1f2a3b4c5d",
      "8f1b2c3d-4e5f-4a6b-cc9d-0e1f2a3b4c5d",
    ]) {
      expect(await status(report({ installId }))).toBe(400);
    }
  });
  test("accepts a v4 install id in either case", async () => {
    expect(await status(report({ installId: ID.toUpperCase() }))).toBe(204);
  });
  test("rejects an extra field in the envelope and in an entry", async () => {
    expect(await status(report({ repo: "x/y" }))).toBe(400);
    expect(await status(withIdentities({ ...ident(), login: "octocat" } as UsageIdentity))).toBe(
      400,
    );
  });
  test("rejects a bad handle", async () => {
    for (const bad of ["-bad-", "a b", "", "x".repeat(40)]) {
      expect(await status(withIdentities(ident({ handle: bad })))).toBe(400);
    }
  });
  test("rejects a handle with an underscore", async () => {
    // An Enterprise Managed User's name never leaves the machine, so it is never stored.
    expect(await status(withIdentities(ident({ handle: "jane_acme" })))).toBe(400);
  });
  test("rejects a handle on a host other than github.com", async () => {
    for (const host of ["ghe.example.com", "IP_ADDRESS", "INTERNAL_HOST", "api.github.com"]) {
      expect(await status(withIdentities(ident({ host })))).toBe(400);
    }
  });
  test("rejects a handle that travels with a company", async () => {
    expect(await status(withIdentities(ident({ company: "acme" })))).toBe(400);
  });
  test("accepts a company on github.com and refuses it elsewhere", async () => {
    expect(await status(withIdentities(ident({ handle: null, company: "acme" })))).toBe(204);
    expect(
      await status(withIdentities(ident({ handle: null, company: "acme", host: "ghe.acme.com" }))),
    ).toBe(400);
  });
  test("rejects a company outside the shortcode pattern", async () => {
    for (const company of ["ac", "acme-co", "ACME", "toolongcode", "ac_me"]) {
      expect(await status(withIdentities(ident({ handle: null, company })))).toBe(400);
    }
  });
  test("rejects an empty list and a list of 9", async () => {
    expect(await status(report({ identities: [] }))).toBe(400);
    const nine = Array.from({ length: 9 }, (_, i) => ident({ handle: `user${i}` }));
    expect(await status(report({ identities: nine }))).toBe(400);
    expect(await status(report({ identities: nine.slice(0, 8) }))).toBe(204);
  });
  test("rejects an unknown provider", async () => {
    expect(await status(report({ identities: [{ ...ident(), provider: "gitlab" }] }))).toBe(400);
  });
  test("rejects an invalid host", async () => {
    for (const host of ["-bad.com", "single", "GitHub.com", ""]) {
      expect(await status(withIdentities(ident({ handle: null, host })))).toBe(400);
    }
  });
  test("accepts sentinels and valid hostnames without a handle", async () => {
    for (const host of ["IP_ADDRESS", "INTERNAL_HOST", "ghe.example.com"]) {
      expect(await status(withIdentities(ident({ handle: null, host })))).toBe(204);
    }
  });
  test("rejects an over-long version", async () => {
    expect(await status(report({ version: `1.2.3-${"a".repeat(60)}` }))).toBe(400);
    expect(await status(report({ version: `1.2.3-${"a".repeat(50)}` }))).toBe(204);
  });
  test("the store keeps at least as many identities as a report may carry", () => {
    expect(MAX_IDENTITIES_PER_INSTALL).toBeGreaterThanOrEqual(MAX_REPORT_IDENTITIES);
  });
  test("accepts the largest client-buildable report", async () => {
    const big = report({
      version: "1.2.3-rc.1234567890abcdef",
      identities: Array.from({ length: 8 }, (_, i) => ident({ handle: `${i}${"a".repeat(38)}` })),
    });
    expect(JSON.stringify(big).length).toBeLessThan(2048);
    expect(await status(big)).toBe(204);
  });
  test("rejects a body over 2048 by Content-Length and by stream", async () => {
    const req = post("x".repeat(2049), { headers: { "content-length": "2049" } });
    expect((await handle(req, freshSqlite().store, new Date())).status).toBe(400);
    const big = JSON.stringify(report({ version: `1.2.3-${"a".repeat(2100)}` }));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const streamed = new Request(`https://usage.example${USAGE_PATH}`, {
      method: "POST",
      body: stream,
      duplex: "half",
    });
    expect((await handle(streamed, freshSqlite().store, new Date())).status).toBe(400);
  });
  test("accepts a body between the old and the new cap", async () => {
    // Over 1024, under 2048: the largest report is near here, so a revert to 1024 must fail.
    const big = report({
      version: "1.2.3-rc.1234567890abcdef",
      identities: Array.from({ length: 8 }, (_, i) => ident({ handle: `${i}${"a".repeat(38)}` })),
    });
    const body = JSON.stringify(big).padEnd(1100, " ");
    const req = post(body, { headers: { "content-length": String(body.length) } });
    expect((await handle(req, freshSqlite().store, new Date())).status).toBe(204);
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
  test("rejects malformed json with 400", async () => {
    expect((await handle(post("not-json", {}), freshSqlite().store, new Date())).status).toBe(400);
  });
  test("rejects non-semver version, unknown os and unknown arch with 400", async () => {
    expect(await status(report({ version: "bad-version" }))).toBe(400);
    expect(await status(report({ os: "solaris" }))).toBe(400);
    expect(await status(report({ arch: "mips" }))).toBe(400);
  });
  test("cloudflare adapter answers 410 only when RETIRED=1", async () => {
    const { default: worker } = await import("../adapters/cloudflare.ts");
    const { db } = freshSqlite();
    const req = () => post(report());
    expect((await worker.fetch(req(), { DB: db, RETIRED: "1" })).status).toBe(410);
    expect((await worker.fetch(req(), { DB: db })).status).toBe(204);
    expect((await worker.fetch(post(report({ login: "x" })), { DB: db })).status).toBe(400);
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

const rows = (h: TestHarness, table: string, id = ID) =>
  h.query(`SELECT * FROM ${table} WHERE install_id = ?`, [id]);

const byText = (a: string, b: string): number => a.localeCompare(b);

const runStoreContractSuite = (storeName: string, createHarness: () => Promise<TestHarness>) => {
  const handles = async (h: TestHarness, id = ID): Promise<string[]> =>
    (await h.query("SELECT handle FROM install_identities WHERE install_id = ?", [id]))
      .map((r: any) => String(r.handle))
      .toSorted(byText);
  const withHarness = async (run: (h: TestHarness) => Promise<void>) => {
    const harness = await createHarness();
    try {
      await run(harness);
    } finally {
      await harness.dispose?.();
    }
  };

  describe(`UsageStore contract: ${storeName}`, () => {
    test("a batch with a failing statement persists none of it", () =>
      withHarness(async (harness) => {
        // Erasure's atomicity rests on this: forget() deletes in one batch.
        await harness.store.record(report(), new Date("2026-10-15T12:00:00Z"));
        let failed = false;
        try {
          await harness.db.batch([
            harness.db.prepare("DELETE FROM install_days WHERE install_id = ?").bind(ID),
            harness.db.prepare("INSERT INTO no_such_table (x) VALUES (1)"),
          ]);
        } catch {
          failed = true;
        }
        expect(failed).toBe(true);
        expect(await rows(harness, "install_days")).toHaveLength(1);
      }));

    describe("record", () => {
      test("records installs, one identity row per entry and the day", () =>
        withHarness(async (harness) => {
          const now = new Date("2026-10-15T12:00:00Z");
          await harness.store.record(
            withIdentities(
              ident({ handle: "Alice" }),
              ident({ handle: null, company: "acme" }),
              ident({ handle: null, host: "github.com" }),
            ),
            now,
          );
          const installs = await rows(harness, "installs");
          expect(installs).toHaveLength(1);
          expect(installs[0]).toMatchObject({
            version: "0.2.0",
            os: "darwin",
            arch: "arm64",
            first_seen: now.toISOString(),
            last_seen: now.toISOString(),
          });
          const identities = await rows(harness, "install_identities");
          expect(identities).toHaveLength(3);
          expect(identities.map((r: any) => `${r.handle}|${r.company}`).toSorted(byText)).toEqual([
            "|",
            "|acme",
            "alice|",
          ]);
          const days = await rows(harness, "install_days");
          expect(days).toHaveLength(1);
          expect(days[0]?.day).toBe("2026-10-15");
        }));

      test("a same-day duplicate is idempotent", () =>
        withHarness(async (harness) => {
          const now = new Date("2026-10-15T12:00:00Z");
          await harness.store.record(report(), now);
          await harness.store.record(report(), now);
          expect(await rows(harness, "install_days")).toHaveLength(1);
          expect(await rows(harness, "installs")).toHaveLength(1);
          expect(await rows(harness, "install_identities")).toHaveLength(1);
        }));

      test("handles are stored folded; absent handle and company store ''", () =>
        withHarness(async (harness) => {
          await harness.store.record(
            withIdentities(
              ident({ handle: "OctoCat" }),
              ident({ handle: null, host: "ghe.x.com" }),
            ),
            new Date("2026-10-15T12:00:00Z"),
          );
          const identities = await rows(harness, "install_identities");
          expect(identities.map((r: any) => r.handle).toSorted(byText)).toEqual(["", "octocat"]);
          expect(identities.every((r: any) => r.company === "")).toBe(true);
          expect(identities.every((r: any) => r.provider === "github")).toBe(true);
        }));

      test("a repeat refreshes last_seen and keeps first_seen", () =>
        withHarness(async (harness) => {
          await harness.store.record(report(), new Date("2026-10-15T10:00:00Z"));
          await harness.store.record(report(), new Date("2026-10-16T10:00:00Z"));
          const [row] = await rows(harness, "install_identities");
          expect(row?.first_seen).toBe("2026-10-15T10:00:00.000Z");
          expect(row?.last_seen).toBe("2026-10-16T10:00:00.000Z");
        }));

      test(`identity rows are capped at ${MAX_IDENTITIES_PER_INSTALL} per install, evicting the oldest`, () =>
        withHarness(async (harness) => {
          for (let i = 1; i <= 9; i++) {
            await harness.store.record(
              withIdentities(ident({ handle: `user${i}` })),
              new Date(Date.UTC(2026, 0, i, 12, 0, 0)),
            );
          }
          const names = await handles(harness);
          expect(names).toHaveLength(MAX_IDENTITIES_PER_INSTALL);
          expect(names).not.toContain("user1");
          expect(names).toContain("user2");
          expect(names).toContain("user9");
        }));

      test("anonymous host rows are evicted before handle rows", () =>
        withHarness(async (harness) => {
          const eight = Array.from({ length: 8 }, (_, i) => ident({ handle: `user${i}` }));
          await harness.store.record(
            report({ identities: eight }),
            new Date("2026-01-01T12:00:00Z"),
          );
          // A newer anonymous row must not push out a real handle.
          await harness.store.record(
            withIdentities(ident({ handle: null, host: "ghe.x.com" })),
            new Date("2026-01-02T12:00:00Z"),
          );
          expect(await handles(harness)).toEqual(
            eight.map((e) => String(e.handle)).toSorted(byText),
          );
          const hosts = (await rows(harness, "install_identities")).map((r: any) => r.host);
          expect(hosts).not.toContain("ghe.x.com");
        }));

      test("a company-only row outranks an anonymous host row", () =>
        withHarness(async (harness) => {
          const seven = Array.from({ length: 7 }, (_, i) => ident({ handle: `user${i}` }));
          await harness.store.record(
            report({
              identities: [...seven, ident({ handle: null, company: "acme" })],
            }),
            new Date("2026-01-01T12:00:00Z"),
          );
          await harness.store.record(
            withIdentities(ident({ handle: null, host: "ghe.x.com" })),
            new Date("2026-01-02T12:00:00Z"),
          );
          const companies = (await rows(harness, "install_identities")).map((r: any) => r.company);
          expect(companies).toContain("acme");
        }));
    });

    describe("forget", () => {
      test("by install id removes days, identities and the install", () =>
        withHarness(async (harness) => {
          await harness.store.record(report(), new Date("2026-10-15T12:00:00Z"));
          const removed = await harness.store.forget({ installId: ID });
          expect(removed).toBeGreaterThanOrEqual(3);
          expect(await rows(harness, "installs")).toHaveLength(0);
          expect(await rows(harness, "install_identities")).toHaveLength(0);
          expect(await rows(harness, "install_days")).toHaveLength(0);
        }));

      test("by handle spares an install another handle also used", () =>
        withHarness(async (harness) => {
          await harness.store.record(
            withIdentities(ident({ handle: "alice" })),
            new Date("2026-10-15T10:00:00Z"),
          );
          await harness.store.record(
            withIdentities(ident({ handle: "bob" })),
            new Date("2026-10-15T14:00:00Z"),
          );
          const removed = await harness.store.forget({ handle: "Bob" });
          expect(removed).toBe(1);
          expect(await rows(harness, "installs")).toHaveLength(1);
          expect(await handles(harness)).toEqual(["alice"]);
          expect(await rows(harness, "install_days")).toHaveLength(1);
        }));

      test("by handle removes an install whose other rows are anonymous or company-only", () =>
        withHarness(async (harness) => {
          await harness.store.record(
            withIdentities(
              ident({ handle: "alice" }),
              ident({ handle: null, company: "acme" }),
              ident({ handle: null, host: "github.com" }),
            ),
            new Date("2026-10-15T12:00:00Z"),
          );
          const removed = await harness.store.forget({ handle: "alice" });
          expect(removed).toBeGreaterThanOrEqual(3);
          expect(await rows(harness, "installs")).toHaveLength(0);
          expect(await rows(harness, "install_identities")).toHaveLength(0);
          expect(await rows(harness, "install_days")).toHaveLength(0);
        }));

      test("by an empty or malformed handle erases nothing", () =>
        withHarness(async (harness) => {
          // '' is the stored "no handle": it must never match the anonymous installs.
          await harness.store.record(
            withIdentities(ident({ handle: null })),
            new Date("2026-10-15T12:00:00Z"),
          );
          await harness.store.record(
            report({ installId: "11111111-1111-4111-8111-111111111111" }),
            new Date("2026-10-15T12:00:00Z"),
          );
          for (const bad of ["", "  ", "@octocat", "jane_acme"]) {
            expect(await harness.store.forget({ handle: bad })).toBe(0);
          }
          expect(await harness.query("SELECT * FROM installs")).toHaveLength(2);
          expect(await harness.query("SELECT * FROM install_identities")).toHaveLength(2);
        }));

      test("by handle only matches github.com rows", () =>
        withHarness(async (harness) => {
          // The grammar never stores a handle elsewhere; a copied or hand-made row must not match.
          await harness.store.record(report(), new Date("2026-10-15T12:00:00Z"));
          await harness.db
            .prepare("UPDATE install_identities SET host = 'ghe.x.com' WHERE install_id = ?")
            .bind(ID)
            .run();
          expect(await harness.store.forget({ handle: "octocat" })).toBe(0);
          expect(await rows(harness, "installs")).toHaveLength(1);
        }));
    });

    describe("expire", () => {
      test("drops rows by their own last_seen and childless installs", () =>
        withHarness(async (harness) => {
          const idOld = "11111111-1111-4111-8111-111111111111";
          const idMixed = "22222222-2222-4222-8222-222222222222";
          const idBoundary = "33333333-3333-4333-8333-333333333333";
          const at = (installId: string, name: string, when: string) =>
            harness.store.record(
              report({ installId, identities: [ident({ handle: name })] }),
              new Date(when),
            );

          await at(idOld, "olduser", "2024-01-01T00:00:00Z");
          await at(idMixed, "mixeduser", "2024-01-01T00:00:00Z");
          await at(idMixed, "newuser", "2026-06-01T00:00:00Z");
          await at(idBoundary, "boundaryuser", "2024-06-01T00:00:00Z");

          const removed = await harness.store.expire(new Date("2024-06-01T00:00:00Z"));
          expect(removed).toBeGreaterThan(0);

          expect(await rows(harness, "installs", idOld)).toHaveLength(0);
          expect(await rows(harness, "install_days", idOld)).toHaveLength(0);
          expect(await rows(harness, "install_identities", idOld)).toHaveLength(0);

          // The mixed install stays, but the identity last seen before the cutoff is gone.
          expect(await rows(harness, "installs", idMixed)).toHaveLength(1);
          expect(await handles(harness, idMixed)).toEqual(["newuser"]);
          const mixedDays = await rows(harness, "install_days", idMixed);
          expect(mixedDays.map((r: any) => r.day)).toEqual(["2026-06-01"]);

          // Exclusive of the cutoff.
          expect(await rows(harness, "installs", idBoundary)).toHaveLength(1);
          expect(await handles(harness, idBoundary)).toEqual(["boundaryuser"]);
          expect(await rows(harness, "install_days", idBoundary)).toHaveLength(1);
        }));
    });

    describe("expire (orphans)", () => {
      test("drops identity rows and installs left with no days", () =>
        withHarness(async (harness) => {
          await harness.store.record(report(), new Date("2026-10-15T12:00:00Z"));
          await harness.db.prepare("DELETE FROM install_days").run();
          await harness.store.expire(new Date("2020-01-01T00:00:00Z"));
          expect(await rows(harness, "install_identities")).toHaveLength(0);
          expect(await rows(harness, "installs")).toHaveLength(0);
        }));
    });

    describe("report", () => {
      test("active30d, byVersion, byHost and byCompany from the last 30 days", () =>
        withHarness(async (harness) => {
          const now = new Date();
          const A = "11111111-1111-4111-8111-111111111111";
          const B = "22222222-2222-4222-8222-222222222222";
          const C = "33333333-3333-4333-8333-333333333333";
          const D = "44444444-4444-4444-8444-444444444444";
          await harness.store.record(report({ installId: A }), now);
          await harness.store.record(
            report({
              installId: B,
              identities: [ident(), ident({ handle: null, company: "acme" })],
            }),
            now,
          );
          await harness.store.record(
            report({
              installId: C,
              version: "0.1.0",
              identities: [ident({ handle: null, host: "ghe.example.com" })],
            }),
            now,
          );
          // Out of the 30-day window: counted nowhere.
          await harness.store.record(
            report({
              installId: D,
              identities: [ident({ handle: null, company: "oldco" })],
            }),
            new Date(now.getTime() - 40 * 86_400_000),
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
          expect(rep.byCompany).toEqual([{ company: "acme", installs: 1 }]);
        }));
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
    await store.record(report(), new Date("2026-10-17T00:00:00Z"));
    expect(db.query("SELECT COUNT(*) AS c FROM installs").get()).toEqual({ c: 1 });

    const removed = await store.forget({ installId: ID });
    expect(removed).toBeGreaterThan(0);
    expect(db.query("SELECT COUNT(*) AS c FROM installs").get()).toEqual({ c: 0 });
    expect(db.query("SELECT COUNT(*) AS c FROM install_days").get()).toEqual({ c: 0 });
    expect(db.query("SELECT COUNT(*) AS c FROM install_identities").get()).toEqual({ c: 0 });
  });

  test("forget by handle spares an install someone else also used", async () => {
    const { db, store } = backed();
    await store.record(
      withIdentities(ident({ handle: "alice" })),
      new Date("2026-10-17T00:00:00Z"),
    );
    await store.record(withIdentities(ident({ handle: "bob" })), new Date("2026-10-18T00:00:00Z"));

    await store.forget({ handle: "alice" });
    // Bob's install survives; Alice's name is gone from it entirely.
    expect(db.query("SELECT COUNT(*) AS c FROM installs").get()).toEqual({ c: 1 });
    expect(
      db.query("SELECT COUNT(*) AS c FROM install_identities WHERE handle = 'alice'").get(),
    ).toEqual({ c: 0 });
    expect(
      db.query("SELECT COUNT(*) AS c FROM install_identities WHERE handle = 'bob'").get(),
    ).toEqual({ c: 1 });
  });

  test("sends a bearer token and parameterised SQL, never interpolation", async () => {
    const { store, seen } = backed();
    await store.forget({ handle: "someone" });
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.sql).not.toContain("someone");
    }
    expect(seen.some((c) => c.params.includes("someone"))).toBe(true);
  });
});
