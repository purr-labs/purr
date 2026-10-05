// The server's side of the rebase carry-over (docs/superpowers/specs/2026-09-28-rebase-carry-over-design.md §2):
// a session built over stranded records schedules a carry-over off the
// request path, writes it, and announces it on the event stream.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { scenario } from "./helpers/reviewScenario.ts";

for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[k];

const SIX = "1\n2\n3\n4\n5\n6\n";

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
      owner: "octo",
      repo: "smoke",
      number: 1,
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
