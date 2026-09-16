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
import { notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

// The plain-render threshold is 5000 rendered lines in production — far too
// many rows for jsdom. The classification itself is unit-tested in
// lib/largeDiff.test.ts; here the threshold is lowered so a 4-line fixture
// diff exercises the plain-render PATH (note + no hljs + no intraline).
vi.mock("../lib/largeDiff.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/largeDiff.ts")>();
  return {
    ...actual,
    renderPlain: (lines: number) => lines > 3,
    renderWindowed: (lines: number) => lines > 3,
  };
});

/** `queries.ts`'s `prKey` isn't exported; the diff query key mirrors it directly. */
const prKey = "octo/purr#7";

/** A 3-line diff (below the mocked plain threshold). */
const smallDiff = (path: string) => ({
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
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

/** A 4-line diff (above the mocked plain threshold) with an intraline pair. */
const hugeDiff = (path: string) => ({
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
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
  queryClient.setQueryData(["diff", prKey, "head", path, 3, true], diff);
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderPane = (): void => {
  queryClient.setQueryData(sessionKey(fixtureRef), bigSession());
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef), emptyNotes);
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
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    queryClient.removeQueries({ queryKey: ["diff", prKey, "head", "big.ts", 3, true] });
    renderPane();
    expect(screen.getByText("Large diffs are not rendered by default.")).toBeTruthy();
    expect(screen.getByText("Load diff")).toBeTruthy();
    expect(document.querySelector(".diff-table")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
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

/** 260 add-lines: with CHUNK_ROWS=200 that's two chunks, the second of
 * which starts ~3.8k px down — beyond the seeded first viewport. */
const tallDiff = (path: string) => ({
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
 * against 7–49ms for their neighbours): 260 rows in two chunks, rendered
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
    queryClient.setQueryData(notesKey(fixtureRef), emptyNotes);
    render(<DiffPane />, { wrapper });
    // Chunk 1 (rows 1–200) is seeded; chunk 2 (rows 201–260) is a placeholder.
    expect(document.querySelectorAll(".row-chunk-placeholder").length).toBe(1);
    expect(screen.queryByText("line 1")).toBeTruthy();
    expect(screen.queryByText("line 250")).toBeNull();
    const placeholder = document.querySelector<HTMLElement>(".row-chunk-placeholder tr");
    expect(Number.parseInt(placeholder!.style.height, 10)).toBeGreaterThan(0);
  }, 20000);

  it("force-mounts the chunk holding a flash target (jump-to-line)", () => {
    seed("big.ts", tallDiff("big.ts"));
    queryClient.setQueryData(sessionKey(fixtureRef), bigSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef), emptyNotes);
    render(<DiffPane />, { wrapper });
    expect(screen.queryByText("line 250")).toBeNull();
    act(() => useUi.setState({ flashLine: "RIGHT:250" }));
    expect(screen.queryByText("line 250")).toBeTruthy();
    // …and it STAYS mounted once the flash clears (drafts/anchors persist).
    act(() => useUi.setState({ flashLine: null }));
    expect(screen.queryByText("line 250")).toBeTruthy();
    expect(document.querySelectorAll(".row-chunk-placeholder").length).toBe(0);
  }, 20000);

  it("force-mounts the chunk holding the composer target", () => {
    seed("big.ts", tallDiff("big.ts"));
    queryClient.setQueryData(sessionKey(fixtureRef), bigSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef), emptyNotes);
    render(<DiffPane />, { wrapper });
    act(() => useUi.setState({ composer: { path: "src/widget.ts", side: "RIGHT", line: 230 } }));
    expect(screen.queryByText("line 230")).toBeTruthy();
    expect(document.querySelector(".comment-row.composer textarea")).toBeTruthy();
  }, 20000);
});

describe("plain rendering past the huge threshold", () => {
  beforeEach(() => resetUi({ ...baseUi, path: "big.ts", loadedLargeDiffs: new Set(["big.ts"]) }));

  it("drops hljs and intraline marks, and says so", () => {
    renderPane();
    expect(screen.getByText("Syntax highlighting disabled for this large diff")).toBeTruthy();
    const table = document.querySelector(".diff-table")!;
    // No hljs token spans, no intraline <mark>s — plain escaped text only
    // (the del/add pair "value = 1;" → "value = 2;" would otherwise mark).
    expect(table.querySelector('[class*="hljs-"]')).toBeNull();
    expect(table.querySelector("mark")).toBeNull();
    expect(table.textContent).toContain("const value = 2;");
  });

  it("keeps highlighting (and marks) below the threshold", () => {
    resetUi({ ...baseUi, path: "src/widget.ts" });
    renderPane();
    expect(screen.queryByText("Syntax highlighting disabled for this large diff")).toBeNull();
    expect(document.querySelector('.diff-table [class*="hljs-"]')).toBeTruthy();
  });
});
