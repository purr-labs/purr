// An account change decides, for every cached PR query, whether the default account served its
// PR. A tab with a large diff holds thousands of file-diff queries, so that decision must not
// scan the query cache once per query: the switch stays a few milliseconds.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrRefPayload } from "@purr/api-types";

import { resetAccountRevisionForTests, setAccountRevision, TEST_HOST } from "../test/hosts.ts";
import { handleAccountRevisionChange } from "../queries.ts";
import { resetUi } from "../test/fixtures.tsx";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";
import { activityKey, diffKey, identityQueryKey } from "./keys.ts";
import { heldActivity, heldIdentities } from "../test/lists.ts";

const FILES = 2_000;
/** About ten times what the switch takes here; a per-query cache scan takes hundreds. */
const BUDGET_MS = 50;

/** Switches timed; the fastest counts, since a busy machine slows some of them but not all. */
const RUNS = 5;

/**
 * No single switch may take this long, the first included: far above what a busy machine makes of
 * a few milliseconds, and below what looking at every query once per query takes.
 */
const CEILING_MS = 500;

/** Whole-cache scans one switch may make, however many diffs are cached. Every switch counts. */
const MAX_SCANS = 40;

/**
 * Reads of any one cached diff's key one switch may make: a few for each pass over the cache, and
 * at least one for every other diff when each is compared with them all.
 */
const MAX_KEY_READS = 200;

/** The real clock, taken before the harness fakes timers (which freezes `performance`). */
const now = performance.now.bind(performance);

const pr: PrRefPayload = {
  locator: "L1",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
  needsAccount: true,
  subjectsKey: "github",
  webLinks: true,
};

describe("an account change over a large diff", () => {
  let harness: ProductionHarness | undefined;

  const reset = (): void => {
    harness?.cleanup();
    harness = undefined;
    resetAccountRevisionForTests();
    resetUi();
  };

  afterEach(() => {
    reset();
    vi.restoreAllMocks();
  });

  /** What one switch costs in a fresh window holding `FILES` cached diffs. */
  const measureSwitch = async (): Promise<{ ms: number; scans: number; keyReads: number }> => {
    reset();
    resetUi({ pr, tabs: [pr] });
    harness = createProductionHarness();
    await setAccountRevision("rev-A");
    await harness.readActing(pr);
    const client = harness.client;
    const keyReads = Array.from({ length: FILES }, () => 0);
    for (let file = 0; file < FILES; file++) {
      const key = new Proxy(diffKey(pr, "snap", "head", `src/file${String(file)}.ts`, 3, false), {
        get: (target, property, receiver): unknown => {
          keyReads[file]!++;
          return Reflect.get(target, property, receiver);
        },
      });
      client.getQueryCache().build(client, { queryKey: key, meta: { account: "local" } });
      client.setQueryData(key, { files: [] });
    }
    // The batches a dashboard and an inbox keep: each is read for a PR no tab names.
    client.setQueryData(activityKey([pr]), heldActivity());
    client.setQueryData(identityQueryKey(pr.locator), heldIdentities());

    await setAccountRevision("rev-B");
    // `find` and `findAll` go through `getAll` too.
    const scans = vi.spyOn(client.getQueryCache(), "getAll");
    keyReads.fill(0);
    const started = now();
    await handleAccountRevisionChange(TEST_HOST);
    const ms = now() - started;
    const count = scans.mock.calls.length;
    scans.mockRestore();
    return { ms, scans: count, keyReads: Math.max(...keyReads) };
  };

  it(`decides ${String(FILES)} cached file diffs within ${String(BUDGET_MS)} ms`, async () => {
    const elapsedMs: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      const { ms, scans, keyReads } = await measureSwitch();
      expect(scans).toBeGreaterThan(0);
      expect(scans).toBeLessThanOrEqual(MAX_SCANS);
      expect(keyReads).toBeGreaterThan(0);
      expect(keyReads).toBeLessThan(MAX_KEY_READS);
      expect(ms).toBeLessThan(CEILING_MS);
      elapsedMs.push(ms);
    }
    expect(Math.min(...elapsedMs)).toBeLessThan(BUDGET_MS);
  });
});
