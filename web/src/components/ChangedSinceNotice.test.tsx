import { configure } from "@testing-library/react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CarryOverEntry,
  ChangedSinceReviewEntry,
  DiffFile,
  DiffHunk,
  DiffLine,
  MovedSinceReview,
  RemovalItem,
  SessionPayload,
} from "@purr/api-types";

import * as actions from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import {
  diffKey,
  highlightKey,
  movedSinceReviewKey,
  sessionKey,
  SNIPPET_CONTEXT,
} from "../queries.ts";
import { closeSinceNotice, openSinceNotice, useUi } from "../store.ts";
import {
  fixtureRef,
  makeFile,
  makeLastReview,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { ChangedSinceNotice } from "./ChangedSinceNotice.tsx";

const SINCE = "since:aaaa11";

const testClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });

const withSignal = (
  entries: ChangedSinceReviewEntry[],
  unplaced = 0,
  overrides: Partial<SessionPayload> = {},
): SessionPayload => {
  const base = makeSession();
  return makeSession({
    commits: [{ ...base.commits[0]!, oid: "aaaa11", short: "aaaa11c" }],
    summary: { ...base.summary, changedSinceReview: entries, unplacedReviews: unplaced },
    ...overrides,
  });
};

const CARRIED: CarryOverEntry = {
  oldTips: ["a".repeat(40)],
  head: "head-sha",
  mode: "commits",
  matched: 3,
  unmatched: 0,
  keptLines: 12,
  lostLines: 1,
  at: "2026-09-28T10:00:00.000Z",
};
const CARRIED_LINE = "Carried your review across the rewrite: 12 lines kept, 1 changed or removed";

const withCarryOver = (
  session: SessionPayload,
  entry: CarryOverEntry = CARRIED,
): SessionPayload => ({
  ...session,
  summary: { ...session.summary, carryOver: entry },
});

const entryFor = (path: string, headPath: string | null = path): ChangedSinceReviewEntry => ({
  fileId: `base:${path}`,
  items: [],
  path,
  headPath,
  status: "changed",
  lines: 2,
  groups: [
    {
      since: SINCE,
      path,
      viewPath: path,
      rows: [{ side: "LEFT", start: 12, end: 13 }],
      viewRows: [{ side: "LEFT", start: 12, end: 13 }],
    },
  ],
});

const listedHunk: DiffHunk = {
  header: "@@ -10,5 +10,3 @@",
  oldStart: 10,
  newStart: 10,
  lines: [
    { type: "context", oldNumber: 10, newNumber: 10, text: "before();" },
    { type: "context", oldNumber: 11, newNumber: 11, text: "stillHere();" },
    { type: "del", oldNumber: 12, newNumber: null, text: "reviewedOne();" },
    { type: "del", oldNumber: 13, newNumber: null, text: "reviewedTwo();" },
    { type: "context", oldNumber: 14, newNumber: 12, text: "after();" },
  ],
};

const otherHunk: DiffHunk = {
  header: "@@ -40,2 +38,3 @@",
  oldStart: 40,
  newStart: 38,
  lines: [
    { type: "context", oldNumber: 40, newNumber: 38, text: "keep();" },
    { type: "add", oldNumber: null, newNumber: 39, text: "unrelatedAddition();" },
    { type: "context", oldNumber: 41, newNumber: 40, text: "keepToo();" },
  ],
};

const diffFile = (oldPath: string, path: string, hunks: DiffHunk[]): DiffFile => ({
  oldPath,
  path,
  oldBlob: "old-blob",
  newBlob: "new-blob",
  status: oldPath === path ? "modified" : "renamed",
  binary: false,
  hunks,
  displayPath: path,
  additions: 1,
  deletions: 2,
});

/** Renders the notice with each `[group path, file]` diff already in the cache. */
const renderNotice = (
  session: SessionPayload,
  diffs: [string, DiffFile][] = [],
  client = testClient(),
) => {
  for (const [path, file] of diffs) {
    client.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", SINCE, path, SNIPPET_CONTEXT, false),
      {
        files: [file],
        whitespaceOnly: false,
        revs: { left: "aaaa11", right: "head-sha" },
        base: "aaaa11",
        head: "head-sha",
      },
    );
  }
  return renderWithData(<ChangedSinceNotice />, { session, client });
};

const widgetDiff = (): [string, DiffFile] => [
  "src/widget.ts",
  diffFile("src/widget.ts", "src/widget.ts", [listedHunk, otherHunk]),
];

const seedWidgetHighlights = (client: QueryClient): void => {
  const lines = Array.from(
    { length: 15 },
    (_, idx) => `<span class="hl-fn">line${idx + 1}</span>();`,
  );
  client.setQueryData(highlightKey(fixtureRef, "old-blob", "aaaa11", "src/widget.ts"), {
    blob: "old-blob",
    language: "typescript",
    lines,
  });
  client.setQueryData(highlightKey(fixtureRef, "new-blob", "head-sha", "src/widget.ts"), {
    blob: "new-blob",
    language: "typescript",
    lines,
  });
};

const openPanel = async (chipName: string): Promise<HTMLElement> => {
  fireEvent.click(screen.getByRole("button", { name: chipName }));
  return screen.findByRole("dialog", { name: "Changed since your review" });
};

describe("ChangedSinceNotice", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
    // A diff no test seeded fails to load rather than reaching a network.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) })),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetDismissStackForTests();
  });

  it("the chip counts the files that changed since review", () => {
    const { unmount } = renderNotice(withSignal([entryFor("src/widget.ts")], 4));
    expect(screen.getByRole("button", { name: "1 changed since review" })).toBeTruthy();
    unmount();

    renderNotice(withSignal([entryFor("src/widget.ts"), entryFor("src/other.ts")]));
    expect(screen.getByRole("button", { name: "2 changed since review" })).toBeTruthy();
  });

  it("with only unplaced reviews, the chip counts those", () => {
    const { unmount } = renderNotice(withSignal([], 3));
    expect(screen.getByRole("button", { name: "3 unplaced reviews" })).toBeTruthy();
    unmount();

    renderNotice(withSignal([], 1));
    expect(screen.getByRole("button", { name: "1 unplaced review" })).toBeTruthy();
  });

  it("shows nothing with nothing to say, and nothing outside All changes", () => {
    const { container, unmount } = renderNotice(withSignal([]));
    expect(container.textContent).toBe("");
    unmount();

    resetUi({ scope: "c1oid", path: "src/widget.ts", booted: true });
    const second = renderNotice(withSignal([entryFor("src/widget.ts")], 2));
    expect(second.container.textContent).toBe("");
  });

  it("the panel shows only the hunks that hold a listed row", async () => {
    renderNotice(withSignal([entryFor("src/widget.ts")]), [widgetDiff()]);
    const dialog = await openPanel("1 changed since review");

    expect(dialog.textContent).toContain("src/widget.ts");
    expect(dialog.textContent).toContain("2 lines no longer stand");
    expect(dialog.textContent).toContain("aaaa11c");
    expect(await screen.findByText("reviewedOne();")).toBeTruthy();
    expect(screen.queryByText("unrelatedAddition();")).toBeNull();
  });

  it("Mark reviewed and Open act on the group, with the file as the since view lists it", async () => {
    const markSpy = vi.spyOn(actions, "markChangedSinceReviewed").mockResolvedValue(undefined);
    const openSpy = vi.spyOn(actions, "openChangedSince").mockImplementation(() => {});
    const entry = entryFor("src/widget.ts");
    renderNotice(withSignal([entry]), [widgetDiff()]);
    await openPanel("1 changed since review");

    fireEvent.click(await screen.findByRole("button", { name: "Mark reviewed" }));
    expect(markSpy).toHaveBeenCalledWith(SINCE, "src/widget.ts", listedHunk);

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openSpy).toHaveBeenCalledWith(entry.groups[0], "src/widget.ts");
  });

  describe("lines that show in the diff as removed", () => {
    const item = (over: Partial<RemovalItem> = {}): RemovalItem => ({
      id: "r1",
      version: "v1",
      kind: "removed",
      count: 2,
      left: 2,
      done: [],
      firstLine: "reviewedOne();",
      placements: [
        {
          key: "RIGHT:12",
          above: { side: "RIGHT", line: 12 },
          headLine: 12,
          owner: null,
          look: [],
          onChanged: false,
          done: [],
          left: 2,
        },
      ],
      ...over,
    });
    const gone = { side: "LEFT", start: 12, end: 13 } as const;
    const removedEntry = (path: string): ChangedSinceReviewEntry => {
      const entry = entryFor(path);
      const rows = [gone];
      return {
        ...entry,
        items: [item()],
        groups: [{ ...entry.groups[0]!, rows, viewRows: rows }],
      };
    };
    it("are a link to them, with no snippet of their own", async () => {
      const openSpy = vi.spyOn(actions, "openTakenLines").mockImplementation(() => {});
      const entry = removedEntry("src/widget.ts");
      renderNotice(withSignal([entry]), [widgetDiff()]);
      const dialog = await openPanel("1 changed since review");
      expect(dialog.textContent).toContain("2 lines removed");
      expect(within(dialog).queryByRole("button", { name: "Mark reviewed" })).toBeNull();
      expect(screen.queryByText("reviewedOne();")).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "Open" })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Show in diff" }));
      expect(openSpy).toHaveBeenCalledWith(entry);
    });

    it("are so whatever happened to them", async () => {
      const entry = removedEntry("src/widget.ts");
      const items = (["rewritten", "back", "check"] as const).map((kind) =>
        item({ id: kind, kind, left: 1 }),
      );
      renderNotice(withSignal([{ ...entry, items }]), [widgetDiff()]);
      const dialog = await openPanel("1 changed since review");
      expect(dialog.textContent).toContain("1 line rewritten, 2 restored");
      expect(within(dialog).getByRole("button", { name: "Show in diff" })).toBeTruthy();
      expect(within(dialog).queryByRole("button", { name: "Mark reviewed" })).toBeNull();
    });

    describe("reviewed before a force-push, which no commit of the PR shows", () => {
      const before = (path: string, over: Partial<ChangedSinceReviewEntry> = {}) => ({
        ...removedEntry(path),
        groups: [],
        linesBeforeForcePush: 2,
        ...over,
      });

      it("say so beside the link to them", async () => {
        renderNotice(withSignal([before("src/widget.ts")]));
        const dialog = await openPanel("1 changed since review");
        expect(dialog.textContent).toContain("2 lines removed, reviewed before a force-push");
        expect(within(dialog).getByRole("button", { name: "Show in diff" })).toBeTruthy();
      });

      it("lead to the source of a file that shows rendered", async () => {
        const openSpy = vi.spyOn(actions, "openTakenLines").mockImplementation(() => {});
        const entry = before("docs/a.md");
        renderNotice(withSignal([entry]));
        const dialog = await openPanel("1 changed since review");
        expect(dialog.textContent).toContain("2 lines reviewed before a force-push");
        fireEvent.click(within(dialog).getByRole("button", { name: "Show source" }));
        expect(useUi.getState().markdownDiffMode).toBe("raw");
        expect(openSpy).toHaveBeenCalledWith(entry);
      });

      it("are not counted when they could not be compared", async () => {
        const unread = before("src/widget.ts", {
          items: [item({ kind: "unread", count: 1, left: 1 })],
          lines: 1,
          linesBeforeForcePush: 1,
        });
        const { unmount } = renderNotice(withSignal([unread]));
        fireEvent.focus(screen.getByText("1 changed since review"));
        expect((await screen.findByRole("tooltip")).textContent).toBe(
          "Some lines you reviewed could not be compared",
        );
        const dialog = await openPanel("1 changed since review");
        expect(dialog.textContent).toContain("some lines could not be compared");
        expect(dialog.textContent).not.toContain("no longer stand");
        act(() => closeSinceNotice());
        unmount();
        const both = { ...unread, items: [item(), ...unread.items], lines: 3 };
        renderNotice(withSignal([both]));
        const second = await openPanel("1 changed since review");
        expect(second.textContent).toContain("2 lines no longer stand");
        expect(second.textContent).toContain("2 lines removed, some could not be compared");
      });
    });

    it("keep their snippet where the diff shows the file rendered", async () => {
      renderNotice(withSignal([removedEntry("docs/a.md")]), [
        ["docs/a.md", diffFile("docs/a.md", "docs/a.md", [listedHunk])],
      ]);
      await openPanel("1 changed since review");
      expect(await screen.findByRole("button", { name: "Mark reviewed" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Show in diff" })).toBeNull();
    });
  });

  it("a renamed file is written and opened under the path the since view lists it at", async () => {
    const markSpy = vi.spyOn(actions, "markChangedSinceReviewed").mockResolvedValue(undefined);
    const openSpy = vi.spyOn(actions, "openChangedSince").mockImplementation(() => {});
    const entry = entryFor("src/old.ts", "src/new.ts");
    renderNotice(withSignal([entry]), [
      ["src/old.ts", diffFile("src/old.ts", "src/new.ts", [listedHunk])],
    ]);
    const dialog = await openPanel("1 changed since review");

    expect(dialog.textContent).toContain("src/old.ts → src/new.ts");
    fireEvent.click(await screen.findByRole("button", { name: "Mark reviewed" }));
    expect(markSpy).toHaveBeenCalledWith(SINCE, "src/new.ts", listedHunk);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openSpy).toHaveBeenCalledWith(entry.groups[0], "src/new.ts");
  });

  it("opened for one file, lists only that file's entry and offers Show all", async () => {
    renderNotice(withSignal([entryFor("src/widget.ts"), entryFor("src/other.ts")]), [widgetDiff()]);
    act(() => openSinceNotice(["src/widget.ts"]));
    const panel = await screen.findByRole("dialog", { name: "Changed since your review" });
    expect(within(panel).getByText("src/widget.ts")).toBeTruthy();
    expect(within(panel).queryByText("src/other.ts")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Show all 2" }));
    expect(within(panel).getByText("src/other.ts")).toBeTruthy();
    expect(useUi.getState().sinceNotice?.only).toBeNull();
  });

  it("never matches an entry by its historical path", async () => {
    renderNotice(withSignal([entryFor("a.ts", "b.ts"), entryFor("src/other.ts")]));
    act(() => openSinceNotice(["a.ts"]));
    const panel = await screen.findByRole("dialog", { name: "Changed since your review" });
    // No entry has head path a.ts: the filter falls back to every entry.
    expect(within(panel).getByText("src/other.ts")).toBeTruthy();
    await waitFor(() => expect(useUi.getState().sinceNotice?.only).toBeNull());
  });

  it("a filter whose entries all cleared shows every entry and stays unfiltered", async () => {
    const client = testClient();
    renderNotice(withSignal([entryFor("src/widget.ts"), entryFor("src/other.ts")]), [], client);
    act(() => openSinceNotice(["src/widget.ts"]));
    await screen.findByRole("dialog", { name: "Changed since your review" });
    act(() => {
      client.setQueryData(sessionKey(fixtureRef), withSignal([entryFor("src/other.ts")]));
    });
    await waitFor(() => expect(useUi.getState().sinceNotice?.only).toBeNull());
    act(() => {
      client.setQueryData(
        sessionKey(fixtureRef),
        withSignal([entryFor("src/widget.ts"), entryFor("src/other.ts")]),
      );
    });
    const panel = screen.getByRole("dialog", { name: "Changed since your review" });
    expect(await within(panel).findByText("src/widget.ts")).toBeTruthy();
    expect(within(panel).getByText("src/other.ts")).toBeTruthy();
    expect(useUi.getState().sinceNotice?.only).toBeNull();
  });

  it("the footer names the unplaced reviews and offers the since view", async () => {
    const { unmount } = renderNotice(
      withSignal([], 2, { lastReview: makeLastReview({ reviewedOid: "aaaa11" }) }),
    );
    const dialog = await openPanel("2 unplaced reviews");
    expect(dialog.textContent).toContain(
      "2 earlier reviews made before a force-push no longer match any file in this PR",
    );
    fireEvent.click(screen.getByRole("button", { name: "Since my review" }));
    expect(useUi.getState().scope).toBe(SINCE);
    expect(useUi.getState().sinceNotice).toBeNull();
    unmount();

    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
    renderNotice(withSignal([], 1));
    const single = await openPanel("1 unplaced review");
    expect(single.textContent).toContain(
      "1 earlier review made before a force-push no longer matches any file in this PR",
    );
    expect(screen.queryByRole("button", { name: "Since my review" })).toBeNull();
  });

  it("a carry-over alone shows the chip, the panel says what was carried, and 'How carry-over works' opens the Guide", async () => {
    renderNotice(withCarryOver(withSignal([])));
    const dialog = await openPanel("Review carried over");
    expect(dialog.textContent).toContain(CARRIED_LINE);

    const howBtn = within(dialog).getByRole("button", { name: "How carry-over works" });
    fireEvent.click(howBtn);
    expect(useUi.getState().sinceNotice).toBeNull();
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().helpInitialTab).toBe("guide");
  });

  it("omits 'How carry-over works' when carryOver is null", async () => {
    renderNotice(withSignal([entryFor("src/widget.ts")]), [widgetDiff()]);
    const dialog = await openPanel("1 changed since review");
    expect(within(dialog).queryByRole("button", { name: "How carry-over works" })).toBeNull();
  });

  it("with other entries, the footer still says what was carried", async () => {
    renderNotice(withCarryOver(withSignal([entryFor("src/widget.ts")], 2)), [widgetDiff()]);
    const dialog = await openPanel("1 changed since review");
    expect(dialog.textContent).toContain(CARRIED_LINE);
    expect(dialog.textContent).toContain(
      "2 earlier reviews made before a force-push no longer match any file in this PR",
    );
  });

  it("with unplaced reviews and a carry-over, the chip counts the unplaced reviews", () => {
    renderNotice(withCarryOver(withSignal([], 3)));
    expect(screen.getByRole("button", { name: "3 unplaced reviews" })).toBeTruthy();
  });

  it("a content-only carry-over says why", async () => {
    renderNotice(withCarryOver(withSignal([]), { ...CARRIED, mode: "content", reason: "offline" }));
    const dialog = await openPanel("Review carried over");
    expect(dialog.textContent).toContain(
      `${CARRIED_LINE}, by content only, because purr is offline`,
    );
  });

  it("a carry-over shows nothing outside All changes", () => {
    resetUi({ scope: "c1oid", path: "src/widget.ts", booted: true });
    const { container } = renderNotice(withCarryOver(withSignal([])));
    expect(container.textContent).toBe("");
  });

  it("leaving All changes closes the panel", async () => {
    renderNotice(withSignal([entryFor("src/widget.ts")]), [widgetDiff()]);
    await openPanel("1 changed since review");

    act(() => useUi.setState({ scope: "c1oid" }));

    await waitFor(() => expect(useUi.getState().sinceNotice).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a panel opened for another PR does not open here, and is cleared", async () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      sinceNotice: { prKey: "other", only: null },
    });
    renderNotice(withSignal([entryFor("src/widget.ts")]), [widgetDiff()]);

    await waitFor(() => expect(useUi.getState().sinceNotice).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fixtureRef.locator).not.toBe("other");
  });

  it("a long hunk shows 80 lines and says how many more Open shows", async () => {
    const lines: DiffLine[] = Array.from({ length: 200 }, (_, index) => ({
      type: "del",
      oldNumber: index + 1,
      newNumber: null,
      text: `line ${index + 1}`,
    }));
    const long: DiffHunk = { header: "@@ -1,200 +0,0 @@", oldStart: 1, newStart: 0, lines };
    const entry: ChangedSinceReviewEntry = {
      ...entryFor("src/widget.ts"),
      groups: [
        {
          since: SINCE,
          path: "src/widget.ts",
          viewPath: "src/widget.ts",
          rows: [{ side: "LEFT", start: 20, end: 20 }],
          viewRows: [{ side: "LEFT", start: 20, end: 20 }],
        },
      ],
    };
    renderNotice(withSignal([entry]), [
      ["src/widget.ts", diffFile("src/widget.ts", "src/widget.ts", [long])],
    ]);
    const dialog = await openPanel("1 changed since review");

    await screen.findByText("line 20");
    expect(dialog.querySelectorAll("tr")).toHaveLength(80);
    expect(dialog.textContent).toContain("120 more lines in this change; Open shows them");
    expect(screen.getByRole("button", { name: "Mark reviewed" })).toBeTruthy();
  });

  it("a snippet that fails to load says so and keeps Open", async () => {
    renderNotice(withSignal([entryFor("src/widget.ts")]));
    await openPanel("1 changed since review");

    expect(await screen.findByText("Couldn't load this change")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
  });

  it("Escape closes the panel", async () => {
    renderNotice(withSignal([entryFor("src/widget.ts")]), [widgetDiff()]);
    await openPanel("1 changed since review");

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    await waitFor(() => expect(useUi.getState().sinceNotice).toBeNull());
  });

  it("renders a rename row with Mark reviewed and Open when renamedFrom is set", async () => {
    const markSpy = vi.spyOn(actions, "markRenameReviewed").mockResolvedValue(undefined);
    const openSpy = vi.spyOn(actions, "openChangedSinceHead").mockImplementation(() => {});
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/new.ts",
      headPath: "src/new.ts",
      status: "changed",
      lines: 0,
      groups: [],
      renamedFrom: "src/old.ts",
    };
    renderNotice(withSignal([entry]));
    const dialog = await openPanel("1 changed since review");

    expect(dialog.textContent).toContain("renamed since your review");
    expect(dialog.textContent).toContain("Renamed from src/old.ts");

    fireEvent.click(await screen.findByRole("button", { name: "Mark reviewed" }));
    expect(markSpy).toHaveBeenCalledWith("src/new.ts");

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openSpy).toHaveBeenCalledWith("src/new.ts");
  });

  it("renders a mode-only row with Mark reviewed and Open when modeFrom is set", async () => {
    const markSpy = vi.spyOn(actions, "markRenameReviewed").mockResolvedValue(undefined);
    const openSpy = vi.spyOn(actions, "openChangedSinceHead").mockImplementation(() => {});
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "run.sh",
      headPath: "run.sh",
      status: "changed",
      lines: 0,
      groups: [],
      renamedFrom: null,
      modeFrom: "100644",
      headMode: "100755",
    };
    renderNotice(withSignal([entry]));
    const dialog = await openPanel("1 changed since review");

    expect(dialog.textContent).toContain("mode changed since your review");
    expect(dialog.textContent).toContain("Mode changed: 100644 → 100755");

    fireEvent.click(await screen.findByRole("button", { name: "Mark reviewed" }));
    expect(markSpy).toHaveBeenCalledWith("run.sh");

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openSpy).toHaveBeenCalledWith("run.sh");
  });

  it("renders a both-parts row with Mark reviewed and Open when both renamedFrom and modeFrom are set", async () => {
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "b.sh",
      headPath: "b.sh",
      status: "changed",
      lines: 0,
      groups: [],
      renamedFrom: "a.sh",
      modeFrom: "100644",
      headMode: "100755",
    };
    renderNotice(withSignal([entry]));
    const dialog = await openPanel("1 changed since review");

    expect(dialog.textContent).toContain("renamed since your review");
    expect(dialog.textContent).toContain("Renamed from a.sh, mode 100644 → 100755");
  });

  it("formats the chip tooltip for lines-only, rename-only, and mixed", async () => {
    // lines-only
    const { unmount } = renderNotice(withSignal([entryFor("src/widget.ts")]));
    fireEvent.focus(screen.getByText("1 changed since review"));
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "2 reviewed lines changed since your review",
    );
    unmount();

    // rename-only
    const renameEntry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/b.ts",
      headPath: "src/b.ts",
      status: "changed",
      lines: 0,
      groups: [],
      renamedFrom: "src/a.ts",
    };
    const { unmount: unmount2 } = renderNotice(withSignal([renameEntry]));
    fireEvent.focus(screen.getByText("1 changed since review"));
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "1 rename changed since your review",
    );
    unmount2();

    // mode-only
    const modeEntry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/run.sh",
      headPath: "src/run.sh",
      status: "changed",
      lines: 0,
      groups: [],
      renamedFrom: null,
      modeFrom: "100644",
      headMode: "100755",
    };
    const { unmount: unmount3 } = renderNotice(withSignal([modeEntry]));
    fireEvent.focus(screen.getByText("1 changed since review"));
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "1 mode change changed since your review",
    );
    unmount3();

    // mixed with rename
    const mixedEntry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/b.ts",
      headPath: "src/b.ts",
      status: "changed",
      lines: 2,
      groups: [
        {
          since: SINCE,
          path: "src/b.ts",
          viewPath: "src/b.ts",
          rows: [{ side: "LEFT", start: 1, end: 2 }],
          viewRows: [{ side: "LEFT", start: 1, end: 2 }],
        },
      ],
      renamedFrom: "src/a.ts",
    };
    const { unmount: unmount4 } = renderNotice(withSignal([mixedEntry]));
    fireEvent.focus(screen.getByText("1 changed since review"));
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "2 reviewed lines and 1 rename changed since your review",
    );
    unmount4();

    // mixed with mode change
    const mixedModeEntry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/run.sh",
      headPath: "src/run.sh",
      status: "changed",
      lines: 2,
      groups: [
        {
          since: SINCE,
          path: "src/run.sh",
          viewPath: "src/run.sh",
          rows: [{ side: "LEFT", start: 1, end: 2 }],
          viewRows: [{ side: "LEFT", start: 1, end: 2 }],
        },
      ],
      renamedFrom: null,
      modeFrom: "100644",
      headMode: "100755",
    };
    renderNotice(withSignal([mixedModeEntry]));
    fireEvent.focus(screen.getByText("1 changed since review"));
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "2 reviewed lines and 1 mode change changed since your review",
    );
  });

  it("P2: selects hunks by group.viewRows instead of group.rows", async () => {
    const hunkAtR: DiffHunk = {
      header: "@@ -10,2 +10,1 @@",
      oldStart: 10,
      newStart: 10,
      lines: [{ type: "del", oldNumber: 10, newNumber: null, text: "atOriginalR();" }],
    };
    const hunkAtView: DiffHunk = {
      header: "@@ -110,2 +110,1 @@",
      oldStart: 110,
      newStart: 110,
      lines: [{ type: "del", oldNumber: 110, newNumber: null, text: "atReplayedView();" }],
    };
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/widget.ts",
      headPath: "src/widget.ts",
      status: "changed",
      lines: 1,
      groups: [
        {
          since: SINCE,
          path: "src/widget.ts",
          viewPath: "src/widget.ts",
          rows: [{ side: "LEFT", start: 10, end: 10 }],
          viewRows: [{ side: "LEFT", start: 110, end: 110 }],
        },
      ],
    };
    renderNotice(withSignal([entry]), [
      ["src/widget.ts", diffFile("src/widget.ts", "src/widget.ts", [hunkAtR, hunkAtView])],
    ]);
    await openPanel("1 changed since review");
    expect(await screen.findByText("atReplayedView();")).toBeTruthy();
    expect(screen.queryByText("atOriginalR();")).toBeNull();
  });

  it("P2: when viewPath is null it shows 'Open shows this change' with Open only (no Mark reviewed)", async () => {
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/deleted.ts",
      headPath: null,
      status: "removed",
      lines: 2,
      groups: [
        {
          since: SINCE,
          path: "src/deleted.ts",
          viewPath: null,
          rows: [{ side: "LEFT", start: 1, end: 2 }],
          viewRows: [],
        },
      ],
    };
    const openSpy = vi.spyOn(actions, "openChangedSince").mockImplementation(() => {});
    renderNotice(withSignal([entry]));
    const dialog = await openPanel("1 changed since review");

    expect(dialog.textContent).toContain("Open shows this change");
    expect(screen.queryByRole("button", { name: "Mark reviewed" })).toBeNull();
    const openButton = screen.getByRole("button", { name: "Open" });
    expect(openButton).toBeTruthy();
    fireEvent.click(openButton);
    expect(openSpy).toHaveBeenCalledWith(entry.groups[0], "src/deleted.ts");
  });

  it("renders full repo paths for nested files in entry header, rename row, and moved-to row with same Compare button style", async () => {
    const client = testClient();
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/config/old-parse.ts",
      headPath: "src/config/parse.ts",
      renamedFrom: "src/config/old-parse.ts",
      status: "changed",
      lines: 4,
      groups: [
        {
          since: SINCE,
          path: "src/config/old-parse.ts",
          viewPath: "src/config/parse.ts",
          rows: [{ side: "LEFT", start: 12, end: 15 }],
          viewRows: [{ side: "LEFT", start: 12, end: 15 }],
        },
      ],
    };

    const witness: MovedSinceReview = {
      id: "w-nested",
      reviewedAt: "aaaa11",
      comparison: { base: "aaaa11", head: "head-sha" },
      source: { path: "src/config/old-parse.ts", startLine: 10, endLine: 20 },
      reviewed: [[10, 20]],
      target: { path: "src/config/dest-parse.ts", startLine: 50, endLine: 60 },
      changed: [[50, 60]],
      changedHidden: [[50, 60]],
      items: [],
      allChanges: { base: "aaaa11", head: "head-sha" },
      anchorLine: 50,
    };

    client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
      moves: [witness],
      pending: false,
      incomplete: false,
    });

    renderNotice(withSignal([entry]), [], client);
    await openPanel("1 changed since review");

    // 1. Entry header renders full repo path: src/config/old-parse.ts → src/config/parse.ts
    expect(screen.getByText("src/config/old-parse.ts → src/config/parse.ts")).toBeTruthy();

    // 2. Rename row's "Renamed from" path renders full path
    expect(screen.getByText("src/config/old-parse.ts")).toBeTruthy();

    // 3. "Moved to" row renders full path with start-end lines
    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName.toLowerCase() === "span" &&
          element.textContent === "Moved to src/config/dest-parse.ts:50–60",
      ),
    ).toBeTruthy();

    // 4. Compare button on Moved to row has ghost variant (same as group head Open)
    const compareBtn = screen.getByRole("button", { name: "Compare" });
    const openBtns = screen.getAllByRole("button", { name: "Open" });
    expect(compareBtn).toBeTruthy();
    expect(openBtns.length).toBeGreaterThan(0);
    expect(compareBtn.className).toBe(openBtns[0]!.className);
    expect(compareBtn.getAttribute("data-variant")).toBe("ghost");
  });

  it("renders 'Moved to lines 35–40' without path for a same-file move", async () => {
    const client = testClient();
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/config/parse.ts",
      headPath: "src/config/parse.ts",
      renamedFrom: null,
      status: "changed",
      lines: 4,
      groups: [
        {
          since: SINCE,
          path: "src/config/parse.ts",
          viewPath: null,
          rows: [{ side: "LEFT", start: 4, end: 9 }],
          viewRows: [{ side: "LEFT", start: 4, end: 9 }],
        },
      ],
    };

    const witness: MovedSinceReview = {
      id: "w-same-notice",
      reviewedAt: "aaaa11",
      comparison: { base: "aaaa11", head: "head-sha" },
      source: { path: "src/config/parse.ts", startLine: 4, endLine: 9 },
      reviewed: [[4, 9]],
      target: { path: "src/config/parse.ts", startLine: 35, endLine: 40 },
      changed: [[35, 40]],
      changedHidden: [[35, 40]],
      items: [],
      allChanges: { base: "aaaa11", head: "head-sha" },
      anchorLine: 35,
    };

    client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
      moves: [witness],
      pending: false,
      incomplete: false,
    });

    renderNotice(withSignal([entry]), [], client);
    await openPanel("1 changed since review");

    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName.toLowerCase() === "span" &&
          element.textContent === "Moved to lines 35–40",
      ),
    ).toBeTruthy();
  });

  it("syntax-highlights changed-since snippets from server blobs and skips generated headFiles", async () => {
    const client = testClient();
    seedWidgetHighlights(client);
    const session = withSignal([entryFor("src/widget.ts")]);
    session.headFiles = [makeFile("src/widget.ts", { generated: false })];
    const { unmount } = renderNotice(session, [widgetDiff()], client);
    const dialog = await openPanel("1 changed since review");
    await waitFor(() => {
      expect(dialog.querySelector("[data-excerpt-table] .hl-fn")?.textContent).toBe("line10");
    });
    unmount();

    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
    const genClient = testClient();
    seedWidgetHighlights(genClient);
    const genSession = withSignal([entryFor("src/widget.ts")]);
    genSession.headFiles = [makeFile("src/widget.ts", { generated: true })];
    renderNotice(genSession, [widgetDiff()], genClient);
    const genDialog = await openPanel("1 changed since review");
    expect(await within(genDialog).findByText("reviewedOne();")).toBeTruthy();
    expect(genDialog.querySelector("[data-excerpt-table] .hl-fn")).toBeNull();
  });
});

// Transient query failures settle after the native quick retries.
configure({ asyncUtilTimeout: 9000 });
vi.setConfig({ testTimeout: 15000 });
