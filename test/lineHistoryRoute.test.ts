// GET .../line-history (design 2026-10-03 §2.7): framing, the top, pages,
// stale walks, and errors before the first byte.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import type { LineHistoryRecord } from "@purr/api-types";

import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createCorrespondenceService } from "../src/correspondenceService.ts";
import { serveLineHistory } from "../src/lineHistoryRoute.ts";
import {
  historyRepo,
  partialClone,
  skipIfGitFetchesRegardless,
} from "./helpers/historyFixtures.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

const read = async (response: Response): Promise<LineHistoryRecord[]> => {
  const text = await response.text();
  return (
    text
      .split("\n")
      .filter(Boolean)
      // oxlint-disable-next-line no-unsafe-type-assertion -- the route's own wire format
      .map((line) => JSON.parse(line) as LineHistoryRecord)
  );
};

/** A PR whose head rewrote line 2 twice: base, then two PR commits. */
const fixture = async (t: TestContext) => {
  const root = initRepo(t, "purr-line-history-route-");
  const base = commitFile(
    root,
    "f.ts",
    "start();\nconst total = price * qty;\nend();\n",
    "base",
  ).oid;
  const c1 = commitFile(
    root,
    "f.ts",
    "start();\nconst total = price * quantity;\nend();\n",
    "c1",
  ).oid;
  const c2 = commitFile(
    root,
    "f.ts",
    "start();\nconst total = price * quantity * 2;\nend();\n",
    "c2",
  ).oid;
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base,
    headOid: c2,
    commits: [
      { oid: c1, headline: "c1" },
      { oid: c2, headline: "c2" },
    ],
  });
  await bindTab(pr);
  const url = (params: Record<string, string>) =>
    `${pr}/line-history?${new URLSearchParams({ path: "f.ts", rev: c2, line: "2", side: "RIGHT", ...params })}`;
  return { root, base, c1, c2, url };
};

/** The PR's tab as the client opens it: its session read binds it, before any detached read. */
const bindTab = async (pr: string): Promise<void> => {
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.text());
};

void test("a first page: walk, the top, entries, then end", async (t) => {
  const { base, c1, c2, url } = await fixture(t);
  const response = await fetch(url({ visible: "3" }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/x-ndjson/);
  const records = await read(response);
  assert.deepEqual(
    records.map((r) => r.kind),
    ["walk", "blame", "entry", "entry", "entry", "end"],
  );
  const top = records[1]!;
  assert.ok(top.kind === "blame");
  assert.equal(top.top.blame.oid, c2);
  assert.equal(top.top.sameAsFirst, true);
  assert.ok(top.top.entry?.rows.some((row) => row.text.includes("quantity * 2")));
  const entries = records.filter((r) => r.kind === "entry");
  assert.deepEqual(
    entries.map((r) =>
      r.kind === "entry" ? [r.entry.index, r.entry.commit.oid, r.entry.commit.inPr] : null,
    ),
    [
      [0, c2, true],
      [1, c1, true],
      [2, base, false],
    ],
  );
  assert.deepEqual(records.at(-1), { kind: "end", reason: "first-seen", nextIndex: 3 });
});

void test("a continuation pages from nextIndex under the same walk id", async (t) => {
  const { url } = await fixture(t);
  const first = await read(await fetch(url({ visible: "1" })));
  const walk = first[0]!;
  assert.ok(walk.kind === "walk");
  const end = first.at(-1)!;
  assert.ok(end.kind === "end");
  // Entry 0 repeats the top, so a 1-entry page shows entry 1 too.
  assert.equal(end.reason, "more");
  assert.equal(end.nextIndex, 2);
  const next = await read(
    await fetch(url({ visible: "1", walk: walk.id, from: String(end.nextIndex) })),
  );
  assert.deepEqual(
    next.map((r) => r.kind),
    ["walk", "entry", "end"],
  );
  const last = next.at(-1)!;
  assert.ok(last.kind === "end");
  assert.equal(last.reason, "first-seen");
});

void test("a walk id that no longer matches is stale", async (t) => {
  const { url } = await fixture(t);
  const records = await read(await fetch(url({ walk: "not-this-walk", from: "1" })));
  assert.deepEqual(
    records.map((r) => r.kind),
    ["walk", "end"],
  );
  assert.deepEqual(records[1], { kind: "end", reason: "stale", nextIndex: 0 });
});

void test("bad parameters are a JSON 400 before any NDJSON", async (t) => {
  const { url } = await fixture(t);
  const response = await fetch(url({ visible: "4" }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /visible/);
  const unknown = await fetch(url({ path: "nope.ts" }));
  assert.equal(unknown.status, 400);
});

void test("a closed connection mid-page doesn't break the next page", async (t) => {
  const { url } = await fixture(t);
  const controller = new AbortController();
  const response = await fetch(url({ visible: "10" }), { signal: controller.signal });
  controller.abort();
  await response.body?.cancel().catch(() => {});
  const records = await read(await fetch(url({ visible: "10" })));
  assert.equal(records.at(-1)?.kind, "end");
});

void test("whitespace-only changes collapse into one run when hidden, and still arrive raw", async (t) => {
  const root = initRepo(t, "purr-line-history-ws-");
  const base = commitFile(root, "f.js", "if (x) {\n  run(value);\n}\n", "base").oid;
  const c1 = commitFile(root, "f.js", "if (x) {\n    run(value);\n}\n", "reindent").oid;
  const c2 = commitFile(root, "f.js", "if (x) {\n      run(value);\n}\n", "reindent again").oid;
  const c3 = commitFile(root, "f.js", "if (x) {\n      run(value, 2);\n}\n", "edit").oid;
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base,
    headOid: c3,
    commits: [c1, c2, c3].map((oid, i) => ({ oid, headline: `c${i + 1}` })),
  });
  await bindTab(pr);
  const params = { path: "f.js", rev: c3, line: "2", side: "RIGHT", visible: "10", ws: "hide" };
  const records = await read(await fetch(`${pr}/line-history?${new URLSearchParams(params)}`));
  const collapsed = records.filter((r) => r.kind === "collapsed");
  assert.deepEqual(collapsed, [{ kind: "collapsed", from: 1, to: 3, reason: "whitespace" }]);
  assert.equal(records.filter((r) => r.kind === "entry").length, 4, "raw entries are always sent");
  const order = records.map((r) => r.kind);
  assert.ok(
    order.indexOf("collapsed") < order.lastIndexOf("entry"),
    "a run closes before the entry ending it",
  );
});

void test("a LEFT row starts at the rev the client names for that side", async (t) => {
  const { base, url } = await fixture(t);
  const records = await read(await fetch(url({ rev: base, side: "LEFT", visible: "3" })));
  const walk = records[0]!;
  assert.ok(walk.kind === "walk");
  assert.deepEqual(walk.start, { rev: base, path: "f.ts", line: 2, side: "LEFT" });
  const top = records[1]!;
  assert.ok(top.kind === "blame");
  assert.equal(top.top.blame.oid, base);
});

void test("the walk starts at the commit's full oid, however the rev was spelled", async (t) => {
  const { c1, c2, url } = await fixture(t);
  const records = await read(await fetch(url({ rev: `${c2}^`, side: "LEFT" })));
  const walk = records[0]!;
  assert.ok(walk.kind === "walk");
  assert.equal(walk.start.rev, c1);
  const again = await read(await fetch(url({ rev: c1, side: "LEFT" })));
  assert.ok(again[0]?.kind === "walk");
  assert.equal(again[0].id, walk.id, "one commit, one walk");
});

void test("a repository whose blame can't run is a JSON 400 before any NDJSON", async (t) => {
  const { root, url } = await fixture(t);
  execFileSync("git", ["-C", root, "config", "blame.ignoreRevsFile", "missing.txt"]);
  const response = await fetch(url({}));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /blame\.ignoreRevsFile/);
});

void test("a huge commit subject is bounded in the top too, and the page still moves on", async (t) => {
  const root = initRepo(t, "purr-line-history-subject-");
  const base = commitFile(root, "f.ts", "start();\nconst a = 1;\n", "base").oid;
  commitFile(root, "f.ts", "start();\nconst a = 2;\n", "big");
  // Too long for an argument: the subject comes from a file.
  const message = join(root, "..", "message.txt");
  writeFileSync(message, "x".repeat(300_000));
  execFileSync("git", ["-C", root, "commit", "--amend", "-q", "-F", message]);
  const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base,
    headOid: head,
    commits: [{ oid: head, headline: "x" }],
  });
  await bindTab(pr);
  const params = new URLSearchParams({ path: "f.ts", rev: head, line: "2", side: "RIGHT" });
  const records = await read(await fetch(`${pr}/line-history?${params}`));
  const top = records.find((r) => r.kind === "blame");
  assert.ok(top?.kind === "blame");
  assert.ok(top.top.blame.summary.length < 10_000, `top summary: ${top.top.blame.summary.length}`);
  const end = records.at(-1);
  assert.ok(end?.kind === "end");
  assert.ok(end.reason !== "more" || end.nextIndex > 0, JSON.stringify(end));
});

void test("deep search's finding is the top's own entry, not hidden behind it", async (t) => {
  const root = initRepo(t, "purr-line-history-deep-");
  const block = Array.from(
    { length: 5 },
    (_, i) => `const kValue${i} = computeSomething(${i}, "k");`,
  ).join("\n");
  const own = Array.from(
    { length: 4 },
    (_, i) => `const ownValue${i} = computeSomething(${i}, "own");`,
  ).join("\n");
  commitFile(root, "a.ts", `${block}\n`, "a");
  const base = commitFile(root, "b.ts", `${own}\n`, "b").oid;
  const head = commitFile(root, "b.ts", `${own}\n${block}\n`, "copy the block").oid;
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base,
    headOid: head,
    commits: [{ oid: head, headline: "copy the block" }],
  });
  await bindTab(pr);
  const params = new URLSearchParams({
    path: "b.ts",
    rev: head,
    line: "6",
    side: "RIGHT",
    deep: "1",
  });
  const records = await read(await fetch(`${pr}/line-history?${params}`));
  const top = records.find((r) => r.kind === "blame");
  assert.ok(top?.kind === "blame");
  assert.equal(top.top.sameAsFirst, true);
  assert.equal(top.top.entry?.source?.path, "a.ts", JSON.stringify(top.top.entry?.source));
});

/** The parts of a response the route uses, recording what it writes. */
const fakeResponse = () => {
  const response = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    status: 0,
    records: [] as string[],
    writeHead(status: number) {
      response.status = status;
    },
    write(line: string) {
      response.records.push(line);
      return true;
    },
    end() {
      response.writableEnded = true;
    },
    // oxlint-disable-next-line no-unsafe-type-assertion -- the parts of a response the route uses
    asResponse: () => response as unknown as ServerResponse,
  });
  return response;
};

const firstPage = (rev: string, line: number) => ({
  start: { rev, path: "f.ts", line, side: "RIGHT" as const },
  deep: false,
  walk: null,
  from: 0,
  visible: 3 as const,
  ws: "show" as const,
  ignored: "collapse" as const,
});

void test("a first page in a partial clone ends retryable, not as an error", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  const rev = repo.commit({ "f.ts": "alpha();\n" }, "root");
  const clone = partialClone(t, repo);
  const response = fakeResponse();
  const correspond = createCorrespondenceService();
  t.after(() => correspond.terminate());
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  await serveLineHistory(
    response.asResponse(),
    { dir: clone, pr: { commits: [] }, owner: { scope, account: fakeAccount() } },
    firstPage(rev, 1),
    { correspond },
  );
  const end = JSON.parse(response.records.at(-1)!);
  assert.equal(end.kind, "end");
  assert.equal(end.reason, "unavailable", JSON.stringify(end));
});

void test("a client leaving while the top is worked out cancels it and gets nothing more", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "start();\nconst total = price * qty;\n" }, "base");
  repo.commit({ "f.ts": "start();\nconst total = price * quantity;\n" }, "edit");
  // A reformat that blame is told to ignore: the top is the edit, the walk's
  // first entry the reformat, so the top is worked out on its own.
  const reformat = repo.commit({ "f.ts": "start();\nconst  total = price * quantity;\n" }, "fmt");
  const head = repo.commit({ ".git-blame-ignore-revs": `${reformat}\n` }, "ignore the reformat");
  const response = fakeResponse();
  const seen: { calls: number; signal: AbortSignal | undefined } = { calls: 0, signal: undefined };
  const correspond = createCorrespondenceService();
  t.after(() => correspond.terminate());
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  await serveLineHistory(
    response.asResponse(),
    { dir: repo.root, pr: { commits: [] }, owner: { scope, account: fakeAccount() } },
    {
      start: { rev: head, path: "f.ts", line: 2, side: "RIGHT" },
      deep: false,
      walk: null,
      from: 0,
      visible: 3,
      ws: "show",
      ignored: "collapse",
    },
    {
      correspond: {
        run: (input, signal) => {
          seen.calls++;
          // The second comparison is the top's: the client leaves during it.
          if (seen.calls === 2) {
            seen.signal = signal;
            response.destroyed = true;
            response.emit("close");
          }
          return correspond.run(input);
        },
        terminate: () => Promise.resolve(),
      },
    },
  );
  assert.equal(seen.calls, 2);
  assert.equal(seen.signal?.aborted, true, "the top's work outlived its client");
  assert.ok(
    !response.records.some((line) => line.includes('"kind":"blame"')),
    "wrote to a client that had gone",
  );
});

void test("a mid-stream repo-missing error produces a path-free end record and logs server-side", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "start();\nconst total = price * qty;\n" }, "base");
  repo.commit({ "f.ts": "start();\nconst total = price * quantity;\n" }, "edit");
  const head = repo.commit({ "f.ts": "start();\nconst total = price * quantity * 2;\n" }, "edit2");

  const response = fakeResponse();
  const logged: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalConsoleError;
  });

  const correspond = createCorrespondenceService();
  t.after(() => correspond.terminate());
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  await serveLineHistory(
    response.asResponse(),
    { dir: repo.root, pr: { commits: [] }, owner: { scope, account: fakeAccount() } },
    {
      start: { rev: head, path: "f.ts", line: 2, side: "RIGHT" },
      deep: false,
      walk: null,
      from: 0,
      visible: 3,
      ws: "show",
      ignored: "collapse",
    },
    {
      correspond: {
        run: async (input, signal) => {
          // Evict the repo directory mid-stream
          rmSync(repo.root, { recursive: true, force: true });
          return correspond.run(input, signal);
        },
        terminate: () => Promise.resolve(),
      },
    },
  );

  const end = JSON.parse(response.records.at(-1)!);
  assert.equal(end.kind, "end");
  assert.equal(end.reason, "error");
  assert.ok(end.message, "end record must carry error message");

  const rawJson = JSON.stringify(end);
  assert.ok(!rawJson.includes("/"), `end record must not contain /: ${rawJson}`);
  assert.ok(!rawJson.includes(repo.root), "end record must not contain local root path");

  assert.ok(
    logged.some(
      (line) => line.includes("purr: command failed:") && line.includes("cannot change to"),
    ),
    "server log must contain the raw error message via terminalSafeLines",
  );
});

void test("a mid-stream system error produces a path-free end record and logs server-side", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "start();\nconst total = price * qty;\n" }, "base");
  repo.commit({ "f.ts": "start();\nconst total = price * quantity;\n" }, "edit");
  const reformat = repo.commit({ "f.ts": "start();\nconst  total = price * quantity;\n" }, "fmt");
  const head = repo.commit({ ".git-blame-ignore-revs": `${reformat}\n` }, "ignore the reformat");

  const response = fakeResponse();
  const logged: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalConsoleError;
  });

  const correspond = createCorrespondenceService();
  t.after(() => correspond.terminate());
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const systemError = Object.assign(
    new Error("ENOENT: no such file or directory, open '/secret/system/path'"),
    { syscall: "open", code: "ENOENT", path: "/secret/system/path" },
  );

  await serveLineHistory(
    response.asResponse(),
    { dir: repo.root, pr: { commits: [] }, owner: { scope, account: fakeAccount() } },
    {
      start: { rev: head, path: "f.ts", line: 2, side: "RIGHT" },
      deep: false,
      walk: null,
      from: 0,
      visible: 3,
      ws: "show",
      ignored: "collapse",
    },
    {
      correspond: {
        run: () => {
          throw systemError;
        },
        terminate: () => Promise.resolve(),
      },
    },
  );

  const end = JSON.parse(response.records.at(-1)!);
  assert.equal(end.kind, "end");
  assert.equal(end.reason, "error");
  assert.equal(end.message, "internal error");
  const rawJson = JSON.stringify(end);
  assert.ok(!rawJson.includes("/"), `end record must not contain /: ${rawJson}`);
  assert.ok(
    logged.some(
      (line) => line.includes("purr: internal error:") && line.includes("secret/system/path"),
    ),
    "server log must contain raw system error message via terminalSafeLines",
  );
});
