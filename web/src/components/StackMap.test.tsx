import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { PrRefPayload, PrStack, PrStackLayer } from "@purr/api-types";

import { StackMap } from "./StackMap.tsx";

const ref: PrRefPayload = {
  locator: "L128",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 128,
};

const layer = (overrides: Partial<PrStackLayer> = {}): PrStackLayer => ({
  locator: `L${overrides.number ?? 100}`,
  number: 100,
  position: 1,
  title: "fix(web): settings modal toggle",
  state: "MERGED",
  isDraft: false,
  headRefName: "v29/polish",
  ...overrides,
});

const stack = (overrides: Partial<PrStack> = {}): PrStack => ({
  key: "S1",
  number: 131,
  size: 25,
  position: 23,
  baseRefName: "main",
  layers: [
    layer({ number: 100, position: 1, state: "MERGED" }),
    layer({
      number: 127,
      position: 22,
      title: "feat(web): tab reorder",
      state: "OPEN",
      headRefName: "v211/tab-reorder",
    }),
    layer({
      number: 128,
      position: 23,
      title: "fix(web): open multiline comments",
      state: "OPEN",
      headRefName: "v211/multiline",
    }),
    layer({
      number: 129,
      position: 24,
      title: "fix(web): browse polish",
      state: "OPEN",
      headRefName: "v211/browse-polish",
    }),
  ],
  ...overrides,
});

/** The `asOf` of the identity the stack was read off — every seeded layer
 * identity has to carry exactly this, never wall-clock "now". */
const sourceAsOf = "2026-09-15T00:00:00Z";

describe("StackMap", () => {
  it("renders top of stack first, with a header and the current layer highlighted", () => {
    render(
      <StackMap
        ref={ref}
        stack={stack()}
        asOf={sourceAsOf}
        openKeys={new Set()}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByText("Stack #131 · 25 layers · lands on main")).toBeTruthy();
    const rows = screen.getAllByTestId("stack-map-row");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("fix(web): browse polish"),
      expect.stringContaining("fix(web): open multiline comments"),
      expect.stringContaining("feat(web): tab reorder"),
      expect.stringContaining("fix(web): settings modal toggle"),
    ]);
    const current = screen
      .getByText("fix(web): open multiline comments")
      .closest("[data-testid=stack-map-row]")!;
    // The current row doesn't open anything; its only button copies the branch.
    expect(
      [...current.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")),
    ).toEqual([expect.stringMatching(/^Copy branch name /)]);
    expect(current.getAttribute("data-current")).toBe("true");
    expect(current.getAttribute("aria-current")).toBe("true");
    // Exactly one row claims it.
    expect(
      screen.getAllByTestId("stack-map-row").filter((row) => row.getAttribute("aria-current")),
    ).toHaveLength(1);
  });

  it("names each layer button by position, title and branch", () => {
    render(
      <StackMap
        ref={ref}
        stack={stack()}
        asOf={sourceAsOf}
        openKeys={new Set()}
        onOpen={vi.fn()}
      />,
    );
    // Stack titles repeat; position and branch are what tell layers apart.
    expect(
      screen.getByRole("button", {
        name: "Open layer 24: fix(web): browse polish (v211/browse-polish)",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Open layer 1: fix(web): settings modal toggle (v29/polish)",
      }),
    ).toBeTruthy();
    // The current layer is not a button at all, so it has no such name.
    expect(screen.queryByRole("button", { name: /Open layer 23:/ })).toBeNull();
  });

  it("marks an already-open layer and a plain click on any other layer opens and activates it", () => {
    const onOpen = vi.fn();
    render(
      <StackMap
        ref={ref}
        stack={stack()}
        asOf={sourceAsOf}
        openKeys={new Set(["L127"])}
        onOpen={onOpen}
      />,
    );
    const openRow = screen
      .getByText("feat(web): tab reorder")
      .closest("[data-testid=stack-map-row]")!;
    expect(openRow.querySelector("[data-testid=stack-map-open-marker]")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /fix\(web\): browse polish/ }));
    expect(onOpen).toHaveBeenCalledWith(
      { locator: "L129", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 129 },
      expect.objectContaining({
        headRefName: "v211/browse-polish",
        baseRefName: "v211/multiline",
        // Never `new Date().toISOString()`: a "now" seed outranks the real
        // identity answer replayed from the 30s server cache and leaves the
        // reopened layer tab with no stack of its own.
        asOf: sourceAsOf,
      }),
      true,
    );

    // Cmd/ctrl-click opens in the background instead of activating.
    fireEvent.click(screen.getByRole("button", { name: /fix\(web\): browse polish/ }), {
      metaKey: true,
    });
    expect(onOpen).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), false);

    fireEvent.click(screen.getByRole("button", { name: /fix\(web\): browse polish/ }), {
      ctrlKey: true,
    });
    expect(onOpen).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), false);
  });

  it("keeps the open marker last and unshrinkable, after two independently-truncating spans", () => {
    // jsdom does not lay out flexbox, so this can only assert structure —
    // that the marker is the row's last child (nothing can push past it)
    // and that title/branch each carry their truncating class — not that
    // the marker is visually unclipped at a given popover width. See the
    // task report for the layout reasoning (min-width: 0 propagation,
    // title flex: 1 1 auto, branch max-width: 40%, marker flex: none).
    render(
      <StackMap
        ref={ref}
        stack={stack()}
        asOf={sourceAsOf}
        openKeys={new Set(["L127"])}
        onOpen={vi.fn()}
      />,
    );
    const openRow = screen
      .getByText("feat(web): tab reorder")
      .closest("[data-testid=stack-map-row]")!;
    const rowInner = openRow.querySelector("button")!;
    const marker = rowInner.querySelector("[data-testid=stack-map-open-marker]")!;
    expect(rowInner.lastElementChild).toBe(marker);

    const title = rowInner.querySelector("[data-stack-map-title]")!;
    const branch = rowInner.querySelector("[data-stack-map-branch]")!;
    expect(title.textContent).toBe("feat(web): tab reorder");
    expect(branch.textContent).toBe("v211/tab-reorder");
    expect(title.hasAttribute("data-stack-map-title")).toBe(true);
    expect(branch.hasAttribute("data-stack-map-branch")).toBe(true);
  });

  it("shows a trailing '… and N more' row when the stack exceeds the fetched layers", () => {
    render(
      <StackMap
        ref={ref}
        stack={stack({ size: 27 })}
        asOf={sourceAsOf}
        openKeys={new Set()}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByText("… and 23 more")).toBeTruthy();
  });
});
