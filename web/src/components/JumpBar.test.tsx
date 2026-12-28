import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";

import {
  emptyChurn,
  fixtureRef,
  makeFile,
  makeSession,
  renderWithData,
  resetUi,
  withTruncatedElements,
  seedSession,
} from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { readGlobal } from "../lib/uiState.ts";
import { beginNav, isCurrent } from "../navTransaction.ts";
import { openSearch, useUi } from "../store.ts";
import { selectSearchOpen } from "../lib/searchTabs.ts";
import { JumpBar } from "./JumpBar.tsx";
import { iconText } from "../test/iconText.ts";

/** Focus opens the shared tooltip primitive instantly (no hover-intent
 * delay), so this reads a trigger's tooltip content without needing fake
 * timers — same helper as `Header.test.tsx`'s. */
const tooltipTextOf = (trigger: HTMLElement): string | null => {
  fireEvent.focus(trigger);
  const text = screen.getByRole("tooltip").textContent;
  fireEvent.blur(trigger);
  return text;
};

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

describe("JumpBar's History button", () => {
  beforeEach(() => resetUi({ scope: "head" }));

  it("is disabled with no active file", () => {
    resetUi({ scope: "head", path: null });
    renderWithData(<JumpBar />);
    // No active file AND no folder view means JumpBar renders nothing
    // (see the early return for `(dir === null && !path)`) — nothing to gate.
    expect(screen.queryByRole("button", { name: "History" })).toBeNull();
  });

  it("is disabled while a folder is in view but no single file is active", () => {
    resetUi({ scope: "head", path: null, dir: "src" });
    renderWithData(<JumpBar />);
    const button = screen.getByRole("button", { name: "History" });
    expect(button.hasAttribute("disabled")).toBe(true);
  });

  it("is enabled next to Folder view once a file is active, with a tooltip and aria-label", () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    renderWithData(<JumpBar />);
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
    renderWithData(<JumpBar />);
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

  it("opens History popover anchored to the History button", () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    renderWithData(<JumpBar />);
    const button = screen.getByRole("button", { name: "History" });

    fireEvent.click(button);
    expect(useUi.getState().blamePanelOpen).toBe(true);
    const popover = screen.getByRole("dialog", { name: "History" });
    expect(popover).toBeTruthy();
    expect(popover.hasAttribute("data-blame-popover")).toBe(true);

    // Close button dismisses popover
    const closeBtn = popover.querySelector("header button")!;
    fireEvent.click(closeBtn);
    expect(useUi.getState().blamePanelOpen).toBe(false);
  });

  it("opening History closes the other overlay panels but leaves search open", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      notesPanelOpen: true,
      inboxOpen: true,
    });
    openSearch();
    renderWithData(<JumpBar />);
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(useUi.getState().blamePanelOpen).toBe(true);
    expect(useUi.getState().notesPanelOpen).toBe(false);
    expect(selectSearchOpen(useUi.getState())).toBe(true);
    expect(useUi.getState().inboxOpen).toBe(false);
  });
});

describe("JumpBar path tooltip", () => {
  beforeEach(() => resetUi({ scope: "head" }));

  it("shows the full folder path in a tooltip when in folder view", () => {
    resetUi({ scope: "head", dir: "src/deep", path: "src/deep/widget.ts" });
    withTruncatedElements(() => {
      renderWithData(<JumpBar />);
      const label = screen.getByText("src/deep");
      expect(label.hasAttribute("data-folder-label")).toBe(true);
      expect(hoverTooltipTextOf(label)).toBe("src/deep");
    });
  });

  it("renders no tooltip at all on a path segment that isn't actually truncated", () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    renderWithData(<JumpBar />);
    const label = screen.getByText("src");
    fireEvent.mouseEnter(label);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("JumpBar whitespace toggle", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  it("is off by default and flips on click", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/api/whitespace-mode")) {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
          return Promise.resolve(
            new Response(JSON.stringify({ mode: body.mode ?? "hidden" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      }),
    );
    renderWithData(<JumpBar />);
    const button = screen.getByRole("button", { name: "Whitespace" });
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    await waitFor(() => expect(useUi.getState().hideWhitespace).toBe(true));
    expect(button.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(button);
    await waitFor(() => expect(useUi.getState().hideWhitespace).toBe(false));
  });
});

describe("JumpBar comments toggle", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  it("collapses every thread, then offers to expand the unresolved ones", () => {
    renderWithData(<JumpBar />);
    fireEvent.click(screen.getByRole("button", { name: "Collapse comments" }));
    expect(useUi.getState().commentsMode).toBe("collapsed");
    // Expanding returns to where the tab started: resolved threads stay folded.
    fireEvent.click(screen.getByRole("button", { name: "Expand unresolved" }));
    expect(useUi.getState().commentsMode).toBe("open");
    expect(screen.getByRole("button", { name: "Collapse comments" })).toBeTruthy();
  });
});

describe("JumpBar wrap toggle", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  it("is on by default and flips off on click, persisting the choice", () => {
    renderWithData(<JumpBar />);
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

describe("JumpBar removed-lines toggle", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  it("is on by default and flips off on click, persisting the choice", () => {
    renderWithData(<JumpBar />);
    const button = screen.getByRole("button", { name: "Removed" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(tooltipTextOf(button)).toBe("Show lines you reviewed that were removed later");

    fireEvent.click(button);
    expect(useUi.getState().showRemoved).toBe(false);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(readGlobal().showRemoved).toBe(false);

    fireEvent.click(button);
    expect(readGlobal().showRemoved).toBe(true);
  });

  it("is in the ⋯ menu too", async () => {
    renderWithData(<JumpBar />);
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const entry = await screen.findByRole("menuitemcheckbox", { name: "Show removed lines" });
    expect(entry.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(entry);
    expect(useUi.getState().showRemoved).toBe(false);
  });

  it("is offered in All changes only, where the lines show", () => {
    resetUi({ scope: "c1oid", path: "src/widget.ts" });
    renderWithData(<JumpBar />, { session: makeSession({ commits: [rangeCommit("c1oid")] }) });
    expect(screen.queryByRole("button", { name: "Removed" })).toBeNull();
  });
});

describe("JumpBar folder-view toggle", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => queryClient.clear());

  it("enters folder view rooted at the active file's directory", () => {
    renderWithData(<JumpBar />);
    fireEvent.click(screen.getByRole("button", { name: "Folder view" }));
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("labels the folder view and drops back to the single file", () => {
    resetUi({ scope: "head", dir: "src", path: "src/widget.ts" });
    renderWithData(<JumpBar />);
    expect(screen.getAllByText("src").length).toBeGreaterThan(0);
    const button = screen.getByRole("button", { name: "Folder view" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    // The pressed toggle is the only folder-view marker; no separate chip.
    expect(screen.queryByText("folder view")).toBeNull();
    fireEvent.click(button);
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("names the root document 'All files'", () => {
    resetUi({ scope: "head", dir: "", path: "src/widget.ts" });
    renderWithData(<JumpBar />);
    expect(screen.getAllByText("All files").length).toBeGreaterThan(0);
  });
});

describe("JumpBar file-comment affordance", () => {
  beforeEach(() => resetUi({ scope: "head", path: "src/widget.ts" }));

  it("opens the whole-file composer for the active file", () => {
    renderWithData(<JumpBar />);
    expect(useUi.getState().fileComposerPath).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add file comment" }));
    expect(useUi.getState().fileComposerPath).toBe("src/widget.ts");
  });

  it("is hidden in folder view — no single active file to anchor it to", () => {
    resetUi({ scope: "head", dir: "src", path: "src/widget.ts" });
    renderWithData(<JumpBar />);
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
  fileCount: 0,
  mode: "shown" as const,
  checks: null,
  left: "parent",
  baseline: "exact" as const,
  resolution: "fixture-exact",
  churn: emptyChurn,
});

describe("JumpBar context segmented control", () => {
  beforeEach(() => resetUi({ scope: "head", path: "src/widget.ts", context: 3 }));

  it("switches context to 3, 12, or Full when segment buttons are clicked", () => {
    renderWithData(<JumpBar />);
    const seg3 = screen.getByRole("button", { name: "3 lines" });
    const seg12 = screen.getByRole("button", { name: "12" });
    const segFull = screen.getByRole("button", { name: "Full" });

    expect(seg3.getAttribute("aria-pressed")).toBe("true");
    expect(seg12.getAttribute("aria-pressed")).toBe("false");
    expect(segFull.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(seg12);
    expect(useUi.getState().context).toBe(12);

    fireEvent.click(segFull);
    expect(useUi.getState().context).toBe(100000);

    fireEvent.click(seg3);
    expect(useUi.getState().context).toBe(3);
  });
});

describe("JumpBar Base UI menus", () => {
  const testSession = makeSession({
    commits: [rangeCommit("c1oid"), rangeCommit("c2oid")],
    headFiles: [makeFile("src/widget.ts"), makeFile("src/other.ts"), makeFile("docs/readme.md")],
  });

  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, testSession);
  });

  afterEach(() => queryClient.clear());

  it("renders folder and file menu triggers without a commit scope picker or cumulative chip", () => {
    renderWithData(<JumpBar />, { session: testSession });
    expect(screen.queryByRole("button", { name: "Commit scope" })).toBeNull();
    expect(screen.queryByText("cumulative")).toBeNull();
    expect(screen.getByRole("button", { name: "Folder" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "File" })).toBeTruthy();
  });

  it("opens the folder menu and toggles folder view", async () => {
    renderWithData(<JumpBar />, { session: testSession });
    const folderTrigger = screen.getByRole("button", { name: "Folder" });
    fireEvent.click(folderTrigger);

    const toggleItem = await screen.findByText("View this file's folder as document");
    fireEvent.click(toggleItem);
    expect(useUi.getState().dir).toBe("src");
  });

  it("opens the file menu and selects another file", async () => {
    renderWithData(<JumpBar />, { session: testSession });
    const fileTrigger = screen.getByRole("button", { name: "File" });
    fireEvent.click(fileTrigger);

    const otherItem = await screen.findByText("other.ts");
    fireEvent.click(otherItem);
    expect(useUi.getState().path).toBe("src/other.ts");
  });

  it("shows 'from oldPath' chip when file is renamed", () => {
    const renamedSession = makeSession({
      headFiles: [makeFile("src/renamed.ts", { status: "renamed", oldPath: "src/original.ts" })],
    });
    resetUi({ scope: "head", path: "src/renamed.ts" });
    renderWithData(<JumpBar />, { session: renamedSession });
    expect(screen.getByText("from src/original.ts")).toBeTruthy();
  });

  it("renders the reviewed checkbox for the active file", () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    renderWithData(<JumpBar />);
    const checkbox = screen.getByRole("checkbox", { name: "Reviewed" });
    expect(checkbox).toBeTruthy();
    if (checkbox instanceof HTMLInputElement) {
      expect(checkbox.checked).toBe(false);
    }
  });

  it("marks the active file when it has a changed-since-review entry", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/widget.ts", {
          additions: 3,
          deletions: 1,
          coverage: { covered: 4, total: 4, outstanding: 2 },
        }),
      ],
    });
    resetUi({ scope: "head", path: "src/widget.ts" });
    renderWithData(<JumpBar />, { session });
    const marker = screen.getByRole("button", {
      name: "2 reviewed lines changed since your review",
    });
    expect(iconText(marker)).toBe("[rotate-ccw]2");
  });

  it("leaves the marker to the section headers in folder view", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/widget.ts", {
          additions: 3,
          deletions: 1,
          coverage: { covered: 4, total: 4, outstanding: 2 },
        }),
      ],
    });
    resetUi({ scope: "head", dir: "src", path: "src/widget.ts" });
    renderWithData(<JumpBar />, { session });
    expect(screen.queryByRole("button", { name: /changed since your review/ })).toBeNull();
  });
});

describe("JumpBar compact action labels", () => {
  beforeEach(() => resetUi({ scope: "head", path: "src/widget.ts" }));

  // Below a 1200px bar the second half of each label is hidden (CSS); the
  // aria-label keeps the button's name whole at every width.
  it("names every compactable action in full, whatever part of its label shows", () => {
    renderWithData(<JumpBar />);
    for (const [name, text] of [
      ["Folder view", "Folder view"],
      ["Split panel", "[columns-2]Split panel"],
      ["Add file comment", "[message-square]File comment"],
      ["Collapse comments", "Collapse comments"],
      ["3 lines", "3 lines"],
    ] as const) {
      const button = screen.getByRole("button", { name });
      expect(button.getAttribute("aria-label"), name).toBe(name);
      expect(iconText(button), name).toBe(text);
    }
  });

  it("renames the comments toggle in full once threads are collapsed", () => {
    renderWithData(<JumpBar />);
    fireEvent.click(screen.getByRole("button", { name: "Collapse comments" }));
    const button = screen.getByRole("button", { name: "Expand unresolved" });
    expect(button.getAttribute("aria-label")).toBe("Expand unresolved");
    expect(button.textContent).toBe("Expand unresolved");
  });
});

it("picking the file that is open ends a navigation still on its way", async () => {
  resetUi({ scope: "head", path: "src/widget.ts" });
  renderWithData(<JumpBar />, {
    session: makeSession({ headFiles: [makeFile("src/widget.ts"), makeFile("src/other.ts")] }),
  });
  const tx = beginNav("jump", { record: false, departure: null });
  fireEvent.click(screen.getByRole("button", { name: "File" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /widget\.ts/ }));
  expect(isCurrent(tx)).toBe(false);
  expect(useUi.getState().path).toBe("src/widget.ts");
});

describe("JumpBar file path copy", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("copies the open file's full path, and says so", async () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderWithData(<JumpBar />);
    fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));
    await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("Path copied"));
    expect(writeText).toHaveBeenCalledWith("src/widget.ts");
  });

  it("offers nothing to copy while no file is open", () => {
    resetUi({ scope: "head", path: null });
    renderWithData(<JumpBar />);
    expect(screen.queryByRole("button", { name: "Copy…" })).toBeNull();
  });
});

/** Opens the jump bar's ⋯ menu and waits for its items. */
const openMore = async (): Promise<void> => {
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  await screen.findByRole("menuitemcheckbox", { name: /Hide whitespace/ });
};

// Below a 960px bar only the ⋯ menu shows these (a container query, which
// jsdom does not evaluate): the menu must work as the inline controls do.
describe("JumpBar ⋯ menu", () => {
  beforeEach(() => resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: false }));
  afterEach(() => queryClient.clear());

  it("offers the display toggles, the context steps and the reviewed checkbox", async () => {
    renderWithData(<JumpBar />);
    await openMore();
    for (const name of [/Wrap long lines/, /Hide whitespace/, /Reviewed/]) {
      expect(screen.getByRole("menuitemcheckbox", { name })).toBeTruthy();
    }
    expect(screen.getByRole("menuitem", { name: "Collapse comments" })).toBeTruthy();
    expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
      "3 lines",
      "12 lines",
      "Full file",
    ]);
  });

  it("toggles whitespace and sets the context like the inline controls", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/api/whitespace-mode")) {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
          return Promise.resolve(
            new Response(JSON.stringify({ mode: body.mode ?? "hidden" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      }),
    );
    renderWithData(<JumpBar />);
    await openMore();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Hide whitespace/ }));
    await waitFor(() => expect(useUi.getState().hideWhitespace).toBe(true));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /12 lines/ }));
    expect(useUi.getState().context).toBe(12);
  });
});

describe("JumpBar nothingToReview file", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/ws.ts" });
  });
  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("renders the neutral state, renders no Reviewed toggle, and omits Reviewed from the ⋯ menu", async () => {
    const session = makeSession({
      headFiles: [makeFile("src/ws.ts", { reviewed: false, nothingToReview: true })],
      summary: {
        total: 0,
        reviewed: 0,
        remaining: 0,
        size: { total: 0, reviewed: 0 },
        sizeExcludingGenerated: { total: 0, reviewed: 0 },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: null,
        mode: "shown",
      },
    });
    renderWithData(<JumpBar />, { session });

    // 1. In the bar: no checkbox toggle, renders neutral state
    expect(screen.queryByRole("checkbox", { name: /Reviewed/ })).toBeNull();
    const neutral = screen.getByTitle("Only whitespace changed. Show whitespace to review it.");
    expect(neutral).toBeTruthy();
    expect(neutral.hasAttribute("data-nothing-to-review")).toBe(true);
    expect(iconText(neutral)).toBe("[equal-approximately]");

    // 2. In the ⋯ menu: CheckboxItem is omitted
    await openMore();
    expect(screen.queryByRole("menuitemcheckbox", { name: /Reviewed/ })).toBeNull();
  });

  it("when active path is not in session files, renders Reviewed toggle area and comment button and includes Reviewed in the ⋯ menu", async () => {
    resetUi({ scope: "head", path: "src/unknown.ts" });
    const session = makeSession({
      headFiles: [makeFile("src/a.ts", { reviewed: true })],
    });
    renderWithData(<JumpBar />, { session });

    // Comment button is present and enabled
    const commentBtn = screen.getByRole("button", { name: "Add file comment" });
    expect(commentBtn).toBeTruthy();
    expect(commentBtn.hasAttribute("disabled")).toBe(false);

    // In the bar: renders the checkbox toggle (not NothingToReview)
    const checkbox = screen.getByRole("checkbox", { name: "Reviewed" });
    expect(checkbox).toBeTruthy();
    expect(checkbox).toHaveProperty("checked", false);
    expect(
      screen.queryByTitle("Only whitespace changed. Show whitespace to review it."),
    ).toBeNull();

    // In the ⋯ menu: includes Reviewed
    await openMore();
    expect(screen.getByRole("menuitemcheckbox", { name: /Reviewed/ })).toBeTruthy();
  });
});

const blockOf = (src: string, name: string): string => {
  const start = src.indexOf(`const ${name} =`);
  if (start === -1) throw new Error(`missing ${name}`);
  const end = src.indexOf("});", start);
  return src.slice(start, end + 3);
};

describe("jump bar at narrow widths", () => {
  const jumpBarSrc = readFileSync(join(dirname(__filename), "JumpBar.tsx"), "utf-8");
  const copyFileMenuSrc = readFileSync(join(dirname(__filename), "CopyFileMenu.tsx"), "utf-8");

  it("is an inline-size container named jumpbar", () => {
    const bar = blockOf(jumpBarSrc, "jumpbarClass");
    expect(bar).toMatch(/containerType:\s*"inline-size"/);
    expect(bar).toMatch(/containerName:\s*"\[jumpbar\]"/);
  });

  it("clips the path at its own edge instead of painting it under the actions", () => {
    const path = blockOf(jumpBarSrc, "jbPathClass");
    expect(path).toMatch(/overflowX:\s*"clip"/);
    // `hidden` would clip a focused segment's ring above and below.
    expect(path).not.toMatch(/overflow(?:Y)?:\s*"hidden"/);
    expect(path).toMatch(/paddingInline:\s*"2"/);
    expect(path).toMatch(/marginInline:\s*"\[calc\(-1 \* \{spacing\.2\}\)\]"/);
  });

  it("gives way the chips first, then the commit and folder crumbs, and the file name last", () => {
    const chip = Number(/flexShrink:\s*"\[(\d+)\]"/.exec(blockOf(jumpBarSrc, "jbChipClass"))?.[1]);
    const crumb = Number(
      /flexShrink:\s*"\[(\d+)\]"/.exec(blockOf(jumpBarSrc, "jbCrumbClass"))?.[1],
    );
    const fileBlock = blockOf(jumpBarSrc, "jbSegBtnRecipe");
    const file = Number(/file:\s*\{[^}]*flex:\s*"\[0 (\d+) auto\]"/.exec(fileBlock)?.[1]);
    expect(file).toBe(1);
    expect(crumb / file).toBeGreaterThanOrEqual(1e6);
    expect(chip / crumb).toBeGreaterThanOrEqual(1e6);
  });

  it("shrinks a chip to nothing, and a crumb to its icon, never to a sliver of it", () => {
    const chip = blockOf(jumpBarSrc, "jbChipClass");
    expect(chip).toMatch(/minWidth:\s*"\[0\]"/);
    // No box shrinks past its own padding: the chip's is its text's.
    expect(chip).toMatch(/padding:\s*"0"/);
    expect(blockOf(jumpBarSrc, "jbChipTextClass")).toMatch(/paddingInline:\s*"3\.5"/);
    // The global chip is a flex box, whose text never ellipsizes.
    expect(chip).toMatch(/display:\s*"inline-block"/);
    expect(chip).toMatch(/textOverflow:\s*"ellipsis"/);
    const crumb = blockOf(jumpBarSrc, "jbCrumbClass");
    expect(crumb).toMatch(/minWidth:\s*"\[58px\]"/);
    // A separator shrunk with its segment painted half a chevron.
    expect(blockOf(jumpBarSrc, "jbSepcClass")).toMatch(/flex:\s*"none"/);
    expect(blockOf(jumpBarSrc, "jbSegLabelRecipe")).toMatch(/textOverflow:\s*"ellipsis"/);
  });

  it("drops the crumbs whole below a 760px bar", () => {
    expect(blockOf(jumpBarSrc, "jbCrumbClass")).toMatch(
      /"@container jumpbar \(max-width: 760px\)":\s*\{\s*display:\s*"none"/,
    );
  });

  it("moves the display toggles into the ⋯ menu below a 960px bar", () => {
    expect(blockOf(jumpBarSrc, "jbMoreClass")).toMatch(/display:\s*"none"/);
    expect(blockOf(jumpBarSrc, "jbSecondaryClass")).toMatch(
      /"@container jumpbar \(max-width: 960px\)":\s*\{\s*display:\s*"none"/,
    );
    expect(blockOf(jumpBarSrc, "jbMoreClass")).toMatch(
      /"@container jumpbar \(max-width: 960px\)":\s*\{\s*display:\s*"inline-flex"/,
    );
  });

  it("never shrinks the file path's copy button", () => {
    expect(blockOf(copyFileMenuSrc, "copyTriggerRecipe")).toMatch(/flex:\s*"none"/);
  });

  it("drops the long half of the action labels below a 1200px bar", () => {
    expect(blockOf(jumpBarSrc, "jbLongClass")).toMatch(
      /"@container jumpbar \(max-width: 1200px\)":\s*\{\s*display:\s*"none"/,
    );
  });
});
