import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlobPayload, DiffResponse, MarksPayload, PrRefPayload } from "@purr/api-types";

import { runExclusive, refreshKey } from "./lib/inflight.ts";
import {
  fileData,
  generations,
  readyFile,
  readyScope,
  sameGenerations,
  type NavInputs,
} from "./navReady.ts";
import {
  diffQueryOptions,
  marksQueryOptions,
  prBlobQuery,
  rangeViewKey,
  sessionKey,
} from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { useUi } from "./store.ts";
import { makeFile, makeRangeView, makeSession, resetUi } from "./test/fixtures.tsx";

const pr: PrRefPayload = {
  locator: "L1",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
};
const head: NavInputs = { pr, scope: "head", context: 3, hideWhitespace: false, view: "unified" };
const range: NavInputs = { ...head, scope: `${"a".repeat(40)}..${"b".repeat(40)}` };
const file = makeFile("a.ts", { additions: 1, deletions: 0 });

const diff = (right = "H"): DiffResponse => ({
  revs: { left: "B", right },
  whitespaceOnly: false,
  files: [
    {
      path: "a.ts",
      oldPath: null,
      oldBlob: "o".repeat(40),
      newBlob: "n".repeat(40),
      status: "modified",
      binary: false,
      displayPath: null,
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "x" },
            { type: "add", oldNumber: null, newNumber: 2, text: "y" },
          ],
        },
      ],
    },
  ],
});
const marks = (headRev = "H", newLines: number[] = []): MarksPayload => ({
  base: "B",
  head: headRev,
  coverage: { "a.ts": { newLines, oldLines: [] } },
  stamp: { epoch: 1, revision: 1 },
  identity: "m-id",
  complete: true,
  mode: "shown",
});

/** Routes fetch by URL fragment; a route is a payload, or a status (with a payload) to fail with. */
type Route = { status?: number; body: unknown };
const routes = new Map<string, Route[]>();
const calls: string[] = [];
const route = (fragment: string, ...answers: Route[]): void => {
  routes.set(fragment, answers);
};
const fetchStub = vi.fn((url: string) => {
  calls.push(url);
  for (const [fragment, answers] of routes) {
    if (!url.includes(fragment)) continue;
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    const status = answer.status ?? 200;
    return Promise.resolve({
      ok: status < 400,
      status,
      json: () => Promise.resolve(answer.body),
    });
  }
  return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
});

beforeEach(() => {
  resetUi();
  queryClient.clear();
  routes.clear();
  calls.length = 0;
  vi.stubGlobal("fetch", fetchStub);
  queryClient.setQueryData(sessionKey(pr), makeSession());
});
afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
});

const count = (fragment: string): number => calls.filter((url) => url.includes(fragment)).length;

describe("readyScope", () => {
  it("is ready at once for head", async () => {
    expect(await readyScope(head)).toBe("ready");
  });

  it("waits out a refresh in flight", async () => {
    let finish!: () => void;
    const refresh = runExclusive(
      refreshKey(pr),
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    let settled = false;
    const ready = readyScope(head).then((r) => {
      settled = true;
      return r;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await refresh;
    expect(await ready).toBe("ready");
  });

  it("fetches a fetched scope's view it does not have", async () => {
    route("/range", { body: makeRangeView() });
    expect(await readyScope(range)).toBe("ready");
    expect(count("/range")).toBe(1);
  });

  it("does not trust a view that errored while keeping its old data", async () => {
    queryClient.setQueryData(rangeViewKey(pr, "unbound", range.scope, "shown"), makeRangeView());
    route("/range", { status: 500, body: { error: "boom" } });
    await queryClient
      .fetchQuery({
        queryKey: rangeViewKey(pr, "unbound", range.scope, "shown"),
        queryFn: () => Promise.reject(new Error("x")),
        staleTime: 0,
      })
      .catch(() => undefined);
    expect(
      queryClient.getQueryState(rangeViewKey(pr, "unbound", range.scope, "shown"))?.status,
    ).toBe("error");
    expect(await readyScope(range)).toEqual({ failed: "unavailable" });
    expect(count("/range")).toBe(4);
  });

  it("calls a view the server refuses refused, with its status", async () => {
    route("/range", { status: 404, body: { error: "no such range" } });
    expect(await readyScope(range)).toEqual({ failed: "refused", status: 404 });
  });
});

describe("fileData and readyFile", () => {
  const diffKey = diffQueryOptions(pr, "unbound", "head", "a.ts", 3, false).queryKey;
  const marksKey = marksQueryOptions(pr, "unbound", "head", "shown").queryKey;

  it("is ready when the diff and marks agree on revisions", () => {
    queryClient.setQueryData(diffKey, diff());
    queryClient.setQueryData(marksKey, marks());
    expect(fileData(head, file)).toEqual({
      state: "ready",
      rows: ["RIGHT:1", "RIGHT:2"],
      targets: ["RIGHT:2"],
      whitespaceOnly: false,
    });
  });

  it("stops at lines a check with whitespace hidden did not show", () => {
    queryClient.setQueryData(sessionKey(pr), { ...makeSession(), mode: "hidden" });
    queryClient.setQueryData(diffKey, diff());
    queryClient.setQueryData(marksKey, { ...marks(), coverage: {} });
    const checked = { ...file, reviewed: true };
    expect(fileData(head, checked)).toMatchObject({ targets: ["RIGHT:2"] });
    queryClient.setQueryData(sessionKey(pr), { ...makeSession(), mode: "shown" });
    expect(fileData(head, checked)).toMatchObject({ targets: [] });
  });

  it("derives a file's rows once per diff and marks payload", () => {
    queryClient.setQueryData(diffKey, diff());
    queryClient.setQueryData(marksKey, marks());
    const first = fileData(head, file);
    expect(fileData(head, file)).toBe(first);
    queryClient.setQueryData(marksKey, marks("H", [2]));
    expect(fileData(head, file)).not.toBe(first);
    expect(fileData(head, file)).toMatchObject({ targets: [] });
  });

  it("is not ready once a refresh invalidated the diff", async () => {
    queryClient.setQueryData(diffKey, diff());
    queryClient.setQueryData(marksKey, marks());
    await queryClient.invalidateQueries({ queryKey: diffKey, refetchType: "none" });
    expect(fileData(head, file)).toEqual({ state: "unloaded" });
  });

  it("is not ready, never 'all unreviewed', while marks are at other revisions", () => {
    queryClient.setQueryData(diffKey, diff());
    queryClient.setQueryData(marksKey, marks("OLD"));
    expect(fileData(head, file)).toEqual({ state: "unloaded" });
  });

  it("fetches what is missing", async () => {
    route("/diff", { body: diff() });
    route("/marks", { body: marks("H", [2]) });
    expect(await readyFile(head, file)).toBe("ready");
    expect(fileData(head, file)).toMatchObject({ targets: [] });
  });

  // The rendered Markdown view shows only a notice for a side past the server's size limit.
  it("is ready with no rows for a rendered Markdown file whose side is too large", () => {
    const md = makeFile("a.md", { additions: 1, deletions: 0 });
    const mdDiff = diff();
    mdDiff.files[0] = { ...mdDiff.files[0]!, path: "a.md", oldPath: "a.md" };
    useUi.setState({ markdownDiffMode: "rendered" });
    queryClient.setQueryData(
      diffQueryOptions(pr, "unbound", "head", "a.md", 3, false).queryKey,
      mdDiff,
    );
    queryClient.setQueryData(marksKey, {
      ...marks(),
      coverage: { "a.md": { newLines: [], oldLines: [] } },
    });
    const sized = { owner: "octo", repo: "purr", oid: "x", path: "a.md", size: 6_000_000 };
    const before: BlobPayload = {
      ...sized,
      rev: "B",
      content: "# a\n",
      lines: ["# a"],
      totalLines: 1,
      binary: false,
    };
    const after: BlobPayload = { ...sized, rev: "H", tooLarge: true };
    queryClient.setQueryData(prBlobQuery(pr, "unbound", "a.md", "B").queryKey, before);
    queryClient.setQueryData(prBlobQuery(pr, "unbound", "a.md", "H").queryKey, after);
    expect(fileData(head, md)).toEqual({
      state: "ready",
      rows: [],
      targets: [],
      whitespaceOnly: false,
    });
  });

  it("refetches marks once on a mismatch, then gives up", async () => {
    queryClient.setQueryData(diffKey, diff());
    route("/marks", { body: marks("OLD") });
    expect(await readyFile(head, file)).toBe("failed");
    expect(count("/marks")).toBe(2);
  });
});

describe("generations", () => {
  it("change when a session is adopted, not when the composed session is re-read", () => {
    const before = generations(head);
    expect(sameGenerations(before, generations(head))).toBe(true);
    // An equal payload keeps its identity (structural sharing): only a real change is a new session.
    queryClient.setQueryData(sessionKey(pr), makeSession());
    expect(sameGenerations(before, generations(head))).toBe(true);
    queryClient.setQueryData(sessionKey(pr), { ...makeSession(), sinceRevs: ["c".repeat(40)] });
    expect(sameGenerations(before, generations(head))).toBe(false);
  });

  it("change when markdownDiffMode flips mid-navigation", () => {
    const before = generations(head);
    useUi.setState({ markdownDiffMode: "raw" });
    expect(sameGenerations(before, generations(head))).toBe(false);
  });
});
