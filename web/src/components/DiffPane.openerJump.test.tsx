import type { DiffFile, Side } from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decodeHtmlText } from "../lib/markRanges.ts";
import { roomFileKey } from "../lib/pinRoom.ts";
import type { PinRowContent } from "../lib/pinRow.ts";
import { blocksKey, diffKey, highlightKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { goBack } from "../reviewNavigation.ts";
import { setOpenerPiece, useUi, type UiState } from "../store.ts";
import {
  diffAt,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { NESTED, nestedFile, nestedHunk } from "../test/nestedDiff.ts";
import { DiffPane } from "./DiffPane.tsx";
import { PinRoom } from "./PinRoom.tsx";

const PATH = "src/a.ts";
const REVS = { left: "base-sha", right: "head-sha" };
const WHY = "Added to show where this block starts";
const FAILED = "Couldn't show this line";

let requested: string[];
let fails: boolean;

const show = (
  file: DiffFile = nestedFile(PATH, { hunks: [nestedHunk(19, 23)] }),
  { ui = {}, threads = [] }: { ui?: Partial<UiState>; threads?: number[] } = {},
): void => {
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path: PATH,
    view: "unified",
    hideWhitespace: false,
    booted: true,
    panels: { active: "main", panels: [{ id: "main", path: PATH, dir: null }] },
    ...ui,
  });
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ headFiles: [makeFile(PATH)] }));
  queryClient.setQueryData(
    reviewKey(fixtureRef),
    threads.length === 0
      ? emptyReview
      : makeReview({
          threads: threads.map((line) => makeThread({ path: PATH, line, commit: REVS.right })),
        }),
  );
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", "head", PATH, 3, false),
    diffAt(queryClient, "head", { files: [file], revs: REVS, whitespaceOnly: false }),
  );
  for (const [side, blob, rev] of [
    ["LEFT", "old-blob", REVS.left],
    ["RIGHT", "new-blob", REVS.right],
  ] as const) {
    const answer = { blob, language: "typescript", ...NESTED[side] };
    queryClient.setQueryData(highlightKey(fixtureRef, blob, rev, PATH), answer);
    queryClient.setQueryData(blocksKey(fixtureRef, blob, rev, PATH), answer);
  }
  render(
    <QueryClientProvider client={queryClient}>
      <DiffPane panelId="main" />
    </QueryClientProvider>,
  );
};

const rowFor = (line: number): PinRowContent => ({
  key: `RIGHT:${line}`,
  side: "RIGHT",
  line,
  tint: null,
  html: NESTED.RIGHT.lines[line - 1]!,
  fullText: "",
  endsInColon: false,
  elseOf: null,
  omittedBefore: false,
});

const root = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;
const pin = (line: number, side: Side = "RIGHT"): HTMLButtonElement =>
  document.querySelector<HTMLButtonElement>(
    `[data-pin-room] [data-pin-side="${side}"][data-pin-line="${line}"] button`,
  )!;
/** Presses the pinned row where its code is. */
const press = (line: number, side?: Side): void => {
  fireEvent.click(pin(line, side).querySelector("[data-pin-code]")!, { detail: 1 });
};
const row = (line: number): Element | null =>
  document.querySelector(`tr[data-right-key="RIGHT:${line}"]`);
const notes = (): string[] =>
  [...document.querySelectorAll(".hunk-head-note")].map((note) => note.textContent);

beforeEach(() => {
  queryClient.clear();
  requested = [];
  fails = false;
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://purr.test");
    if (!url.pathname.endsWith("/lines")) return new Promise(() => undefined);
    const [from, to] = [Number(url.searchParams.get("from")), Number(url.searchParams.get("to"))];
    requested.push(`${from}-${to}`);
    if (fails) return new Response(JSON.stringify({ error: "no" }), { status: 500 });
    const lines = NESTED.RIGHT.lines.slice(from - 1, to).map(decodeHtmlText);
    return new Response(JSON.stringify({ rev: REVS.right, path: PATH, from, to, lines }));
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("pressing a pinned line", () => {
  it("goes to a line of another hunk", () => {
    show(nestedFile(PATH));
    press(8);
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
    expect(requested).toEqual([]);
  });

  it("adds a hidden one with the lines around it, and says why", async () => {
    show();
    press(8);
    await waitFor(() => expect(row(8)).not.toBeNull());
    expect(requested).toEqual(["5-11"]);
    expect(row(11)).not.toBeNull();
    expect(row(12)).toBeNull();
    expect(notes()).toEqual([WHY]);
    await waitFor(() => expect(useUi.getState().focusLine).toBe("RIGHT:8"));
    // It is there from then on.
    act(() => useUi.setState({ focusLine: null }));
    press(8);
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
    expect(requested).toEqual(["5-11"]);
  });

  it.each([
    ["under", 14, "11-17"],
    ["above", 1, "1-4"],
  ])("says both where its lines join those around a comment %s it", async (_where, line, lines) => {
    show(undefined, { threads: [line] });
    await waitFor(() => expect(row(line)).not.toBeNull());
    expect(notes()).toEqual(["context expanded around a comment"]);
    press(8);
    await waitFor(() => expect(row(8)).not.toBeNull());
    expect(notes()).toEqual([`context expanded around a comment · ${WHY}`]);
    expect(requested).toEqual([lines, "5-11"]);
  });

  it("goes to an old line in split view", async () => {
    show(undefined, { ui: { view: "split" } });
    press(8, "LEFT");
    await waitFor(() => expect(useUi.getState().focusLine).toBe("LEFT:8"));
    expect(row(8)).not.toBeNull();
  });

  it("says so in the row when it can't be had, and can be pressed again", async () => {
    show();
    fails = true;
    press(8);
    await waitFor(() => expect(pin(8).textContent).toContain(FAILED));
    expect(pin(8).getAttribute("aria-label")).toContain(FAILED);
    expect(pin(16).textContent).not.toContain(FAILED);
    expect(notes()).toEqual([]);
    expect(useUi.getState().focusLine).toBeNull();
    fails = false;
    press(8);
    await waitFor(() => expect(row(8)).not.toBeNull());
    expect(pin(8).textContent).not.toContain(FAILED);
    expect(pin(8).getAttribute("aria-label")).not.toContain(FAILED);
  });

  it("works from the keyboard", () => {
    show(nestedFile(PATH));
    pin(8).focus();
    expect(document.activeElement).toBe(pin(8));
    fireEvent.click(pin(8), { detail: 0 });
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
  });
});

describe("a line that a commit tab goes to", () => {
  it("is waited for while its lines are added", async () => {
    show();
    const scrolledTo: (string | undefined)[] = [];
    Element.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolledTo.push(this.dataset.rightKey);
    };
    act(() => useUi.setState({ flashLine: "RIGHT:8" }));
    expect(row(8)).toBeNull();
    const piece = { side: "RIGHT", line: 8, text: decodeHtmlText(NESTED.RIGHT.lines[7]!) } as const;
    act(() => setOpenerPiece(roomFileKey(nestedFile(PATH)), piece));
    await waitFor(() => expect(scrolledTo).toContain("RIGHT:8"));
    expect(useUi.getState().toast).toBeNull();
  });
});

describe("Back in a commit tab", () => {
  const COMMIT = { repoPath: "octo/purr", oid: "c1", tab: "commit" } as const;
  const showReadAt = (line: number): void => {
    show();
    act(() => useUi.setState({ activeCommit: COMMIT }));
    act(() => useUi.setState({ commitReturns: [{ side: "RIGHT", line }] }));
  };
  const back = (): Promise<void> => act(() => goBack());

  it("uses a return up once its line is there", async () => {
    showReadAt(20);
    await back();
    expect(useUi.getState().focusLine).toBe("RIGHT:20");
    await waitFor(() => expect(useUi.getState().commitReturns).toEqual([]));
    expect(useUi.getState()).toMatchObject({ activeCommit: COMMIT, toast: null });
  });

  it("keeps one whose line is gone and says so, then leaves the commit", async () => {
    showReadAt(8);
    await back();
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Target line not visible"));
    expect(useUi.getState()).toMatchObject({
      activeCommit: COMMIT,
      commitReturns: [{ side: "RIGHT", line: 8 }],
    });
    await back();
    expect(useUi.getState().activeCommit).toBeNull();
  });
});

describe("the focus", () => {
  it("leaves a row once its line was gone to", async () => {
    show();
    pin(8).focus();
    fireEvent.click(pin(8), { detail: 0 });
    await waitFor(() => expect(document.activeElement).toBe(root()));
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
  });

  it("stays on a row that couldn't show its line", async () => {
    show();
    fails = true;
    pin(8).focus();
    fireEvent.click(pin(8), { detail: 0 });
    await waitFor(() => expect(pin(8).textContent).toContain(FAILED));
    expect(document.activeElement).toBe(pin(8));
  });

  it("goes to the pane when the row goes", () => {
    show();
    pin(8).focus();
    act(() => useUi.setState({ pinOpeningLines: false }));
    expect(document.querySelector("[data-pin-room]")).toBeNull();
    expect(document.activeElement).toBe(root());
  });

  it("goes to the pane when new data has another line in the row", () => {
    const columns = { view: "unified", blame: false, moveLane: false } as const;
    const page = (line: number): ReactNode => (
      <div data-diff-root="">
        <table data-path={PATH}>
          <tbody>
            <PinRoom rows={[[rowFor(line)]]} {...columns} />
          </tbody>
        </table>
      </div>
    );
    const { rerender } = render(page(8));
    pin(8).focus();
    rerender(page(8));
    expect(document.activeElement).toBe(pin(8));
    rerender(page(5));
    expect(document.activeElement).toBe(root());
  });
});
