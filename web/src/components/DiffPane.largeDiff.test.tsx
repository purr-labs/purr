// The large-diff tiers (lib/largeDiff.ts): big/generated files collapse
// behind a "Load diff" gate, jumps auto-load them, huge loaded diffs render
// plain (no hljs, no intraline), and file navigation never skips them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { SessionPayload } from "@purr/api-types";

import { jumpToPendingComment, moveFile } from "../actions.ts";
import { COLLAPSE_LINES } from "../lib/largeDiff.ts";
import {
  checkAnnotationsKey,
  diffKey,
  highlightKey,
  notesKey,
  dependencyChangesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyAnnotations,
  emptyNotes,
  emptyDependencyChanges,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

/** A 3-line diff: one small hunk, one chunk. */
const smallDiff = (path: string) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      oldBlob: `old-${path}`,
      newBlob: `new-${path}`,
      displayPath: path,
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 4,
          newStart: 6,
          lines: [
            { type: "del", oldNumber: 4, newNumber: null, text: "const gone = 1;" },
            { type: "context", oldNumber: 5, newNumber: 7, text: "const same = 2;" },
            { type: "add", oldNumber: null, newNumber: 8, text: "const fresh = 3;" },
          ],
        },
      ],
    },
  ],
});

/** A 4-line diff with an intraline pair (the "large" file's rows, once loaded). */
const hugeDiff = (path: string) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      oldBlob: `old-${path}`,
      newBlob: `new-${path}`,
      displayPath: path,
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 4,
          newStart: 4,
          lines: [
            { type: "del", oldNumber: 4, newNumber: null, text: "const value = 1;" },
            { type: "add", oldNumber: null, newNumber: 4, text: "const value = 2;" },
            { type: "context", oldNumber: 5, newNumber: 5, text: "const same = 2;" },
            { type: "add", oldNumber: null, newNumber: 6, text: "const fresh = 3;" },
          ],
        },
      ],
    },
  ],
});

const bigSession = (): SessionPayload =>
  makeSession({
    headFiles: [
      makeFile("src/widget.ts", { additions: 1, deletions: 1 }),
      makeFile("big.ts", { additions: COLLAPSE_LINES + 1, deletions: 0 }),
      makeFile("lockfile.yaml", { additions: 2, deletions: 0, generated: true }),
      makeFile("src/tail.ts", { additions: 1, deletions: 1 }),
    ],
  });

const seed = (path: string, diff: unknown): void => {
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, true), diff);
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderPane = (): void => {
  const session = bigSession();
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  const sid = session.snapshotId ?? "unbound";
  queryClient.setQueryData(checkAnnotationsKey(fixtureRef, sid, "head"), emptyAnnotations);
  queryClient.setQueryData(
    dependencyChangesKey(fixtureRef, sid, "head", session.base, session.head),
    emptyDependencyChanges,
  );
  seed("src/widget.ts", smallDiff("src/widget.ts"));
  seed("big.ts", hugeDiff("big.ts"));
  seed("lockfile.yaml", smallDiff("lockfile.yaml"));
  seed("src/tail.ts", smallDiff("src/tail.ts"));
  render(<DiffPane />, { wrapper });
};

const baseUi = {
  scope: "head",
  hideWhitespace: true,
  booted: true,
  view: "unified" as const,
};

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
});

describe("large-diff collapse gate", () => {
  beforeEach(() => resetUi({ ...baseUi, path: "big.ts" }));

  it("renders a large file collapsed — gate bar, no table, no diff fetch", () => {
    const fetchSpy = vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/review")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchSpy);
    queryClient.removeQueries({
      queryKey: diffKey(fixtureRef, "unbound", "head", "big.ts", 3, true),
    });
    renderPane();
    expect(screen.getByText("Large diffs are not rendered by default.")).toBeTruthy();
    expect(screen.getByText("Load diff")).toBeTruthy();
    expect(document.querySelector(".diff-table")).toBeNull();
    const diffCalls = fetchSpy.mock.calls.filter(([input]) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input instanceof Request
              ? input.url
              : "";
      return url.includes("/diff");
    });
    expect(diffCalls).toEqual([]);
  });

  it("renders a generated file collapsed with its own message, however small", () => {
    resetUi({ ...baseUi, path: "lockfile.yaml" });
    renderPane();
    expect(screen.getByText("Generated file — not rendered by default.")).toBeTruthy();
    expect(document.querySelector(".diff-table")).toBeNull();
  });

  it("Load diff renders the table and keeps it loaded for the session", () => {
    renderPane();
    fireEvent.click(screen.getByText("Load diff"));
    expect(document.querySelector(".diff-table")).toBeTruthy();
    expect(useUi.getState().loadedLargeDiffs.has("big.ts")).toBe(true);
    expect(screen.queryByText("Load diff")).toBeNull();
  });

  it("a jump into a collapsed file auto-loads it (pending-comment jump)", () => {
    resetUi({ ...baseUi, path: "src/widget.ts" });
    renderPane();
    act(() => jumpToPendingComment("big.ts", "RIGHT", 4));
    expect(useUi.getState().path).toBe("big.ts");
    expect(useUi.getState().loadedLargeDiffs.has("big.ts")).toBe(true);
    expect(document.querySelector(".diff-table")).toBeTruthy();
    expect(screen.queryByText("Load diff")).toBeNull();
  });

  it("j/k moves through collapsed files without skipping them", () => {
    // Flat view groups directories (src first, then root files), so the
    // traversal is widget → tail → big → lockfile; the collapsed files must
    // appear in that walk like any other.
    resetUi({ ...baseUi, path: "src/widget.ts" });
    renderPane();
    act(() => moveFile(1));
    expect(useUi.getState().path).toBe("src/tail.ts");
    act(() => moveFile(1));
    expect(useUi.getState().path).toBe("big.ts"); // collapsed, but not skipped
    act(() => moveFile(1));
    expect(useUi.getState().path).toBe("lockfile.yaml");
    act(() => moveFile(-1));
    expect(useUi.getState().path).toBe("big.ts");
  });
});

/** An IntersectionObserver that observes but never fires — chunk mounting
 * must then come only from the initial seed or a force-mount target. */
class InertObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** 260 add-lines: with CHUNK_ROWS=50 that's six chunks; the first two cover
 * the seeded first viewport plus overscan (~2k px), the rest start beyond it. */
const tallDiff = (path: string) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      displayPath: path,
      status: "modified",
      binary: false,
      additions: 260,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: Array.from({ length: 260 }, (_, i) => ({
            type: "add",
            oldNumber: null,
            newNumber: i + 1,
            text: `line ${i + 1}`,
          })),
        },
      ],
    },
  ],
});

/*
 * These three are the suite's slowest synchronous renders (~380–500ms each,
 * against 7–49ms for their neighbours): 260 rows in six chunks, rendered
 * whole with no `await` anywhere and no nondeterministic input — the seed is
 * jsdom's constant `window.innerHeight`, and the describe installs its own
 * inert IntersectionObserver. So the only way they can fail is by running out
 * of clock, which is what they did (~1 full-suite run in 4 on a loaded
 * machine, always `Test timed out`, never an assertion). Given a per-test
 * ceiling they are deterministic; the sibling chunked test in DiffPane.test.tsx
 * already carries one for the same reason.
 */
describe("windowed row chunks", () => {
  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", InertObserver);
    resetUi({ ...baseUi, path: "big.ts", loadedLargeDiffs: new Set(["big.ts"]) });
  });

  it("mounts only the seeded chunks; the rest are fixed-height placeholders", () => {
    seed("big.ts", tallDiff("big.ts"));
    queryClient.setQueryData(sessionKey(fixtureRef), bigSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    render(<DiffPane />, { wrapper });
    // Chunks 1–2 (rows 1–100) are seeded; chunks 3–6 are placeholders.
    expect(document.querySelectorAll(".row-chunk-placeholder").length).toBe(4);
    expect(document.querySelector('[data-right-key="RIGHT:1"]')).toBeTruthy();
    expect(document.querySelector('[data-right-key="RIGHT:250"]')).toBeNull();
    const placeholder = document.querySelector<HTMLElement>(".row-chunk-placeholder tr");
    expect(Number.parseInt(placeholder!.style.height, 10)).toBeGreaterThan(0);
  }, 20000);

  it("force-mounts the chunk holding a flash target (jump-to-line)", () => {
    seed("big.ts", tallDiff("big.ts"));
    queryClient.setQueryData(sessionKey(fixtureRef), bigSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    render(<DiffPane />, { wrapper });
    expect(document.querySelector('[data-right-key="RIGHT:250"]')).toBeNull();
    act(() => useUi.setState({ flashLine: "RIGHT:250" }));
    expect(document.querySelector('[data-right-key="RIGHT:250"]')).toBeTruthy();
    // …and stays mounted while nothing asks it to go (this observer never reports it leaving).
    act(() => useUi.setState({ flashLine: null }));
    expect(document.querySelector('[data-right-key="RIGHT:250"]')).toBeTruthy();
    expect(document.querySelectorAll(".row-chunk-placeholder").length).toBe(3);
  }, 20000);

  it("force-mounts the chunk a Back/Forward restore pins, in its own panel only", () => {
    seed("big.ts", tallDiff("big.ts"));
    queryClient.setQueryData(sessionKey(fixtureRef), bigSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    render(<DiffPane />, { wrapper });
    const pin = { prTab: "t", path: "big.ts", key: "RIGHT:250", token: {}, id: {} };
    act(() => useUi.setState({ restorePin: { ...pin, panelId: "other-panel" } }));
    expect(document.querySelector('[data-right-key="RIGHT:250"]')).toBeNull();
    act(() => useUi.setState({ restorePin: { ...pin, panelId: "main" } }));
    expect(document.querySelector('[data-right-key="RIGHT:250"]')).toBeTruthy();
  }, 20000);

  it("force-mounts the chunk holding the composer target", () => {
    seed("big.ts", tallDiff("big.ts"));
    queryClient.setQueryData(sessionKey(fixtureRef), bigSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    render(<DiffPane />, { wrapper });
    act(() => useUi.setState({ composer: { path: "src/widget.ts", side: "RIGHT", line: 230 } }));
    expect(document.querySelector('[data-right-key="RIGHT:230"]')).toBeTruthy();
    expect(document.querySelector(".comment-row.composer textarea")).toBeTruthy();
  }, 20000);
});

describe("highlighting at any size", () => {
  beforeEach(() => resetUi({ ...baseUi, path: "src/widget.ts" }));

  it("highlights and marks a file with no size tier", () => {
    const session = bigSession();
    queryClient.setQueryData(
      highlightKey(fixtureRef, "new-src/widget.ts", session.head, "src/widget.ts"),
      {
        blob: "new-src/widget.ts",
        language: "typescript",
        lines: [
          "",
          "",
          "",
          "",
          "",
          "",
          '<span class="hljs-keyword">const</span> same = 2;',
          '<span class="hljs-keyword">const</span> fresh = 3;',
        ],
      },
    );
    queryClient.setQueryData(
      highlightKey(fixtureRef, "old-src/widget.ts", session.base, "src/widget.ts"),
      {
        blob: "old-src/widget.ts",
        language: "typescript",
        lines: [
          "",
          "",
          "",
          '<span class="hljs-keyword">const</span> gone = 1;',
          '<span class="hljs-keyword">const</span> same = 2;',
        ],
      },
    );
    renderPane();
    expect(screen.queryByText("Syntax highlighting disabled for this large diff")).toBeNull();
    expect(document.querySelector('.diff-table [class*="hljs-"]')).toBeTruthy();
  });
});
