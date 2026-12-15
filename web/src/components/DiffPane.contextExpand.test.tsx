// The diff pane expands context around a thread on an unchanged line the
// context setting left out (GitHub's behaviour), in the head scope and in a
// commit scope, and says exactly why the genuinely unplaceable ones stay out.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { BlobLinesPayload, LineMapPayload, ReviewPayload } from "@purr/api-types";

import { retryThreadPlacement } from "../actions.ts";
import { isInflight, placementRetryKey } from "../lib/inflight.ts";
import { blobLinesKey, diffKey, marksKey, notesKey, reviewKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
  seedSession,
  diffAt,
} from "../test/fixtures.tsx";
import { DiffPane, unplacedReasonText } from "./DiffPane.tsx";

const C1 = "c1oid";
const PATH = "src/widget.ts";

/** Head diff at context 3: one hunk, new 4..9 (line 6 inserted). */
const HEAD_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      displayPath: PATH,
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "fn a()",
          oldStart: 4,
          newStart: 4,
          lines: [
            { type: "context", oldNumber: 4, newNumber: 4, text: "L4" },
            { type: "context", oldNumber: 5, newNumber: 5, text: "L5" },
            { type: "add", oldNumber: null, newNumber: 6, text: "L6" },
            { type: "context", oldNumber: 6, newNumber: 7, text: "L7" },
            { type: "context", oldNumber: 7, newNumber: 8, text: "L8" },
            { type: "context", oldNumber: 8, newNumber: 9, text: "L9" },
          ],
        },
      ],
    },
  ],
};

/** C1's own diff: C1 lacks head's lines 6-7 (a later commit inserted them). */
const C1_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      ...HEAD_DIFF.files[0]!,
      hunks: [
        {
          header: "fn a()",
          oldStart: 2,
          newStart: 2,
          lines: [
            { type: "context", oldNumber: 2, newNumber: 2, text: "L2" },
            { type: "add", oldNumber: null, newNumber: 3, text: "c1 change" },
            { type: "context", oldNumber: 3, newNumber: 4, text: "L4" },
          ],
        },
      ],
    },
  ],
};

/** A binary file's diff: `binary: true` and NO hunks — no rows to place on. */
const BIN = "logo.png";
const BINARY_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: BIN,
      path: BIN,
      displayPath: BIN,
      status: "modified",
      binary: true,
      additions: 0,
      deletions: 0,
      hunks: [],
    },
  ],
};

const HEAD_TO_C1: LineMapPayload = {
  status: "mapped",
  hunks: [{ fromStart: 6, fromCount: 2, toStart: 5, toCount: 0 }],
};

const session = makeSession({
  base: "base-sha",
  head: "head-sha",
  mode: "hidden",
  commits: [
    {
      oid: C1,
      short: "c1oid00",
      author: "octocat",
      date: "2026-08-30",
      subject: "add widget core",
      body: "",
      files: [makeFile(PATH, { blob: "blob-at-c1" })],
      reviewedCount: 0,
      fileCount: 1,
      mode: "shown" as const,
      checks: null,
      left: "parent",
      baseline: "exact" as const,
      resolution: "fixture-exact",
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    },
  ],
  headFiles: [makeFile(PATH, { blob: "blob-at-head" })],
});

/** The same PR with the binary file in its head files too. */
const binarySession = {
  ...session,
  headFiles: [...session.headFiles, makeFile(BIN, { blob: "blob-logo" })],
};

/**
 * Answers GET .../lines from a 40-line blob ("L<n>", or "c1:L<n>" for C1) and
 * GET .../linemap. Any range named in `fail.ranges` ("17-23") answers 400 the
 * way the real route does for a region wider than its cap (or a restarted
 * server); empty the list to let a retry succeed.
 */
const stubFetch = (requested: string[], fail: { ranges: string[] } = { ranges: [] }): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/lines?")) {
        const params = new URL(url, "http://x").searchParams;
        const from = Number(params.get("from"));
        const to = Math.min(Number(params.get("to")), 40);
        const rev = params.get("rev") ?? "";
        requested.push(`lines ${rev} ${from}-${to}`);
        if (fail.ranges.includes(`${from}-${to}`)) {
          return Promise.resolve({
            ok: false,
            status: 400,
            json: () => Promise.resolve({ error: "from..to must span 2000 lines or fewer" }),
          });
        }
        const payload: BlobLinesPayload = {
          rev,
          path: params.get("path") ?? "",
          from,
          to,
          lines: Array.from({ length: to - from + 1 }, (_, i) =>
            rev === C1
              ? `c1:L${from + i}`
              : rev === "base-sha"
                ? `old:L${from + i}`
                : rev === "other-base"
                  ? `other:L${from + i}`
                  : `L${from + i}`,
          ),
        };
        return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
      }
      if (url.includes("/linemap?")) {
        requested.push("linemap");
        return Promise.resolve({ ok: true, json: () => Promise.resolve(HEAD_TO_C1) });
      }
      if (url.includes("/marks")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              base: "base-sha",
              head: "head-sha",
              coverage: {},
              mode: "hidden",
              stamp: { epoch: 1, revision: 1 },
              complete: true,
              identity: "",
            }),
        });
      }
      if (url.includes("/review")) {
        const review =
          queryClient.getQueryData<ReviewPayload>(reviewKey(fixtureRef)) ?? emptyReview;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(review) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
    }),
  );
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderScope = (
  scope: string,
  diff: unknown,
  threads: ReturnType<typeof makeThread>[],
  options: { path?: string; session?: typeof session } = {},
): void => {
  const path = options.path ?? PATH;
  seedSession(queryClient, fixtureRef, options.session ?? session);
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads }));
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(marksKey(fixtureRef, "unbound", scope, "hidden"), {
    base: "base-sha",
    head: "head-sha",
    coverage: {},
    mode: "hidden",
    stamp: { epoch: 1, revision: 1 },
    complete: true,
    identity: "",
  });
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", scope, path, 3, true),
    diffAt(queryClient, scope, diff),
  );
  render(<DiffPane />, { wrapper });
};

const rowText = (rightKey: string): string | null =>
  document.querySelector(`tr[data-right-key="${rightKey}"] .code-body`)?.textContent ?? null;
const threadUnder = (rightKey: string): string | null => {
  const next = document.querySelector(`tr[data-right-key="${rightKey}"]`)?.nextElementSibling;
  return next?.classList.contains("comment-row") ? (next.textContent ?? "") : null;
};

describe("context expansion around a thread on an unchanged line", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  describe("head scope", () => {
    beforeEach(() =>
      resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "unified" }),
    );

    it("renders the thread under its line inside a spliced ±3 hunk, not in the unplaced block", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      renderScope("head", HEAD_DIFF, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      await screen.findByText("L4");
      // Before the rows arrive the thread is "still locating", never listed as unplaced.
      expect(document.querySelector("[data-unplaced-reason]")).toBeNull();
      await waitFor(() => expect(threadUnder("RIGHT:20")).toContain("a comment"));
      expect(requested).toEqual(["lines head-sha 17-23"]);
      expect(rowText("RIGHT:20")).toContain("L20");
      expect(rowText("RIGHT:17")).toContain("L17");
      expect(rowText("RIGHT:23")).toContain("L23");
      expect(document.querySelector('tr[data-right-key="RIGHT:16"]')).toBeNull();
      // The spliced hunk announces itself; the original hunk head is untouched.
      const heads = [...document.querySelectorAll("tr.hunk-head")].map((tr) => tr.textContent);
      expect(heads).toHaveLength(2);
      expect(heads[0]).toContain("fn a()");
      expect(heads[1]).toContain("context expanded around a comment");
      expect(document.querySelector("[data-unplaced-threads]")).toBeNull();
    });

    it("a thread inside an existing hunk's margin extends that hunk — no duplicate rows", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      renderScope("head", HEAD_DIFF, [makeThread({ id: "T", line: 11, side: "RIGHT" })]);
      await waitFor(() => expect(threadUnder("RIGHT:11")).toContain("a comment"));
      expect(document.querySelectorAll("tr.hunk-head")).toHaveLength(1);
      const rows = [...document.querySelectorAll("tr[data-right-key]")].map((tr) =>
        tr.getAttribute("data-right-key"),
      );
      expect(rows).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((n) => `RIGHT:${n}`));
    });
  });

  describe("with whitespace hidden (split)", () => {
    beforeEach(() =>
      resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "split" }),
    );

    // An unchanged-looking line may be re-indented when whitespace is hidden:
    // a spliced row's old cell shows the base blob's own text, as the server's
    // context rows do (`oldText`), so its marks and find match what it shows.
    it("splices each row's old side from the base blob, once both sides have loaded", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      const diff = { ...HEAD_DIFF, files: [{ ...HEAD_DIFF.files[0]!, whitespace: "hidden" }] };
      renderScope("head", diff, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      await waitFor(() => expect(threadUnder("RIGHT:20")).toContain("a comment"));
      expect(requested.toSorted()).toEqual(["lines base-sha 16-22", "lines head-sha 17-23"]);
      const cell = (side: "LEFT" | "RIGHT"): string | null =>
        document.querySelector(
          `tr[data-right-key="RIGHT:20"] [data-code-cell][data-side="${side}"]`,
        )?.textContent ?? null;
      expect(cell("LEFT")).toContain("old:L19");
      expect(cell("RIGHT")).toContain("L20");

      // Another comparison ending at the same head (a since-review scope's
      // base): the same new rows over another base's, of the same length,
      // already cached, so no loading state in between tells them apart.
      const otherLines: BlobLinesPayload = {
        rev: "other-base",
        path: PATH,
        from: 16,
        to: 22,
        lines: Array.from({ length: 7 }, (_, i) => `other:L${16 + i}`),
      };
      queryClient.setQueryData(
        blobLinesKey(fixtureRef, "unbound", "other-base", PATH, 16, 22),
        otherLines,
      );
      await act(async () => {
        queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, true), {
          ...diffAt(queryClient, "head", diff),
          revs: { left: "other-base", right: "head-sha" },
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      await waitFor(() => expect(cell("LEFT")).toContain("other:L19"));
    });
  });

  describe("with whitespace hidden, offline (split)", () => {
    beforeEach(() =>
      resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "split" }),
    );
    afterEach(() => onlineManager.setOnline(true));

    // The new side's rows are cached; the old side's read waits on the network.
    // That read is not failed, but nothing will come of it while offline: the
    // rows splice without it, and take its text once it arrives.
    it("splices the cached new side while the old side's read is paused, then takes it", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      queryClient.setQueryData(blobLinesKey(fixtureRef, "unbound", "head-sha", PATH, 17, 23), {
        rev: "head-sha",
        path: PATH,
        from: 17,
        to: 23,
        lines: Array.from({ length: 7 }, (_, i) => `L${17 + i}`),
      } satisfies BlobLinesPayload);
      onlineManager.setOnline(false);
      const diff = { ...HEAD_DIFF, files: [{ ...HEAD_DIFF.files[0]!, whitespace: "hidden" }] };
      renderScope("head", diff, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      await waitFor(() => expect(threadUnder("RIGHT:20")).toContain("a comment"));
      const left = (): string | null =>
        document.querySelector(`tr[data-right-key="RIGHT:20"] [data-code-cell][data-side="LEFT"]`)
          ?.textContent ?? null;
      expect(left()).toContain("L20");
      // Back online, the old side's read resumes; hold its answer. The rows
      // already showing stay, the thread with them, until it arrives.
      const answered = globalThis.fetch;
      let asked = false;
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (!url.includes("rev=base-sha")) return answered(url);
          asked = true;
          return held.then(() => answered(url));
        }),
      );
      act(() => onlineManager.setOnline(true));
      await waitFor(() => expect(asked).toBe(true));
      for (let i = 0; i < 5; i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        expect(threadUnder("RIGHT:20")).toContain("a comment");
        expect(left()).toContain("L20");
      }
      release();
      await waitFor(() => expect(left()).toContain("old:L19"));
      expect(threadUnder("RIGHT:20")).toContain("a comment");
    });
  });

  describe("commit scope", () => {
    beforeEach(() =>
      resetUi({ scope: C1, path: PATH, hideWhitespace: true, booted: true, view: "unified" }),
    );

    it("expands around the MAPPED line (head 20 → C1 18) with rows from C1's blob", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      renderScope(C1, C1_DIFF, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      await waitFor(() => expect(threadUnder("RIGHT:18")).toContain("a comment"));
      expect(rowText("RIGHT:18")).toContain("c1:L18");
      expect(requested).toEqual(["linemap", `lines ${C1} 15-21`]);
      expect(threadUnder("RIGHT:20")).toBeNull();
    });

    it("a thread on code that isn't in this commit stays in the block, and the block says so by name", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      // Head's line 6 was inserted after C1 — the map has no line for it.
      renderScope(C1, C1_DIFF, [makeThread({ id: "T", line: 6, side: "RIGHT" })]);
      const reason = await screen.findByText(/This line isn't in commit c1oid00/);
      expect(reason.hasAttribute("data-unplaced-reason")).toBe(true);
      expect(screen.getByText(/1 comment thread on lines not in this view/)).toBeTruthy();
      expect(requested).toEqual(["linemap"]);
    });
  });

  describe("when the context rows can't be had", () => {
    beforeEach(() =>
      resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "unified" }),
    );

    it("a FAILED /lines request lists the thread with the failure said out loud, and the Retry actually retries", async () => {
      const requested: string[] = [];
      const fail = { ranges: ["17-23"] };
      stubFetch(requested, fail);
      renderScope("head", HEAD_DIFF, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      // The region 400s (a restarted server, a blip, or a range wider than the
      // route's cap). Nothing ever resolves that query again — `retry: false`,
      // `staleTime: Infinity` — so the thread must NOT be left mid-air.
      const reason = await screen.findByText(/the request for the context rows around it failed/);
      expect(reason.hasAttribute("data-unplaced-reason")).toBe(true);
      expect(requested).toEqual(["lines head-sha 17-23"]);
      expect(screen.getByText(/1 comment thread on lines not in this view/)).toBeTruthy();
      expect(document.querySelector("[data-unplaced-pending]")).toBeNull();
      expect(screen.queryByText(/still locating/)).toBeNull();
      // The sentence promises a retry; the button has to deliver one.
      fail.ranges = [];
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      });
      await waitFor(() => expect(threadUnder("RIGHT:20")).toContain("a comment"));
      expect(rowText("RIGHT:20")).toContain("L20");
      expect(document.querySelector("[data-unplaced-threads]")).toBeNull();
      expect(document.querySelector("[data-unplaced-failed]")).toBeNull();
      expect(requested).toEqual(["lines head-sha 17-23", "lines head-sha 17-23"]);
    });

    it("the failure and its Retry are ANNOUNCED and outside the collapsed block — not buried in it", async () => {
      const requested: string[] = [];
      stubFetch(requested, { ranges: ["17-23"] });
      renderScope("head", HEAD_DIFF, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      const live = await waitFor(() => {
        const node = document.querySelector("[data-unplaced-failed]");
        expect(node).not.toBeNull();
        return node!;
      });
      // A screen reader hears the count and finds the way out without having
      // to open a `<details>` whose summary never mentions a failure.
      expect(live.getAttribute("role")).toBe("status");
      expect(live.getAttribute("aria-live")).toBe("polite");
      expect(live.textContent).toContain("1 comment thread couldn't be located");
      expect(live.querySelector("button")?.textContent).toContain("Retry");
      const details = document.querySelector("details[data-unplaced-threads]")!;
      expect(details.contains(live)).toBe(false);
      expect(details.hasAttribute("open")).toBe(false);
    });

    it("Retry re-requests ONLY the failed region — a region that loaded keeps its rows and its thread", async () => {
      const requested: string[] = [];
      const fail = { ranges: ["27-33"] };
      stubFetch(requested, fail);
      renderScope("head", HEAD_DIFF, [
        makeThread({ id: "OK", line: 20, side: "RIGHT" }),
        makeThread({ id: "BAD", line: 30, side: "RIGHT" }),
      ]);
      await waitFor(() => expect(threadUnder("RIGHT:20")).toContain("a comment"));
      await screen.findByText(/the request for the context rows around it failed/);
      expect(requested).toEqual(["lines head-sha 17-23", "lines head-sha 27-33"]);
      fail.ranges = [];
      // Synchronously after the gesture: the loaded region's rows must still be
      // in hand. Resetting every range (rather than only the errored ones)
      // discards this one here, un-placing a thread that was already on its row.
      const loaded = blobLinesKey(fixtureRef, "unbound", "head-sha", PATH, 17, 23);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(queryClient.getQueryData(loaded)).toBeDefined();
      expect(rowText("RIGHT:20")).toContain("L20");
      expect(threadUnder("RIGHT:20")).toContain("a comment");
      await waitFor(() => expect(threadUnder("RIGHT:30")).toContain("a comment"));
      expect(requested).toEqual([
        "lines head-sha 17-23",
        "lines head-sha 27-33",
        "lines head-sha 27-33",
      ]);
    });

    it("two overlapping Retries are ONE gesture — the second joins the first, and the button says so", async () => {
      const requested: string[] = [];
      const fail = { ranges: ["17-23"] };
      stubFetch(requested, fail);
      renderScope("head", HEAD_DIFF, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      await screen.findByText(/the request for the context rows around it failed/);
      fail.ranges = [];
      const key = placementRetryKey(fixtureRef);
      // Issued twice with nothing awaited in between — a double-click, or
      // Enter-on-focus plus a click. The second must JOIN the first (the
      // registry's guarantee), not start a second round of requests; disabling
      // the button alone would not cover the keyboard path.
      let first: Promise<void> | null = null;
      await act(async () => {
        first = retryThreadPlacement();
        const second = retryThreadPlacement();
        expect(second).toBe(first);
        expect(isInflight(key)).toBe(true);
        await first;
      });
      expect(first).not.toBeNull();
      expect(isInflight(key)).toBe(false);
      await waitFor(() => expect(threadUnder("RIGHT:20")).toContain("a comment"));
      expect(requested).toEqual(["lines head-sha 17-23", "lines head-sha 17-23"]);
    });

    it("the Retry button is disabled while its own gesture runs (same key the action holds)", async () => {
      const requested: string[] = [];
      const fail = { ranges: ["17-23"] };
      stubFetch(requested, fail);
      renderScope("head", HEAD_DIFF, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      await screen.findByText(/the request for the context rows around it failed/);
      fail.ranges = [];
      const button = screen.getByRole("button", { name: "Retry" });
      fireEvent.click(button);
      expect(button.hasAttribute("disabled")).toBe(true);
      await waitFor(() => expect(threadUnder("RIGHT:20")).toContain("a comment"));
    });

    it("a LINE thread on a BINARY file is listed as such — no rows are fetched for a blob of bytes", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      resetUi({ scope: "head", path: BIN, hideWhitespace: true, booted: true, view: "unified" });
      renderScope(
        "head",
        BINARY_DIFF,
        [makeThread({ id: "T", path: BIN, line: 20, side: "RIGHT" })],
        {
          path: BIN,
          session: binarySession,
        },
      );
      // `hunks` is [] for a binary file, so the thread is "placed but has no
      // row" — but the binary branch renders no table at all, so it can only
      // be reported here.
      const reason = await screen.findByText(/This file is binary in the PR's current diff/);
      expect(reason.hasAttribute("data-unplaced-reason")).toBe(true);
      expect(screen.getByText(/1 comment thread on lines not in this view/)).toBeTruthy();
      expect(requested).toEqual([]);
      expect(screen.queryByText(/still locating/)).toBeNull();
    });
  });
});

/**
 * Each reason's sentence claims only what that reason establishes — the block
 * is the only place a reader learns WHY a comment isn't on a row, so an
 * overclaiming sentence is a wrong answer.
 */
describe("the unplaced block's sentences", () => {
  const thread = makeThread({ originalCommit: "c0ffee1234567890" });
  const say = (reason: Parameters<typeof unplacedReasonText>[0]): string =>
    unplacedReasonText(reason, thread, "head", session);

  it("a failed context-row fetch is not 'past the end of the file'", () => {
    expect(say("lines-failed")).toMatch(/context rows around it failed/);
    expect(say("lines-failed")).not.toMatch(/whitespace|past the end|ends before/);
    // …and the blob-really-has-no-such-line case says THAT, and nothing about
    // the whitespace setting or a failed request.
    expect(say("no-blob")).toMatch(/ends before that line, or that version couldn't be read/);
    expect(say("no-blob")).not.toMatch(/whitespace|failed/);
  });

  it("a binary file and a deleted file each say so, rather than 'hidden by the whitespace setting'", () => {
    expect(say("binary-file")).toMatch(/binary in the PR's current diff/);
    expect(say("deleted-file")).toMatch(/deletes this file/);
    for (const reason of ["binary-file", "deleted-file"] as const) {
      expect(say(reason)).not.toMatch(/whitespace|past the end/);
    }
  });

  it("only a genuinely outdated thread is called outdated", () => {
    expect(say("left-outdated")).toMatch(/^Outdated/);
    expect(say("left-no-line")).not.toMatch(/[Oo]utdated/);
    expect(say("left-no-line")).toMatch(/without a line number/);
  });

  it("outdated-elsewhere names the last touching commit when originalCommit did not modify the file", () => {
    const customSession = makeSession({
      commits: [
        {
          oid: "c111",
          short: "c111000",
          author: "octocat",
          date: "2026-08-30",
          subject: "first",
          body: "",
          files: [makeFile("src/widget.ts")],
          reviewedCount: 0,
          fileCount: 1,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: {
            handwritten: { additions: 0, deletions: 0 },
            generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
            suffixes: [],
          },
        },
        {
          oid: "c222",
          short: "c222000",
          author: "octocat",
          date: "2026-08-31",
          subject: "merge",
          body: "",
          files: [makeFile("other.ts")],
          reviewedCount: 0,
          fileCount: 1,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: {
            handwritten: { additions: 0, deletions: 0 },
            generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
            suffixes: [],
          },
        },
      ],
    });
    const mergeThread = makeThread({ originalCommit: "c222", path: "src/widget.ts" });
    const text = unplacedReasonText("outdated-elsewhere", mergeThread, "head", customSession);
    expect(text).toMatch(/it renders in commit c111000/);
  });

  it("every reason has its own sentence — no two share one", () => {
    const reasons = [
      "not-in-blob",
      "outdated-elsewhere",
      "original-gone",
      "left-outdated",
      "left-no-line",
      "map-failed",
      "lines-failed",
      "expand-too-far",
      "no-blob",
      "binary-file",
      "deleted-file",
      "no-row",
    ] as const;
    const sentences = reasons.map(say);
    expect(new Set(sentences).size).toBe(reasons.length);
    for (const sentence of sentences) expect(sentence.length).toBeGreaterThan(20);
  });
});
