import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render as rtlRender, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { queryClient } from "../queryClient.ts";
import type { PrRefPayload } from "@purr/api-types";

import { makeAuth, makeSession, resetUi } from "../test/fixtures.tsx";
import { activityKey, sessionKey } from "../queries.ts";
import { actingKey, adoptActing } from "../queries/acting.ts";
import { TAB_GROUP_COLOR_CONFIG } from "../lib/tabGroupColors.ts";
import { useUi } from "../store.ts";
import { SessionList } from "./SessionList.tsx";
import { SessionsMenu } from "./SessionsMenu.tsx";
import { seedAuth } from "../test/hosts.ts";
import { heldActivity } from "../test/lists.ts";

// SessionList observes group status through the rendering QueryClient.
const render = (ui: ReactElement) =>
  rtlRender(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);

const prA: PrRefPayload = {
  locator: "L7",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
};
const prA2: PrRefPayload = {
  locator: "L8",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 8,
};
const prB: PrRefPayload = {
  locator: "L42",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 42,
};

const answer = (identityKey: string, login: string) => ({
  identityKey,
  login,
  revision: `rev.${identityKey}`,
  scopes: {
    repo: { key: "octo/purr", label: "octo/purr" },
    owner: { key: "octo", label: "octo" },
  },
  notice: null,
  choices: [],
  previousRevision: null,
});
const tagsOf = (row: string): string[] => {
  const el = document.querySelector(`[data-session-key="${row}"]`);
  return [...(el?.querySelectorAll("[data-identity-tag]") ?? [])].map(
    (tag) => tag.getAttribute("data-identity-user") ?? "",
  );
};
const slotOf = (row: string): Element | null | undefined =>
  document.querySelector(`[data-session-key="${row}"]`)?.querySelector("[data-session-identity]");

const hover = (row: string): void => {
  const tag = document.querySelector(`[data-session-key="${row}"] [data-identity-tag]`)!;
  vi.useFakeTimers();
  fireEvent.mouseEnter(tag);
  act(() => {
    vi.advanceTimersByTime(800);
  });
  vi.useRealTimers();
};

describe("SessionList", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [], lastReviewRef: null, identities: {} }));

  it("renders null when tabs is empty", () => {
    const { container } = render(<SessionList />);
    expect(container.firstChild).toBeNull();
    expect(container.querySelector("[data-session-list]")).toBeNull();
  });

  it("renders the Open sessions band with heading showing the count", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      identities: {
        L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
        L42: { title: "Teach widget to purr", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    const { container } = render(<SessionList />);
    expect(container.querySelector("[data-session-list]")).toBeDefined();
    expect(screen.getByRole("heading", { name: "Open sessions 2" })).toBeDefined();
    // The row shows "owner/repo#N", and so does its accessible name.
    expect(screen.getByText("purr#7")).toBeDefined();
    expect(screen.getByText("Add widgets")).toBeDefined();
    expect(screen.getByRole("button", { name: "octo/purr#7 — Add widgets" })).toBeDefined();
    expect(screen.getByText("widgets#42")).toBeDefined();
    expect(
      screen.getByRole("button", { name: "octo/widgets#42 — Teach widget to purr" }),
    ).toBeDefined();
  });

  it("clicking a row activates that session and restores review", () => {
    resetUi({
      pr: null,
      tabs: [prA],
      identities: {
        L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);
    expect(useUi.getState().pr).toBeNull();

    const row = screen.getByRole("button", { name: /^octo\/purr#7/i });
    fireEvent.click(row);

    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);
  });

  it("renders grouped sessions with custom headers and collapse toggle", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      tabGroups: [
        {
          id: "g1",
          name: "Feature Team",
          color: "teal",
          branch: "feat/widgets",
          keys: ["L7", "L42"],
        },
      ],
      identities: {
        L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
        L42: { title: "Teach widget to purr", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);
    expect(screen.getByText("Feature Team")).toBeDefined();
    expect(screen.getByText("feat/widgets")).toBeDefined();

    // Toggle collapse
    const collapseBtn = screen.getByRole("button", { name: /Collapse Feature Team/ });
    fireEvent.click(collapseBtn);
    expect(useUi.getState().tabGroups[0]?.collapsed).toBe(true);
  });

  it("shows repository names for grouped sessions with the same number and title", () => {
    const otherPr: PrRefPayload = {
      locator: "L77",
      repoPath: "octo/widgets",
      repoName: "widgets",
      repoOwner: "octo",
      number: 7,
    };
    resetUi({
      pr: null,
      tabs: [prA, otherPr],
      tabGroups: [{ id: "g1", name: "Release", keys: ["L7", "L77"] }],
      identities: {
        L7: { title: "Release", asOf: "2026-09-01T00:00:00Z" },
        L77: { title: "Release", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);
    expect(screen.getByText("purr#7")).toBeDefined();
    expect(screen.getByText("widgets#7")).toBeDefined();
  });

  it("multi-select allows selecting rows and grouping them", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      tabGroups: [],
      identities: {
        L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
        L42: { title: "Teach widget to purr", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);

    // Select both rows via checkboxes
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);

    // Selection bar appears
    expect(screen.getByText("2 selected")).toBeDefined();

    // Click "Group selected"
    fireEvent.click(screen.getByRole("button", { name: "Group selected" }));

    // Dialog appears with input
    const input = screen.getByPlaceholderText("Group name");
    fireEvent.change(input, { target: { value: "Selected Group" } });
    fireEvent.click(screen.getByRole("button", { name: "Save group" }));

    const state = useUi.getState();
    expect(state.tabGroups).toHaveLength(1);
    expect(state.tabGroups[0]?.name).toBe("Selected Group");
    expect(state.tabGroups[0]?.keys).toEqual(["L7", "L42"]);
  });

  it("header action buttons trigger auto-group, sort, and sweep closed", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      identities: {
        L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z", state: "MERGED" },
        L42: {
          title: "Teach widget to purr",
          asOf: "2026-09-01T00:00:00Z",
          state: "OPEN",
        },
      },
    });

    render(<SessionList />);

    // Click "Sweep closed" button
    const sweepBtn = screen.getByRole("button", { name: "Sweep closed" });
    fireEvent.click(sweepBtn);

    // prA was merged so it was swept!
    expect(useUi.getState().tabs).toEqual([prB]);
  });

  it("custom group menu allows moving group up and down", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      tabGroups: [
        {
          id: "g1",
          name: "Feature Team",
          color: "teal",
          keys: ["L7"],
        },
      ],
      identities: {
        L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
        L42: { title: "Teach widget to purr", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);

    const menuBtn = screen.getByRole("button", { name: "Actions for group Feature Team" });
    fireEvent.click(menuBtn);

    const moveDownItem = screen.getByText("Move group down");
    expect(moveDownItem).toBeDefined();
    const moveUpItem = screen.getByText("Move group up");
    expect(moveUpItem).toBeDefined();

    // Move group down past prB
    fireEvent.click(moveDownItem);
    expect(useUi.getState().tabs).toEqual([prB, prA]);

    // Move group back up
    fireEvent.click(screen.getByRole("button", { name: "Actions for group Feature Team" }));
    fireEvent.click(screen.getByText("Move group up"));
    expect(useUi.getState().tabs).toEqual([prA, prB]);
  });

  it("custom group keyboard ⌥⇧↑ / ⌥⇧↓ moves group", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      tabGroups: [
        {
          id: "g1",
          name: "Feature Team",
          color: "teal",
          keys: ["L7"],
        },
      ],
      identities: {
        L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
        L42: { title: "Teach widget to purr", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);

    const groupHeader = screen.getByTestId("group-header-g1");
    fireEvent.keyDown(groupHeader, { key: "ArrowDown", altKey: true, shiftKey: true });
    expect(useUi.getState().tabs).toEqual([prB, prA]);

    fireEvent.keyDown(groupHeader, { key: "ArrowUp", altKey: true, shiftKey: true });
    expect(useUi.getState().tabs).toEqual([prA, prB]);
  });

  it("dragging custom group header reorders the entire group", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      tabGroups: [
        {
          id: "g1",
          name: "Feature Team",
          color: "teal",
          keys: ["L7"],
        },
      ],
      identities: {
        L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
        L42: { title: "Teach widget to purr", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);

    const groupHeader = screen.getByTestId("group-header-g1");
    groupHeader.getBoundingClientRect = () => new DOMRect(0, 0, 360, 40);

    const rowB = screen.getByRole("button", { name: /^octo\/widgets#42/i });
    rowB.getBoundingClientRect = () => new DOMRect(0, 50, 360, 40);

    fireEvent.pointerDown(groupHeader, { pointerId: 1, clientY: 10, button: 0 });
    fireEvent(
      window,
      new PointerEvent("pointermove", { pointerId: 1, clientY: 60, bubbles: true }),
    );
    expect(groupHeader.classList.contains("dragging")).toBe(true);

    fireEvent(window, new PointerEvent("pointerup", { pointerId: 1, clientY: 60, bubbles: true }));
    expect(useUi.getState().tabs).toEqual([prB, prA]);
  });

  it("Auto-group now button triggers autoGroupNow in Open sessions toolbar", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      tabGroups: [],
      identities: {
        L7: { title: "Shared Feature Title", asOf: "2026-09-01T00:00:00Z" },
        L42: { title: "Shared Feature Title", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);
    const btn = screen.getByRole("button", { name: "Auto-group now" });
    expect(btn).toBeDefined();

    fireEvent.click(btn);
    expect(useUi.getState().tabGroups).toHaveLength(1);
    expect(useUi.getState().tabGroups[0]?.title).toBe("Shared Feature Title");
  });

  it("dragging row in Open sessions view shows drop indicator line on target row", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      tabGroups: [],
      identities: {
        L7: { title: "PR A", asOf: "2026-09-01T00:00:00Z" },
        L42: { title: "PR B", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    const { container } = render(<SessionList />);

    const rowA = screen.getByRole("button", { name: /^octo\/purr#7/i });
    const rowB = screen.getByRole("button", { name: /^octo\/widgets#42/i });
    rowA.getBoundingClientRect = () => new DOMRect(0, 0, 360, 40);
    rowB.getBoundingClientRect = () => new DOMRect(0, 50, 360, 40);

    const wrappers = container.querySelectorAll("[data-session-key]");
    expect(wrappers).toHaveLength(2);

    fireEvent.pointerDown(rowA, { pointerId: 1, clientY: 10, button: 0 });
    fireEvent(
      window,
      new PointerEvent("pointermove", { pointerId: 1, clientY: 70, bubbles: true }),
    );

    // Drop indicator appears on row B
    expect(wrappers[1]?.classList.contains("drop-after")).toBe(true);

    fireEvent(window, new PointerEvent("pointerup", { pointerId: 1, clientY: 70, bubbles: true }));
    expect(wrappers[1]?.classList.contains("drop-after")).toBe(false);
    expect(useUi.getState().tabs).toEqual([prB, prA]);
  });

  it("stack header includes ⋯ menu with move, close all, and sweep closed", () => {
    const sKey = "S100";
    resetUi({
      pr: null,
      tabs: [prA, prA2, prB],
      tabGroups: [],
      identities: {
        L7: {
          title: "PR 7",
          asOf: "2026-09-01T00:00:00Z",
          state: "MERGED",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 1,
            baseRefName: "main",
            layers: [],
          },
        },
        L8: {
          title: "PR 8",
          asOf: "2026-09-01T00:00:00Z",
          state: "OPEN",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 2,
            baseRefName: "main",
            layers: [],
          },
        },
        L42: {
          title: "Widgets PR",
          asOf: "2026-09-01T00:00:00Z",
          state: "OPEN",
        },
      },
    });

    render(<SessionList />);

    expect(screen.getByTestId(`stack-group-header-${sKey}`)).toBeDefined();
    const menuBtn = screen.getByRole("button", { name: "Actions for Stack #100" });
    expect(menuBtn).toBeDefined();
    fireEvent.click(menuBtn);

    expect(screen.getByText("Move stack up")).toBeDefined();
    expect(screen.getByText("Move stack down")).toBeDefined();
    expect(screen.getByText("Close all in stack")).toBeDefined();
    expect(screen.getByText("Sweep merged & closed")).toBeDefined();

    // Move stack down past prB
    fireEvent.click(screen.getByText("Move stack down"));
    expect(useUi.getState().tabs).toEqual([prB, prA, prA2]);

    // Move stack back up
    fireEvent.click(screen.getByRole("button", { name: "Actions for Stack #100" }));
    fireEvent.click(screen.getByText("Move stack up"));
    expect(useUi.getState().tabs).toEqual([prA, prA2, prB]);

    // Sweep merged & closed: prA was MERGED so it is closed, prA2 stays
    fireEvent.click(screen.getByRole("button", { name: "Actions for Stack #100" }));
    fireEvent.click(screen.getByText("Sweep merged & closed"));
    expect(useUi.getState().tabs).toEqual([prA2, prB]);

    // Close all in stack: closes prA2
    fireEvent.click(screen.getByRole("button", { name: "Actions for Stack #100" }));
    fireEvent.click(screen.getByText("Close all in stack"));
    expect(useUi.getState().tabs).toEqual([prB]);
  });

  it("stack header keyboard ⌥⇧↑ / ⌥⇧↓ moves stack", () => {
    resetUi({
      pr: null,
      tabs: [prA, prA2, prB],
      tabGroups: [],
      identities: {
        L7: {
          title: "PR 7",
          asOf: "2026-09-01T00:00:00Z",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 1,
            baseRefName: "main",
            layers: [],
          },
        },
        L8: {
          title: "PR 8",
          asOf: "2026-09-01T00:00:00Z",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 2,
            baseRefName: "main",
            layers: [],
          },
        },
        L42: { title: "Widgets PR", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);

    const stackHeader = screen.getByTestId("stack-group-header-S100");
    fireEvent.keyDown(stackHeader, { key: "ArrowDown", altKey: true, shiftKey: true });
    expect(useUi.getState().tabs).toEqual([prB, prA, prA2]);

    fireEvent.keyDown(stackHeader, { key: "ArrowUp", altKey: true, shiftKey: true });
    expect(useUi.getState().tabs).toEqual([prA, prA2, prB]);
  });

  it("dragging stack header reorders the entire stack", () => {
    resetUi({
      pr: null,
      tabs: [prA, prA2, prB],
      tabGroups: [],
      identities: {
        L7: {
          title: "PR 7",
          asOf: "2026-09-01T00:00:00Z",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 1,
            baseRefName: "main",
            layers: [],
          },
        },
        L8: {
          title: "PR 8",
          asOf: "2026-09-01T00:00:00Z",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 2,
            baseRefName: "main",
            layers: [],
          },
        },
        L42: { title: "Widgets PR", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);

    const stackHeader = screen.getByTestId("stack-group-header-S100");
    stackHeader.getBoundingClientRect = () => new DOMRect(0, 0, 360, 40);

    const rowB = screen.getByRole("button", { name: /^octo\/widgets#42/i });
    rowB.getBoundingClientRect = () => new DOMRect(0, 100, 360, 40);

    fireEvent.pointerDown(stackHeader, { pointerId: 1, clientY: 10, button: 0 });
    fireEvent(
      window,
      new PointerEvent("pointermove", { pointerId: 1, clientY: 110, bubbles: true }),
    );
    expect(stackHeader.classList.contains("dragging")).toBe(true);

    fireEvent(window, new PointerEvent("pointerup", { pointerId: 1, clientY: 110, bubbles: true }));
    expect(useUi.getState().tabs).toEqual([prB, prA, prA2]);
  });

  it("stack header allows collapsing the stack in SessionList, displaying repo name in collapsed view", () => {
    resetUi({
      pr: null,
      tabs: [prA, prA2, prB],
      tabGroups: [],
      identities: {
        L7: {
          title: "PR 7",
          asOf: "2026-09-01T00:00:00Z",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 1,
            baseRefName: "main",
            layers: [],
          },
        },
        L8: {
          title: "PR 8",
          asOf: "2026-09-01T00:00:00Z",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 2,
            baseRefName: "main",
            layers: [],
          },
        },
        L42: { title: "Widgets PR", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);

    // Initially expanded
    expect(screen.getByText("PR 7")).toBeDefined();
    expect(screen.getByText("purr#7")).toBeDefined();

    // Click collapse button
    const collapseBtn = screen.getByRole("button", { name: "Collapse Stack #100" });
    fireEvent.click(collapseBtn);

    expect(useUi.getState().collapsedStackKeys).toContain("S100");

    // Shows repo name in collapsed view!
    expect(screen.getByText("Stack #100")).toBeDefined();
    expect(screen.getByText("octo/purr · 2 of 2 open · lands on main")).toBeDefined();

    // Member rows hidden
    expect(screen.queryByText("PR 7")).toBeNull();

    // Click expand
    const expandBtn = screen.getByRole("button", { name: "Expand Stack #100" });
    fireEvent.click(expandBtn);
    expect(useUi.getState().collapsedStackKeys).not.toContain("S100");
    expect(screen.getByText("PR 7")).toBeDefined();
  });

  it("row options menu allows adding to group (with group color), creating a new group, removing from group, and closing session", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      tabGroups: [
        {
          id: "g1",
          name: "Group 1",
          color: "teal",
          keys: ["L7"],
        },
        {
          id: "g2",
          name: "Group 2",
          color: "amber",
          keys: ["L42"],
        },
      ],
      identities: {
        L7: { title: "PR 7", asOf: "2026-09-01T00:00:00Z" },
        L42: { title: "Widgets PR", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);

    // Options menu button for prA
    const menuBtnA = screen.getByRole("button", { name: "Actions for octo/purr#7" });
    fireEvent.click(menuBtnA);

    // Shows "Add to group" with Group 2 and its color dot
    expect(screen.getByText("Add to group")).toBeDefined();
    const group2Item = screen.getByRole("menuitem", { name: "Group 2" });
    expect(group2Item).toBeDefined();
    const dot = group2Item.querySelector<HTMLElement>('[data-group-color="amber"]');
    expect(dot).not.toBeNull();
    expect(dot?.style.getPropertyValue("--group-dot")).toBe(TAB_GROUP_COLOR_CONFIG.amber.dot);
    // Shows "Remove from group" and "New group with this PR" and "Close session"
    expect(screen.getByText("Remove from group")).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "New group with this PR" })).toBeDefined();
    expect(screen.getByText("Close session")).toBeDefined();

    // Click "Remove from group"
    fireEvent.click(screen.getByText("Remove from group"));
    expect(useUi.getState().tabGroups.find((g) => g.id === "g1")).toBeUndefined();

    // Open options menu again on prA and create a new group with this PR
    fireEvent.click(screen.getByRole("button", { name: "Actions for octo/purr#7" }));
    expect(screen.queryByText("Remove from group")).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "New group with this PR" }));
    const createdGroup = useUi.getState().tabGroups.find((g) => g.keys.includes("L7"));
    expect(createdGroup?.name).toBe("PR 7");

    // Multi-select bar's "Add to group" also renders group colors
    fireEvent.click(screen.getByRole("checkbox", { name: "Select octo/purr#7" }));
    fireEvent.click(screen.getByRole("button", { name: "Add to group" }));
    const barGroup2 = screen.getByRole("menuitem", { name: "Group 2" });
    expect(
      barGroup2
        .querySelector<HTMLElement>('[data-group-color="amber"]')
        ?.style.getPropertyValue("--group-dot"),
    ).toBe(TAB_GROUP_COLOR_CONFIG.amber.dot);

    // Open options menu again on prA and close session
    fireEvent.click(screen.getByRole("button", { name: "Actions for octo/purr#7" }));
    fireEvent.click(screen.getByText("Close session"));
    expect(useUi.getState().tabs).toEqual([prB]);
  });

  it("a tab still opening offers no PR reference to copy and no group to name after it", () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    resetUi({ pr: null, tabs: [prA, { locator: "L9" }] });
    render(<SessionList />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Loading…" }));
    const copy = screen.getByRole("menuitem", { name: "Copy PR reference" });
    const group = screen.getByRole("menuitem", { name: "New group with this PR" });
    expect(copy.getAttribute("aria-disabled")).toBe("true");
    expect(group.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(copy);
    fireEvent.click(group);
    expect(writeText).not.toHaveBeenCalled();
    expect(useUi.getState().tabGroups).toEqual([]);
  });

  it("⌥⇧↓ / ⌥⇧↑ in SessionList reorders non-contiguous stack members in display space", () => {
    // tabs[] = [prA2 (pos 2), prB (singleton), prA (pos 1)] — non-contiguous in store,
    // rendered in display order as [prA, prA2, prB].
    resetUi({
      pr: null,
      tabs: [prA2, prB, prA],
      identities: {
        L7: {
          title: "Layer 1",
          asOf: "2026-09-01T00:00:00Z",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 1,
            baseRefName: "main",
            layers: [],
          },
        },
        L8: {
          title: "Layer 2",
          asOf: "2026-09-01T00:00:00Z",
          stack: {
            key: "S100",
            number: 100,
            size: 2,
            position: 2,
            baseRefName: "main",
            layers: [],
          },
        },
        L42: { title: "Singleton", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    const { container } = render(<SessionList />);
    const rowA = screen.getByRole("button", { name: "octo/purr#7 — Layer 1" });
    rowA.focus();
    fireEvent.keyDown(rowA, { key: "ArrowDown", altKey: true, shiftKey: true });
    expect(useUi.getState().tabs).toEqual([prB, prA2, prA]);
    const rowsAfter = [...container.querySelectorAll<HTMLElement>("[data-session-key]")];
    expect(rowsAfter.map((r) => r.dataset.sessionKey)).toEqual(["L42", "L7", "L8"]);
  });

  describe("you as every identity (spec §4)", () => {
    afterEach(() => queryClient.clear());

    it("a background tab's review request to the second identity lights its row as a request", () => {
      const seen = {
        seenAt: "2026-09-01T00:00:00Z",
        updatedAt: "2026-09-01T00:00:00Z",
        headOid: "a",
      };
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        lastSeen: { L7: seen, L42: seen },
        identities: {
          L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
          L42: { title: "Teach widget to purr", asOf: "2026-09-01T00:00:00Z" },
        },
      });
      seedAuth(makeAuth({ you: ["octocat", "hubot"] }));
      // The strip's login is octocat's; hubot is another of your identities.
      queryClient.setQueryData(sessionKey(prA), makeSession({ viewerLogin: "octocat" }));
      queryClient.setQueryData(
        activityKey([prA, prB]),
        heldActivity({
          L42: {
            updatedAt: "2026-09-01T00:00:00Z",
            headOid: "a",
            checksOverall: "none",
            events: [{ type: "review_requested", at: "2026-09-02T00:00:00Z", login: "HUBOT" }],
          },
        }),
      );
      const { container } = render(<SessionList />);
      const row = screen
        .getByRole("button", { name: /^octo\/widgets#42/ })
        .closest("[data-session-row]");
      expect(row?.querySelector("[data-kind]")?.getAttribute("data-kind")).toBe("review-requested");
      expect(container.querySelector("[data-session-list]")).not.toBeNull();
    });
  });

  describe("each tab's identity (spec §8, Task B4)", () => {
    const prC: PrRefPayload = {
      locator: "L9",
      repoPath: "octo/gadgets",
      repoName: "gadgets",
      repoOwner: "octo",
      number: 9,
    };
    const identities = [
      {
        identityKey: "u-octo",
        login: "octocat",
        source: "gh" as const,
        status: "active" as const,
        confirmed: true,
      },
      {
        identityKey: "u-hub",
        login: "hubot",
        source: "gh" as const,
        status: "active" as const,
        confirmed: true,
      },
    ];
    const setUp = (): void => {
      resetUi({
        pr: prA,
        tabs: [prA, prB, prC],
        identities: {
          L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
          L42: { title: "Teach widget", asOf: "2026-09-01T00:00:00Z" },
          L9: { title: "Gadget", asOf: "2026-09-01T00:00:00Z" },
        },
        tabActing: { L42: "u-hub" },
      });
      seedAuth(makeAuth({ you: ["octocat", "hubot"], identities }));
      queryClient.setQueryData(actingKey(prA), answer("u-octo", "octocat"));
    };
    const fetchSpy = vi.fn();
    beforeEach(() => {
      fetchSpy.mockReset();
      vi.stubGlobal("fetch", fetchSpy);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      queryClient.clear();
    });

    it("two identities: band rows show each tab's tag (answered tab by its answer, restored tab by tabActing, unanswered tab an empty slot)", async () => {
      setUp();
      render(<SessionList />);
      await waitFor(() => expect(tagsOf("L7")).toEqual(["u-octo"]));
      await waitFor(() => expect(tagsOf("L42")).toEqual(["u-hub"]));
      expect(tagsOf("L9")).toEqual([]);
      expect(slotOf("L9")).not.toBeNull();
    });

    it("a tab bound to an identity no longer stored draws no tag (not its raw id)", async () => {
      setUp();
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        identities: {
          L7: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
          L42: { title: "Teach widget", asOf: "2026-09-01T00:00:00Z" },
        },
        tabActing: { L42: "u-gone" },
      });
      render(<SessionList />);
      await waitFor(() => expect(tagsOf("L7")).toEqual(["u-octo"]));
      expect(tagsOf("L42")).toEqual([]);
      expect(document.body.textContent).not.toContain("u-gone");
    });

    it("switching a tab's identity updates its row tag", async () => {
      setUp();
      render(<SessionList />);
      await waitFor(() => expect(tagsOf("L7")).toEqual(["u-octo"]));
      act(() => {
        // The caller stores the adopted answer, as `ensureActing` and the switch do.
        queryClient.setQueryData(actingKey(prA), adoptActing(prA, answer("u-hub", "hubot")));
      });
      await waitFor(() => expect(tagsOf("L7")).toEqual(["u-hub"]));
    });

    it("the popover ledger shows the same tags", async () => {
      setUp();
      render(<SessionsMenu variant="capsule" />);
      fireEvent.click(screen.getByRole("button", { name: /Open pull requests/ }));
      await waitFor(() => expect(tagsOf("L42")).toEqual(["u-hub"]));
      expect(tagsOf("L7")).toEqual(["u-octo"]);
      expect(slotOf("L9")).not.toBeNull();
    });

    it("rendering the band makes no request", async () => {
      setUp();
      render(<SessionList />);
      await waitFor(() => expect(tagsOf("L7")).toEqual(["u-octo"]));
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("a tabActing-only change updates the row tag", async () => {
      setUp();
      render(<SessionList />);
      await waitFor(() => expect(tagsOf("L42")).toEqual(["u-hub"]));
      act(() => {
        useUi.setState({ tabActing: { L42: "u-octo" } });
      });
      await waitFor(() => expect(tagsOf("L42")).toEqual(["u-octo"]));
    });

    it("band: hovering a row through its tag opens the row tip, which names the login; the tag has no tooltip of its own", async () => {
      setUp();
      render(<SessionList />);
      await waitFor(() => expect(tagsOf("L7")).toEqual(["u-octo"]));
      hover("L7");
      const tips = [...document.querySelectorAll('[role="tooltip"]')];
      expect(tips).toHaveLength(1);
      expect(tips[0]?.textContent).toContain("octo/purr#7");
      expect(tips[0]?.textContent).toContain("@octocat");
    });

    it("popover: hovering a row through its tag opens the tab card, which names the login", async () => {
      setUp();
      render(<SessionsMenu variant="capsule" />);
      fireEvent.click(screen.getByRole("button", { name: /Open pull requests/ }));
      await waitFor(() => expect(tagsOf("L42")).toEqual(["u-hub"]));
      hover("L42");
      const card = document.querySelector("[data-tab-card]");
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain("@hubot");
    });

    it("the row's accessible name names the login; the popover tag is the mark and dot only", async () => {
      setUp();
      render(<SessionsMenu variant="capsule" />);
      fireEvent.click(screen.getByRole("button", { name: /Open pull requests/ }));
      await waitFor(() => expect(tagsOf("L42")).toEqual(["u-hub"]));
      expect(screen.getByRole("button", { name: /^octo\/widgets#42.*as @hubot/ })).toBeDefined();
      const tag = document.querySelector('[data-session-key="L42"] [data-identity-tag]');
      expect(tag?.textContent).toBe("");
    });

    it("band: the tag shows the login", async () => {
      setUp();
      render(<SessionList />);
      await waitFor(() => expect(tagsOf("L42")).toEqual(["u-hub"]));
      const tag = document.querySelector('[data-session-key="L42"] [data-identity-tag]');
      expect(tag?.textContent).toBe("hubot");
    });

    it("one identity (auth without you): no slot, no tag", () => {
      setUp();
      seedAuth(makeAuth({ identities: identities.slice(0, 1) }));
      render(<SessionList />);
      expect(document.querySelector("[data-session-identity]")).toBeNull();
      expect(document.querySelector("[data-identity-tag]")).toBeNull();
    });
  });
});
