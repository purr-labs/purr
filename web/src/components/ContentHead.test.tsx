import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";

import {
  emptyChurn,
  fixtureRef,
  makeFile,
  makeSession,
  renderWithData,
  resetUi,
  withTruncatedElements,
} from "../test/fixtures.tsx";
import type { SessionWithRanges } from "../lib/scope.ts";
import { sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { readGlobal } from "../lib/uiState.ts";
import { useUi } from "../store.ts";
import { ContentHead } from "./ContentHead.tsx";

/** Focus opens the shared tooltip primitive instantly (no hover-intent
 * delay), so this reads a trigger's tooltip content without needing fake
 * timers — same helper as `Header.test.tsx`'s. */
const tooltipTextOf = (trigger: HTMLElement): string | null => {
  fireEvent.focus(trigger);
  const text = screen.getByRole("tooltip").textContent;
  fireEvent.blur(trigger);
  return text;
};

describe("ContentHead's History button (moved here from Header)", () => {
  beforeEach(() => resetUi({ scope: "head" }));

  it("is disabled with no active file", () => {
    resetUi({ scope: "head", path: null });
    renderWithData(<ContentHead />);
    // No active file AND no folder view means ContentHead renders nothing
    // (see the early return for `(dir === null && !path)`) — nothing to gate.
    expect(screen.queryByRole("button", { name: "History" })).toBeNull();
  });

  it("is disabled while a folder is in view but no single file is active", () => {
    resetUi({ scope: "head", path: null, dir: "src" });
    renderWithData(<ContentHead />);
    const button = screen.getByRole("button", { name: "History" });
    expect(button.hasAttribute("disabled")).toBe(true);
  });

  it("is enabled next to Folder view once a file is active, with a tooltip and aria-label", () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    renderWithData(<ContentHead />);
    const history = screen.getByRole("button", { name: "History" });
    const folderView = screen.getByRole("button", { name: "Folder view" });
    expect(history.hasAttribute("disabled")).toBe(false);
    expect(history.getAttribute("aria-label")).toBe("History");
    expect(tooltipTextOf(history)).toBe(
      "This file's history (or click a line's B gutter icon for its blame)",
    );
    // Adjacent in the DOM — "next to Folder view". Both buttons are enabled
    // here, so `<Tooltip>` clones its props straight onto each `<button>`
    // rather than wrapping it in an extra span (see `Tooltip.tsx`'s
    // disabled-only wrapping branch) — the two buttons are plain siblings.
    expect(history.nextElementSibling).toBe(folderView);
  });

  it("toggles the Blame panel closed on a second click, rather than staying stuck open", () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    renderWithData(<ContentHead />);
    const button = screen.getByRole("button", { name: "History" });

    fireEvent.click(button);
    expect(useUi.getState().blamePanelOpen).toBe(true);
    expect(useUi.getState().blameTarget).toEqual({
      path: "src/widget.ts",
      side: null,
      line: null,
    });

    fireEvent.click(button);
    expect(useUi.getState().blamePanelOpen).toBe(false);
  });

  it("opening History closes the other overlay panels", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      labelsPanelOpen: true,
      searchPanelOpen: true,
      inboxOpen: true,
    });
    renderWithData(<ContentHead />);
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(useUi.getState().blamePanelOpen).toBe(true);
    expect(useUi.getState().labelsPanelOpen).toBe(false);
    expect(useUi.getState().searchPanelOpen).toBe(false);
    expect(useUi.getState().inboxOpen).toBe(false);
  });
});

// The path/folder label is a plain `<span>` — decorative info, not an
// interactive affordance — so per `Tooltip.tsx`'s opt-in `tabIndex` doc its
// tooltip is hover-only: mouseenter, then the ~400ms intent delay, rather
// than an instant `fireEvent.focus` (same pattern as `CommitRail.test.tsx`'s
// commit-subject tooltip).
const hoverTooltipTextOf = (trigger: HTMLElement): string => {
  vi.useFakeTimers();
  try {
    fireEvent.mouseEnter(trigger);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    return screen.getByRole("tooltip").textContent ?? "";
  } finally {
    vi.useRealTimers();
  }
};

describe("ContentHead path tooltip", () => {
  beforeEach(() => resetUi({ scope: "head" }));

  it("shows the full file path in a tooltip on the (ellipsis-shrinkable) path label", () => {
    resetUi({ scope: "head", path: "src/very/deeply/nested/widget.ts" });
    // jsdom lays nothing out (scrollWidth/clientWidth are always 0), so
    // truncation has to be simulated — see `useIsTruncated`'s doc and this
    // helper's. The stub has to stay live through the assertion too, not
    // just the render call: a query-driven component like `ContentHead`
    // can still re-render (and thus re-run the ref callback) after
    // `render()` itself returns, and reverting the stub in between would
    // flip the ref callback's very next measurement back to "not
    // truncated".
    withTruncatedElements(() => {
      renderWithData(<ContentHead />);
      const label = screen.getByText("src/very/deeply/nested/widget.ts");
      expect(label.className).toContain("content-path");
      expect(hoverTooltipTextOf(label)).toBe("src/very/deeply/nested/widget.ts");
    });
  });

  it("shows the full folder path in a tooltip when in folder view", () => {
    resetUi({ scope: "head", dir: "src/deep", path: "src/deep/widget.ts" });
    withTruncatedElements(() => {
      renderWithData(<ContentHead />);
      const label = screen.getByText("src/deep");
      expect(hoverTooltipTextOf(label)).toBe("src/deep");
    });
  });

  // NIT fix: the shared `<Tooltip>` primitive has no overflow detection of
  // its own, so without `useIsTruncated` gating it, a short path that ISN'T
  // actually clipped would still pop a tooltip repeating the visible text.
  // Default (non-stubbed) jsdom geometry is itself the "not truncated" case.
  it("renders no tooltip at all on a path that isn't actually truncated", () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    renderWithData(<ContentHead />);
    const label = screen.getByText("src/widget.ts");
    fireEvent.mouseEnter(label);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("ContentHead whitespace toggle", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  it("is off by default and flips on click, persisting the choice", () => {
    renderWithData(<ContentHead />);
    const button = screen.getByRole("button", { name: "Whitespace" });
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    expect(useUi.getState().hideWhitespace).toBe(true);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(readGlobal().hideWhitespace).toBe(true);

    fireEvent.click(button);
    expect(useUi.getState().hideWhitespace).toBe(false);
    expect(readGlobal().hideWhitespace).toBe(false);
  });
});

describe("ContentHead wrap toggle", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  it("is on by default and flips off on click, persisting the choice", () => {
    renderWithData(<ContentHead />);
    const button = screen.getByRole("button", { name: "Wrap" });
    expect(button.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(button);
    expect(useUi.getState().wrap).toBe(false);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(readGlobal().wrap).toBe(false);

    fireEvent.click(button);
    expect(useUi.getState().wrap).toBe(true);
    expect(readGlobal().wrap).toBe(true);
  });
});

describe("ContentHead folder-view toggle", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    // `openFolderView`/`closeFolderView` read the session off the actions
    // module's own query-client singleton.
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => queryClient.clear());

  it("enters folder view rooted at the active file's directory", () => {
    renderWithData(<ContentHead />);
    fireEvent.click(screen.getByText("Folder view"));
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("labels the folder view and drops back to the single file", () => {
    resetUi({ scope: "head", dir: "src", path: "src/widget.ts" });
    renderWithData(<ContentHead />);
    expect(screen.getByText("src")).toBeTruthy();
    // The button's label is the constant feature name ("Folder view") in
    // both states — only aria-pressed reflects whether it's currently on.
    const button = screen.getByText("Folder view");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("names the root document 'All files'", () => {
    resetUi({ scope: "head", dir: "", path: "src/widget.ts" });
    renderWithData(<ContentHead />);
    expect(screen.getByText("All files")).toBeTruthy();
  });
});

describe("ContentHead file-comment affordance", () => {
  beforeEach(() => resetUi({ scope: "head", path: "src/widget.ts" }));

  it("opens the whole-file composer for the active file", () => {
    renderWithData(<ContentHead />);
    expect(useUi.getState().fileComposerPath).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add file comment" }));
    expect(useUi.getState().fileComposerPath).toBe("src/widget.ts");
  });

  it("is hidden in folder view — no single active file to anchor it to", () => {
    resetUi({ scope: "head", dir: "src", path: "src/widget.ts" });
    renderWithData(<ContentHead />);
    expect(screen.queryByRole("button", { name: "Add file comment" })).toBeNull();
  });
});

const rangeCommit = (oid: string) => ({
  oid,
  short: oid,
  author: "octocat",
  date: "2026-08-30",
  subject: `commit ${oid}`,
  body: "",
  files: [],
  reviewedCount: 0,
  checks: null,
  churn: emptyChurn,
});

describe("ContentHead commit-range scope", () => {
  const RANGE = "aaaa11..cccc33";
  const rangeSession = (): SessionWithRanges => ({
    ...makeSession({
      commits: [rangeCommit("aaaa11"), rangeCommit("bbbb22"), rangeCommit("cccc33")],
    }),
    ranges: {
      [RANGE]: {
        from: "aaaa11",
        to: "cccc33",
        files: [makeFile("src/widget.ts")],
        churn: {
          handwritten: { additions: 5, deletions: 2 },
          generated: { additions: 3, deletions: 1, totalFiles: 1, files: [] },
          suffixes: [],
        },
      },
    },
  });

  beforeEach(() => resetUi({ scope: RANGE, path: "src/widget.ts" }));

  it("labels the scope as N commits: short..short with the range's combined churn", () => {
    renderWithData(<ContentHead />, { session: rangeSession() });
    expect(screen.getByText("3 commits: aaaa11..cccc33")).toBeTruthy();
    // The combined churn widget: hand-written + generated totals.
    expect(screen.getByText("+8")).toBeTruthy();
    expect(screen.getByText("−3")).toBeTruthy();
  });
});
