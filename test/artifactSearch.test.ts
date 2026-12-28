// Searching artifacts: only the bodies the store holds, and only the asking PR's, are matched, and
// nothing of it asks GitHub; loading is what reads the list again, a page at a time.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { MAX_ARTIFACT_BODY_BYTES, type ArtifactSearchPayload } from "@purr/api-types";
import { plainQuery, type SearchQuerySpec } from "@purr/search-query";
import { artifactFingerprint } from "../src/artifacts/identity.ts";
import { MAX_LISTED_ARTIFACTS } from "../src/artifacts/load.ts";
import { loadAndSearchArtifacts, searchArtifacts } from "../src/artifacts/search.ts";
import { createArtifactService } from "../src/artifacts/service.ts";
import { createArtifactStore, type ArtifactStore } from "../src/artifacts/store.ts";
import type { RelationContext } from "../src/artifacts/summaries.ts";
import { createDisposerScope } from "../src/cache.ts";
import { MAX_RESULTS, parseQuery } from "../src/diffSearch.ts";
import { mapArtifact } from "../src/providers/github/artifacts.ts";
import type { ChangeKey } from "../src/providers/dispatch.ts";
import type { ArtifactsPageResult, ProviderArtifact } from "../src/providers/operations.ts";
import { createRegexSearchService, regexSearchService } from "../src/regexSearchService.ts";
import { githubKey } from "./helpers/changeKeys.ts";
import type { FakeAnswer } from "./helpers/fakeGitHubEngine.ts";
import { moveDefault, startTwoIdentities, startWith } from "./helpers/multiAccountServer.ts";

const PR_A = githubKey("octo/smoke#1");
const PR_B = githubKey("octo/private#2");

const art = (id: string, body: string, over: Partial<ProviderArtifact> = {}): ProviderArtifact => ({
  id,
  number: 4,
  format: "markdown",
  name: "Guide",
  body,
  commitOid: null,
  creator: null,
  updatedBy: null,
  createdAt: "2026-12-15T19:40:00Z",
  updatedAt: "2026-12-15T19:44:36Z",
  webUrl: null,
  ...over,
});

const versionOf = (a: ProviderArtifact) => ({ key: a.id, fingerprint: artifactFingerprint(a) });

const CTX: RelationContext = {
  commit: "a".repeat(40),
  displayedHead: "a".repeat(40),
  sessionCommits: [],
  commitsComplete: true,
  upstreamHead: null,
};

/** A provider serving `pages`, counting what it is asked; an `Error` page fails. */
const opsOf = (pages: readonly (readonly ProviderArtifact[] | Error)[]) => {
  const asked: string[] = [];
  return {
    asked,
    artifactsPage: async (
      _selection: unknown,
      page: number,
      validator: string | null,
    ): Promise<ArtifactsPageResult> => {
      asked.push(`page ${page}`);
      const items = pages[page - 1];
      if (items === undefined || items instanceof Error) throw items ?? new Error("no such page");
      if (validator === `v${page}`) return { kind: "not-modified" };
      return { kind: "page", items, hasNext: page < pages.length, validator: `v${page}` };
    },
    artifactHistoryPage: async () => {
      asked.push("history");
      return { versions: [], hasNext: false };
    },
  };
};

const serviceOf = (t: TestContext, store: ArtifactStore = createArtifactStore()) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  return createArtifactService({ scope, store });
};

type Service = ReturnType<typeof serviceOf>;

const load = (
  service: Service,
  ops: ReturnType<typeof opsOf>,
  prKey: ChangeKey,
  versions: readonly { key: string; fingerprint: string }[],
  query: string | SearchQuerySpec,
  signal?: AbortSignal,
  budgetMs?: number,
) =>
  loadAndSearchArtifacts(
    (onPage) => service.reload(ops, prKey, onPage, undefined),
    prKey,
    versions,
    parseQuery(query),
    signal,
    budgetMs,
  );

/** Regex searches run out of time after `deadlineMs`, for this test. */
const quickDeadline = (t: TestContext, deadlineMs: number): void => {
  const quick = createRegexSearchService({ deadlineMs });
  t.after(() => quick.terminate());
  t.mock.method(regexSearchService(), "open", (q: SearchQuerySpec, signal?: AbortSignal) =>
    quick.open(q, signal),
  );
};

const regex = (text: string): SearchQuerySpec => ({ ...plainQuery(text), regex: true });
const EVIL = regex("(a+)+$");
/**
 * One line `EVIL` backtracks on. Bun's engine gives up on it (as no match) after a second or so,
 * and then on every later line at once: only for deadlines well under that.
 */
const EVIL_LINE = `${"a".repeat(200_000)}b`;
/** Lines that are each slow but short of giving up: they hold a worker past every deadline here. */
const EVIL_LINES = Array<string>(2_000)
  .fill(`${"a".repeat(22)}b`)
  .join("\n");

void test("Markdown and HTML source match by line, in the order asked, with context", async (t) => {
  const service = serviceOf(t);
  const md = art("1", Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\r\n"));
  const html = art("2", "<p>\n<a href='line 10'>x</a>\n</p>", { format: "html" });
  await service.newest(opsOf([[md, html]]), PR_A, CTX, undefined);

  const found = await searchArtifacts(
    service.body,
    PR_A,
    [versionOf(html), versionOf(md)],
    parseQuery("LINE 10"),
  );

  assert.deepEqual(found, {
    matches: [
      {
        ...versionOf(html),
        line: 2,
        span: { start: 9, end: 16 },
        excerpt: { text: "<a href='line 10'>x</a>", start: 9, end: 16, partial: false },
        context: {
          from: 1,
          lines: ["<p>", "<a href='line 10'>x</a>", "</p>"],
          match: { start: 9, end: 16, partial: false },
        },
      },
      {
        ...versionOf(md),
        line: 10,
        span: { start: 0, end: 7 },
        excerpt: { text: "line 10", start: 0, end: 7, partial: false },
        context: {
          from: 4,
          lines: Array.from({ length: 13 }, (_, i) => `line ${i + 4}`),
          match: { start: 0, end: 7, partial: false },
        },
      },
    ],
    total: 2,
    notSearched: [],
  });
});

void test("matches are capped as code search's are, and all counted", async (t) => {
  const service = serviceOf(t);
  const first = art("1", "hit\n".repeat(MAX_RESULTS - 1));
  const second = art("2", "hit\n".repeat(10));
  await service.newest(opsOf([[second, first]]), PR_A, CTX, undefined);
  const found = await searchArtifacts(
    service.body,
    PR_A,
    [versionOf(first), versionOf(second)],
    parseQuery("hit"),
  );
  assert.equal(found.matches.length, MAX_RESULTS);
  assert.equal(found.total, MAX_RESULTS + 9);
  assert.deepEqual(
    [found.matches.at(-2)?.key, found.matches.at(-1)?.key, found.matches.at(-1)?.line],
    ["1", "2", 1],
  );
});

void test("evicted, too large and unsupported versions say so, and the provider is never asked", async (t) => {
  const service = serviceOf(t, createArtifactStore({ maxBytes: 1_000 }));
  const evicted = art("1", "needle");
  const large = art("2", `needle${"x".repeat(MAX_ARTIFACT_BODY_BYTES)}`);
  const other = art("3", "needle", { format: "unsupported" });
  const ops = opsOf([[evicted]]);
  await service.newest(ops, PR_A, CTX, undefined);
  const later = opsOf([[large, other]]);
  // Another PR's page takes the store's room.
  await service.newest(opsOf([[art("9", "y".repeat(2_000))]]), PR_B, CTX, undefined);
  await service.scoped(later, PR_A, CTX, undefined);
  ops.asked.length = 0;
  later.asked.length = 0;

  const found = await searchArtifacts(
    service.body,
    PR_A,
    [evicted, large, other].map(versionOf),
    parseQuery("needle"),
  );

  assert.deepEqual(found, {
    matches: [],
    total: 0,
    notSearched: [
      { ...versionOf(evicted), reason: "not-held" },
      { ...versionOf(large), reason: "too-large" },
      { ...versionOf(other), reason: "unsupported" },
    ],
  });
  assert.deepEqual([...ops.asked, ...later.asked], []);
});

void test("another PR's version, and one its key doesn't own, answer not-held whatever they are", async (t) => {
  const service = serviceOf(t);
  const mine = art("1", "needle mine");
  const theirs = art("2", "needle theirs");
  const theirsLarge = art("3", "x".repeat(MAX_ARTIFACT_BODY_BYTES + 1));
  const mineOdd = art("4", "needle", { format: "unsupported" });
  await service.newest(opsOf([[mine, mineOdd]]), PR_A, CTX, undefined);
  await service.newest(opsOf([[theirs, theirsLarge]]), PR_B, CTX, undefined);
  const asked = [
    versionOf(theirs),
    versionOf(theirsLarge),
    { key: "77", fingerprint: artifactFingerprint(mine) },
    { key: "77", fingerprint: artifactFingerprint(mineOdd) },
  ];
  const found = await searchArtifacts(service.body, PR_A, asked, parseQuery("needle"));
  assert.deepEqual(found, {
    matches: [],
    total: 0,
    notSearched: asked.map((version) => ({ ...version, reason: "not-held" })),
  });
  // Loading A's own list doesn't reach them either.
  const loaded = await load(service, opsOf([[mine, mineOdd]]), PR_A, asked, "needle");
  assert.deepEqual(loaded, found);
});

void test("a version held of a PR on one host is not found on the PR of that name on another", async (t) => {
  const service = serviceOf(t);
  const mine = art("1", "needle");
  const namesake = githubKey("octo/smoke#1", "ghe.example.com");
  await service.newest(opsOf([[mine]]), PR_A, CTX, undefined);
  const search = (prKey: ChangeKey) =>
    searchArtifacts(service.body, prKey, [versionOf(mine)], parseQuery("needle"));
  assert.equal((await search(PR_A)).total, 1);
  assert.deepEqual(await search(namesake), {
    matches: [],
    total: 0,
    notSearched: [{ ...versionOf(mine), reason: "not-held" }],
  });
});

void test("a 1 MB line's excerpt and context stay within their limits", async (t) => {
  const service = serviceOf(t);
  const long = "é".repeat(500_000);
  const one = art("1", `${long}\n${long}needle${long}\n${"\u{1f600}".repeat(1_000)}`);
  await service.newest(opsOf([[one]]), PR_A, CTX, undefined);
  const { matches } = await searchArtifacts(
    service.body,
    PR_A,
    [versionOf(one)],
    parseQuery("needle"),
  );
  const [match] = matches;
  assert.ok(match);
  assert.ok(match.excerpt.text.length <= 240);
  assert.equal(match.excerpt.text.slice(match.excerpt.start, match.excerpt.end), "needle");
  const { lines, from, match: at } = match.context;
  assert.deepEqual(
    lines.map((line) => line.length),
    [400, 400, 400],
  );
  assert.equal(lines[match.line - from]?.slice(at.start, at.end), "needle");
  // The excerpts are cut; the span is the whole line's.
  assert.deepEqual(match.span, { start: 500_000, end: 500_006 });
});

void test("a cancelled plain-text search stops", async (t) => {
  const service = serviceOf(t);
  const items = Array.from({ length: 50 }, (_, i) => art(String(i), "needle"));
  await service.newest(opsOf([items]), PR_A, CTX, undefined);
  const controller = new AbortController();
  let looked = 0;
  const searching = searchArtifacts(
    service.body,
    PR_A,
    items.map(versionOf),
    parseQuery("needle"),
    controller.signal,
  );
  // Another turn of the event loop gets in between artifacts.
  setImmediate(() => {
    looked += 1;
    controller.abort(new Error("superseded"));
  });
  await assert.rejects(searching, /superseded/);
  assert.equal(looked, 1);
});

void test("one long body lets other requests in, and stops when cancelled", async (t) => {
  const service = serviceOf(t);
  const blank = art("1", "\n".repeat(MAX_ARTIFACT_BODY_BYTES));
  await service.newest(opsOf([[blank]]), PR_A, CTX, undefined);
  const search = (signal?: AbortSignal) =>
    searchArtifacts(service.body, PR_A, [versionOf(blank)], parseQuery("needle"), signal);
  const turnsDuring = async (searching: Promise<ArtifactSearchPayload>): Promise<number> => {
    let turns = 0;
    let running = true;
    const turn = (): void => {
      turns += 1;
      if (running) setImmediate(turn);
    };
    setImmediate(turn);
    assert.equal((await searching).total, 0);
    running = false;
    return turns;
  };
  const matching = await turnsDuring(search());
  assert.ok(matching > 100, `${matching} turns of the event loop got in`);
  // Few enough lines to match in one turn: splitting them takes turns too.
  const wide = art("2", `${"x".repeat(500)}\n`.repeat(9_000));
  await service.newest(opsOf([[wide]]), PR_B, CTX, undefined);
  const splitting = await turnsDuring(
    searchArtifacts(service.body, PR_B, [versionOf(wide)], parseQuery("needle")),
  );
  assert.ok(splitting > 10, `${splitting} turns of the event loop got in`);

  const controller = new AbortController();
  let after = 0;
  const cancelAt = (): void => {
    after += 1;
    if (after === 5) controller.abort(new Error("superseded"));
    else setImmediate(cancelAt);
  };
  setImmediate(cancelAt);
  await assert.rejects(search(controller.signal), /superseded/);
});

void test("a body is split into the same lines wherever its pieces are cut", async (t) => {
  const service = serviceOf(t);
  const lines = Array.from({ length: 60_000 }, (_, i) => (i % 7 === 0 ? "" : `line ${i} \r x`));
  const mixed = art("1", lines.map((line, i) => line + (i % 2 ? "\r\n" : "\n")).join("") + "end");
  await service.newest(opsOf([[mixed]]), PR_A, CTX, undefined);
  for (const [text, at] of [
    ["line 59999", 59_999],
    ["line 30001", 30_001],
    ["end", 60_000],
  ] as const) {
    const { matches } = await searchArtifacts(
      service.body,
      PR_A,
      [versionOf(mixed)],
      parseQuery(text),
    );
    assert.equal(matches[0]?.line, at + 1, text);
    assert.deepEqual(matches[0]?.context.lines, [...lines, "end"].slice(at - 6, at + 7), text);
  }
});

void test("a load has one matching budget for all its pages, reading them apart", async (t) => {
  const service = serviceOf(t);
  // Each page takes a fraction of the budget, all of them several times it.
  const slow = Array<string>(4)
    .fill(`${"a".repeat(22)}b`)
    .join("\n");
  const pages = Array.from({ length: 10 }, (_, i) => [art(String(i), slow)]);
  const versions = pages.flat().map(versionOf);
  const found = await load(service, opsOf(pages), PR_A, versions, EVIL, undefined, 1_000);
  assert.equal(found.timedOut, true);
  assert.ok(found.notSearched.length > 0 && found.notSearched.length < 10);
  assert.ok(found.notSearched.every(({ reason }) => reason === "not-reached"));

  const quickPages = Array.from({ length: 4 }, (_, i) => [
    // Slow enough that a spent budget would end it.
    art(`q${i}`, `aaa\n${"a".repeat(20)}b`),
  ]);
  const ops = opsOf(quickPages);
  const waiting = {
    ...ops,
    artifactsPage: async (...args: Parameters<typeof ops.artifactsPage>) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return ops.artifactsPage(...args);
    },
  };
  const waited = await load(
    service,
    waiting,
    PR_B,
    quickPages.flat().map(versionOf),
    EVIL,
    undefined,
    1_000,
  );
  assert.equal(waited.timedOut, undefined);
  assert.equal(waited.total, 4);
});

void test("a body evicted within the list cache's window: search says so, load reads the list once", async (t) => {
  const service = serviceOf(t, createArtifactStore({ maxBytes: 1_000 }));
  const mine = art("1", "needle");
  const large = art("2", "x".repeat(MAX_ARTIFACT_BODY_BYTES + 1));
  const ops = opsOf([[mine, large]]);
  await service.newest(ops, PR_A, CTX, undefined);
  await service.newest(opsOf([[art("9", "y".repeat(2_000))]]), PR_B, CTX, undefined);
  assert.deepEqual(ops.asked, ["page 1"]);
  const versions = [mine, large].map(versionOf);

  const before = await searchArtifacts(service.body, PR_A, versions, parseQuery("needle"));
  assert.deepEqual(before.notSearched[0], { ...versionOf(mine), reason: "not-held" });
  assert.deepEqual(ops.asked, ["page 1"]);

  const loaded = await load(service, ops, PR_A, versions, "needle");
  assert.deepEqual(ops.asked, ["page 1", "page 1"]);
  assert.deepEqual(
    loaded.matches.map((m) => m.key),
    ["1"],
  );
  assert.deepEqual(loaded.notSearched, [{ ...versionOf(large), reason: "too-large" }]);
  // The version is held again, and the large one's omitted body says the same.
  const after = await searchArtifacts(service.body, PR_A, versions, parseQuery("needle"));
  assert.deepEqual(after, loaded);
});

void test("load matches each page before the next can evict it, in the order asked", async (t) => {
  const maxBytes = 1_000;
  const store = createArtifactStore({ maxBytes });
  const service = serviceOf(t, store);
  const pages = ["1", "2", "3"].map((id) => [art(id, `needle ${id}\n${"y".repeat(2_000)}`)]);
  const ops = opsOf(pages);
  const events: string[] = [];
  const onePage = 2_500;
  const watched = {
    ...ops,
    artifactsPage: async (...args: Parameters<typeof ops.artifactsPage>) => {
      events.push(`read ${args[1]}`);
      assert.ok(store.bytes() <= maxBytes + onePage, `${store.bytes()} bytes held`);
      return ops.artifactsPage(...args);
    },
  };
  const onPage = async (items: readonly ProviderArtifact[]) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    events.push(`done ${items.map((i) => i.id).join()}`);
  };
  await service.reload(watched, PR_A, onPage, undefined);
  assert.deepEqual(events, ["read 1", "done 1", "read 2", "done 2", "read 3", "done 3"]);

  const versions = pages.flat().map(versionOf).toReversed();
  const found = await load(service, ops, PR_A, versions, "needle");
  assert.deepEqual(
    found.matches.map((m) => m.key),
    ["3", "2", "1"],
  );
  assert.deepEqual(found.notSearched, []);
});

void test("load keeps the first matches in the order asked, across pages", async (t) => {
  const service = serviceOf(t);
  const first = art("1", "hit\n".repeat(MAX_RESULTS));
  const second = art("2", "hit\n".repeat(3));
  const found = await load(
    service,
    opsOf([[first], [second]]),
    PR_A,
    [versionOf(second), versionOf(first)],
    "hit",
  );
  assert.equal(found.total, MAX_RESULTS + 3);
  assert.equal(found.matches.length, MAX_RESULTS);
  assert.deepEqual(
    found.matches.slice(0, 4).map((m) => m.key),
    ["2", "2", "2", "1"],
  );
});

void test("a page revalidated by a 304 is handed over too", async (t) => {
  const service = serviceOf(t);
  const mine = art("1", "needle");
  const ops = opsOf([[mine]]);
  await service.newest(ops, PR_A, CTX, undefined);
  const found = await load(service, ops, PR_A, [versionOf(mine)], "needle");
  assert.equal(found.total, 1);
});

void test("load: a version gone upstream and a page that fails are not searched, the rest is", async (t) => {
  const service = serviceOf(t);
  const mine = art("1", "needle");
  const gone = art("2", "needle old");
  const beyond = art("3", "needle");
  const found = await load(
    service,
    opsOf([[mine], new Error("page 2 failed")]),
    PR_A,
    [gone, mine, beyond].map(versionOf),
    "needle",
  );
  assert.deepEqual(
    found.matches.map((m) => m.key),
    ["1"],
  );
  assert.deepEqual(found.notSearched, [
    { ...versionOf(gone), reason: "not-held" },
    { ...versionOf(beyond), reason: "not-held" },
  ]);
  // Page 1 failing is the read failing.
  await assert.rejects(
    load(service, opsOf([new Error("page 1 failed")]), PR_A, [versionOf(mine)], "needle"),
    /page 1 failed/,
  );
});

void test("a regex out of time keeps the earlier matches, and names what it didn't reach", async (t) => {
  quickDeadline(t, 400);
  const service = serviceOf(t);
  const fine = art("1", "aaa");
  const evil = art("2", EVIL_LINE);
  const unreached = art("3", "aaa");
  const nextPage = art("4", "aaa");
  const gone = art("5", "aaa");
  const versions = [fine, evil, unreached, nextPage, gone].map(versionOf);
  const ops = opsOf([[fine, evil, unreached], [nextPage]]);

  const loaded = await load(service, ops, PR_A, versions, EVIL);
  assert.equal(loaded.timedOut, true);
  assert.deepEqual(
    loaded.matches.map((m) => m.key),
    ["1"],
  );
  const left = [
    ...[evil, unreached, nextPage].map((a) => ({ ...versionOf(a), reason: "not-reached" })),
    { ...versionOf(gone), reason: "not-held" },
  ];
  assert.deepEqual(loaded.notSearched, left);

  const searched = await searchArtifacts(service.body, PR_A, versions, parseQuery(EVIL));
  assert.equal(searched.timedOut, true);
  assert.deepEqual(
    searched.matches.map((m) => m.key),
    ["1"],
  );
  // Both routes read alike: held, but out of time.
  assert.deepEqual(searched.notSearched, left);
});

void test("a load abandoned while it matches fails alone: whoever joined its list read is answered", async (t) => {
  quickDeadline(t, 30_000);
  const service = serviceOf(t);
  const evil = art("1", EVIL_LINES);
  const ops = opsOf([[evil], [art("2", "x")]]);
  const controller = new AbortController();
  const loading = load(service, ops, PR_A, [versionOf(evil)], EVIL, controller.signal);
  const joined = service.newest(ops, PR_A, CTX, undefined);
  setTimeout(() => controller.abort(new Error("the reader left")), 50);
  await assert.rejects(loading, /the reader left/);
  assert.equal((await joined).artifacts.length, 2);
  assert.deepEqual(ops.asked, ["page 1", "page 2"]);
});

// Over HTTP.

const wire = (over: Record<string, unknown> = {}) => ({
  id: 77,
  number: 4,
  type: "generic",
  name: "Review guide",
  body: "# Guide\nneedle",
  commit_oid: null,
  creator: { login: "octocat", type: "User" },
  updated_by_actor: { login: "octocat", type: "User" },
  created_at: "2026-12-15T19:40:00Z",
  updated_at: "2026-12-15T19:44:36Z",
  ...over,
});

const wireVersion = (item: ReturnType<typeof wire>) => ({
  key: String(item.id),
  fingerprint: artifactFingerprint(mapArtifact(item, "https://github.com", "octo/smoke", 1)!),
});

const ask = (
  pr: string,
  route: "search" | "load",
  versions: unknown,
  query: unknown = plainQuery("needle"),
): Promise<Response> =>
  fetch(`${pr}/artifacts/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ versions, query }),
  });

const read = async <T>(res: Response, status = 200): Promise<T> => {
  const text = await res.text();
  assert.equal(res.status, status, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  return JSON.parse(text) as T;
};

/** A server whose PR 1 has `items`, bound by its tab's first request, with no session open. */
const start = async (t: TestContext, items: readonly unknown[]) => {
  const s = await startWith(t, "purr-artifact-search-", {});
  s.gh.respondAlways("repos/octo/smoke/pulls/1/artifacts", (): FakeAnswer => ({
    status: 200,
    body: items,
  }));
  await read(await fetch(`${s.pr}/acting`));
  await s.gh.idle();
  return s;
};

void test("POST artifacts/search asks GitHub nothing: with no session open, and with a stale viewer", async (t) => {
  const item = wire();
  const s = await start(t, [item]);
  const versions = [wireVersion(item)];
  const quiet = async (what: string): Promise<ArtifactSearchPayload> => {
    const before = s.gh.requests().length;
    const found = await read<ArtifactSearchPayload>(await ask(s.pr, "search", versions));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await s.gh.idle();
    assert.equal(s.gh.requests().length, before, what);
    return found;
  };

  const cold = await quiet("with no session open");
  assert.equal(s.sessions.peekEntry(s.ref), undefined);
  assert.deepEqual(cold.notSearched, [{ ...versions[0], reason: "not-held" }]);

  const loaded = await read<ArtifactSearchPayload>(await ask(s.pr, "load", versions));
  assert.equal(loaded.total, 1);
  await s.gh.idle();
  const entry = s.sessions.peekEntry(s.ref);
  assert.ok(entry);
  entry.viewerStale = true;
  delete entry.lastViewerRefreshAttemptAt;
  assert.deepEqual(await quiet("with a stale viewer"), loaded);
  assert.equal(entry.lastViewerRefreshAttemptAt, undefined);
});

void test("typing in a code mode and previewing its results ask GitHub nothing, with a stale viewer", async (t) => {
  const s = await start(t, []);
  await read(await fetch(`${s.pr}/session`));
  await s.gh.idle();
  const entry = s.sessions.peekEntry(s.ref);
  assert.ok(entry);
  const file = `path=file.txt&rev=${s.head.oid}`;
  const reads: [string, RequestInit?][] = [
    ["search?q=line&mode=diff"],
    ["search?q=line&mode=repo"],
    [`lines?${file}&from=1&to=2`],
    [`highlight?${file}`],
    [
      "highlight/bulk",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sides: [{ path: "file.txt", rev: s.head.oid }] }),
      },
    ],
    [`repo/octo/smoke/lines?${file}&from=1&to=2`],
    [`repo/octo/smoke/highlight?${file}`],
  ];
  entry.viewerStale = true;
  for (const [route, init] of reads) {
    delete entry.lastViewerRefreshAttemptAt;
    const before = s.gh.requests().length;
    await read(await fetch(`${s.pr}/${route}`, init));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await s.gh.idle();
    assert.equal(s.gh.requests().length, before, route);
    assert.equal(entry.lastViewerRefreshAttemptAt, undefined, route);
  }
  // Every check still holds, and the next read of the PR's own data refreshes the viewer.
  for (const bad of ["path=file.txt&rev=nope", `path=../x&rev=${s.head.oid}`]) {
    const res = await fetch(`${s.pr}/lines?${bad}&from=1&to=2`);
    assert.equal(res.status, 400, await res.text());
  }
  const elsewhere = await fetch(`${s.pr}/repo/octo/other/lines?${file}&from=1&to=2`);
  assert.equal(elsewhere.status, 400, await elsewhere.text());
  await read(await fetch(`${s.pr}/session`));
  assert.notEqual(entry.lastViewerRefreshAttemptAt, undefined);
  await s.gh.idle();
});

void test("a slow regex leaves the server answering; both routes say it ran out of time", async (t) => {
  quickDeadline(t, 1_500);
  const fine = wire({ body: "aaa" });
  const evil = wire({ id: 78, number: 5, body: EVIL_LINES });
  const s = await start(t, [fine, evil]);
  await read(await fetch(`${s.pr}/artifacts/newest`));
  const versions = [fine, evil].map(wireVersion);
  let running = true;
  const answers = Promise.all([
    ask(s.pr, "search", versions, EVIL),
    ask(s.pr, "load", versions, EVIL),
  ]).finally(() => {
    running = false;
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await read(await fetch(`${s.pr}/session`));
  assert.equal(running, true, "answered while the regexes ran");
  for (const res of await answers) {
    const found = await read<ArtifactSearchPayload>(res);
    assert.equal(found.timedOut, true);
    assert.deepEqual(
      found.matches.map((m) => m.key),
      ["77"],
    );
  }
});

void test("a bad body is a 400 on both routes; as many versions as a list holds are not", async (t) => {
  const s = await start(t, []);
  const version = { key: "77", fingerprint: "f".repeat(22) };
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ ...version, key: String(i) }));
  assert.equal(MAX_LISTED_ARTIFACTS, 1_000);
  for (const route of ["search", "load"] as const) {
    const whole = await read<ArtifactSearchPayload>(await ask(s.pr, route, many(1_000)));
    assert.equal(whole.notSearched.length, 1_000);
    const bad: [string, unknown, unknown?][] = [
      ["too many", many(1_001)],
      ["fingerprint", [{ key: "77", fingerprint: "short" }]],
      ["key", [{ ...version, key: "../x" }]],
      ["not a list", version],
      ["not a version", [null]],
      ["long query", [version], plainQuery("x".repeat(201))],
      ["empty query", [version], plainQuery("")],
      ["invalid regex", [version], regex("(")],
      ["not a query", [version], "needle"],
      ["no options", [version], { text: "needle" }],
    ];
    for (const [what, versions, query] of bad) {
      const res = await ask(s.pr, route, versions, query);
      assert.equal(res.status, 400, `${route}, ${what}: ${await res.text()}`);
    }
  }
});

void test("a version named twice is searched once, on both routes", async (t) => {
  const item = wire();
  const s = await start(t, [item]);
  const gone = { key: "78", fingerprint: "g".repeat(22) };
  const versions = [wireVersion(item), gone, wireVersion(item), gone];
  for (const route of ["load", "search"] as const) {
    const found = await read<ArtifactSearchPayload>(await ask(s.pr, route, versions));
    assert.equal(found.total, 1, route);
    assert.equal(found.matches.length, 1, route);
    assert.deepEqual(found.notSearched, [{ ...gone, reason: "not-held" }], route);
  }
});

void test("an identity switch while matching runs refuses the old answer", async (t) => {
  quickDeadline(t, 1_000);
  const evil = wire({ body: `aaa\n${EVIL_LINES}` });
  for (const route of ["search", "load"] as const) {
    const s = await start(t, [evil]);
    await read(await fetch(`${s.pr}/artifacts/newest`));
    const asked = ask(s.pr, route, [wireVersion(evil)], EVIL);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await moveDefault(s.gh, "monalisa");
    const refused = await read<{ code?: string }>(await asked, 409);
    assert.equal(refused.code, "binding-gone", route);
    assert.equal(Object.hasOwn(refused, "matches"), false);
  }
});

void test("over HTTP, another PR's held version answers as an unknown one, on both routes", async (t) => {
  const s = await startTwoIdentities(t, "purr-artifact-search-cross-");
  const mine = wire();
  const theirs = wire({ body: "private needle" });
  for (const [number, item] of [
    [1, mine],
    [2, theirs],
  ] as const) {
    s.gh.respondAlways(`repos/octo/smoke/pulls/${number}/artifacts`, (): FakeAnswer => ({
      status: 200,
      body: [item],
    }));
  }
  await read(await fetch(`${s.pr2}/artifacts/newest`));
  const own = await read<ArtifactSearchPayload>(await ask(s.pr2, "search", [wireVersion(theirs)]));
  assert.equal(own.total, 1);
  for (const route of ["search", "load"] as const) {
    const cross = await read<ArtifactSearchPayload>(await ask(s.pr1, route, [wireVersion(theirs)]));
    assert.deepEqual(cross, {
      matches: [],
      total: 0,
      notSearched: [{ ...wireVersion(theirs), reason: "not-held" }],
    });
  }
});
