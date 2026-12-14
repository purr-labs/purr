// The server's side of the rebase carry-over:
// a session built over stranded records schedules a carry-over off the
// request path, writes it, and announces it on the event stream.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { commitTree, scenario } from "./helpers/reviewScenario.ts";
import { initRepo, startPrServer } from "./helpers/prServer.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import type { CarryOverLogEntry, Mark } from "../src/state.ts";
import { located } from "./helpers/wireKeys.ts";

for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[k];

const SIX = "1\n2\n3\n4\n5\n6\n";

const readCarryOvers = (): CarryOverLogEntry[] => {
  const dir = process.env.PURR_STATE_DIR;
  if (!dir) return [];
  const stateFile = join(dir, "octo__smoke__1.json");
  const raw: unknown = JSON.parse(readFileSync(stateFile, "utf8"));
  if (
    typeof raw === "object" &&
    raw !== null &&
    "carryOvers" in raw &&
    Array.isArray((raw as { carryOvers?: unknown }).carryOvers)
  ) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return (raw as { carryOvers: CarryOverLogEntry[] }).carryOvers;
  }
  return [];
};

/** An open event stream; `next(name)` resolves with the next event of that name. */
interface Events {
  next: (name: string) => Promise<unknown>;
  close: () => void;
}

const openEvents = (url: string): Promise<Events> =>
  new Promise((resolve, reject) => {
    const queued: { name: string; data: unknown }[] = [];
    const waiting: { name: string; resolve: (data: unknown) => void }[] = [];
    let buffer = "";
    const req = http.get(url, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          let name = "message";
          let data = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) name = line.slice(7).trim();
            else if (line.startsWith("data: ")) data = line.slice(6);
          }
          if (data === "") continue;
          const parsed: unknown = JSON.parse(data);
          const i = waiting.findIndex((w) => w.name === name);
          if (i >= 0) waiting.splice(i, 1)[0]!.resolve(parsed);
          else queued.push({ name, data: parsed });
        }
      });
      resolve({
        next: (name) => {
          const i = queued.findIndex((e) => e.name === name);
          if (i >= 0) return Promise.resolve(queued.splice(i, 1)[0]!.data);
          return new Promise((r) => waiting.push({ name, resolve: r }));
        },
        close: () => req.destroy(),
      });
    });
    req.on("error", reject);
  });

void test(
  "a rebase carries review across it, announces it, and the payload that triggered it does not wait",
  { timeout: 30_000 },
  async (t) => {
    const s = await scenario(t, [{ "a.ts": SIX }, { "a.ts": `${SIX}7\n8\n` }]);
    const res = await s.lines(s.oids[1]!, "a.ts", "RIGHT", 7, 8, true);
    assert.equal(res.status, 200);
    const oldCommit = s.oids[1]!;
    assert.equal(s.records().marks[0]?.markedAt, oldCommit);

    await s.rewrite([{ "z.txt": "z\n" }, { "a.ts": `${SIX}7\n8\n` }]);
    const events = await openEvents(s.events());
    t.after(events.close);

    // Building the session schedules the carry-over. Its patch-id read is held
    // until this payload is in hand, so a payload that waited for the
    // carry-over would never arrive.
    const held = installGitBarrier(t, '*"patch-id --stable"*');
    const first = await s.session();
    assert.equal(first.summary.carryOver, null);
    await held.captured();
    held.release();

    assert.deepEqual(await events.next("review-records-updated"), {
      locator: located({ owner: "octo", repo: "smoke", number: 1 }).locator,
    });
    const after = await s.session();
    const entry = after.summary.carryOver;
    assert.ok(entry, "the summary names the carry-over");
    assert.deepEqual(
      [entry.mode, entry.matched, entry.unmatched, entry.keptLines, entry.lostLines],
      ["commits", 1, 0, 2, 0],
    );
    assert.equal(s.records().marks[0]?.markedAt, s.oids[1]);
    assert.deepEqual((await s.coverage(s.oids[1]!, "a.ts")).newLines, [7, 8]);
    assert.deepEqual((await s.coverage("head", "a.ts")).newLines, [7, 8]);
  },
);

void test(
  "server carry-over: repeated same-head reads in G1, reset to G2 on the same session, next read re-arms exactly once",
  { timeout: 30_000 },
  async (t) => {
    const root = initRepo(t, "purr-cosrv-rearm-");
    const baseOid = commitTree(root, { "a.ts": SIX }, "base");
    const headOid = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "head");
    const missingOid = "d".repeat(40);
    const legacyEntry: CarryOverLogEntry = {
      oldTips: [missingOid],
      head: headOid,
      mode: "content",
      reason: "fetch",
      matched: 0,
      unmatched: 1,
      keptLines: 0,
      lostLines: 0,
      at: "2026-09-28T00:00:00.000Z",
      revisions: [missingOid],
    };
    const mark: Mark = {
      id: "m_fetch",
      path: "a.ts",
      oldBlob: "0".repeat(40),
      newBlob: "1".repeat(40),
      oldRange: null,
      newRange: [7, 8],
      markedAt: missingOid,
    };
    const gh = fakeGitHub(t);
    const { server, answerOpen, pr } = await startPrServer(t, {
      repoDir: root,
      baseOid,
      headOid,
      commits: [{ oid: headOid, headline: "head" }],
      gh,
      state: {
        marks: [mark],
        carryOvers: [legacyEntry],
      },
    });
    t.after(() => void server.close());
    answerOpen();

    // 1. Initial read in G1:
    // retryFetch is true (head not yet retried under G1).
    // Carry-over re-arms and runs! It logs a second entry in carryOvers.
    const res1 = await fetch(`${pr}/session`);
    assert.equal(res1.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(readCarryOvers().length, 2, "carry-over ran for G1");

    // 2. Repeated same-head reads in G1:
    // carryOverSeen has session and fetchRetried has G1 -> carry-over does NOT re-run.
    const res2 = await fetch(`${pr}/session`);
    assert.equal(res2.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readCarryOvers().length, 2, "repeated reads in G1 do not run carry-over again");

    // 3. Reset account to G2 on the same session:
    await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();

    // 4. Next read in G2:
    // carryOverSeen was re-armed by account reset, and fetchRetried has 1 !== 2 -> runs for G2!
    const res3 = await fetch(`${pr}/session`);
    assert.equal(res3.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(readCarryOvers().length, 3, "re-arms and runs once for G2");

    // 5. Subsequent reads in G2 do NOT run carry-over again:
    const res4 = await fetch(`${pr}/session`);
    assert.equal(res4.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readCarryOvers().length, 3, "does not duplicate in G2");
  },
);
