import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { PrActivityPayload, PrChecksPayload, PrRefPayload } from "@purr/api-types";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as actions from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { AUTOSCROLL_INTERVAL_MS } from "../lib/tabReorder.ts";
import {
  makeCheckStatus,
  makeChecksPayload,
  makeChecksRollup,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { activityKey, checksKey, sessionKey } from "../queries.ts";
import { markSeen, upsertTabIdentity, useUi } from "../store.ts";
import { TAB_GROUP_COLOR_CONFIG } from "../lib/tabGroupColors.ts";
import { SessionsMenu } from "./SessionsMenu.tsx";
import { iconText } from "../test/iconText.ts";

const currentDir = dirname(fileURLToPath(import.meta.url));
const sessionsCss = readFileSync(join(currentDir, "SessionsMenu.module.css"), "utf-8");
const ledgerCss = readFileSync(join(currentDir, "SessionLedger.module.css"), "utf-8");

const sessionsRuleBody = (selector: string, source: string = sessionsCss): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(source);
  if (!match) throw new Error(`stylesheet has no rule for selector: ${selector}`);
  return match[1] ?? "";
};

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
const prB: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };
const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 9 };

const stackSharedLayers = [
  {
    number: 7,
    position: 2,
    title: "current layer",
    state: "OPEN" as const,
    isDraft: false,
    headRefName: "v2",
  },
  {
    number: 129,
    position: 3,
    title: "top layer",
    state: "OPEN" as const,
    isDraft: false,
    headRefName: "v3",
  },
];
const stackFor = (position: number, layers = stackSharedLayers) => ({
  number: 131,
  size: 5,
  position,
  baseRefName: "main",
  layers,
});

const emptyPayload = (overrides: Partial<PrActivityPayload> = {}): PrActivityPayload => ({
  updatedAt: "2026-09-01T00:00:00Z",
  headOid: "aaa",
  checksOverall: "none",
  events: [],
  ...overrides,
});

const asElement = (el: unknown): HTMLElement => {
  if (!(el instanceof HTMLElement)) throw new Error("Expected HTMLElement");
  return el;
};

const renderMenu = (
  variant: "capsule" | "browse" = "capsule",
  tabs: readonly PrRefPayload[] = [prA, prB],
  activity: Record<string, PrActivityPayload> = {},
  viewerLogin: string | null = null,
  onOpen?: () => void,
  client: QueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  }),
) => {
  client.setQueryData(activityKey(tabs), activity);
  const active = useUi.getState().pr;
  if (active) client.setQueryData(sessionKey(active), makeSession({ viewerLogin }));
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return {
    ...render(<SessionsMenu variant={variant} onOpen={onOpen} />, { wrapper }),
    client,
  };
};

const layOutRows = (): void => {
  const rows = [...document.querySelectorAll<HTMLElement>(".sessions-row")];
  for (const [index, row] of rows.entries()) {
    const top = 10 + index * 40;
    row.getBoundingClientRect = () => new DOMRect(0, top, 360, 36);
  }
};

const centerOfRow = (index: number): number => 10 + index * 40 + 18;

const domRect = (rect: Partial<DOMRect> = {}): DOMRect => {
  const top = rect.top ?? rect.y ?? 0;
  const left = rect.left ?? rect.x ?? 0;
  const width = rect.width ?? 0;
  const height = rect.height ?? 0;
  const right = rect.right ?? left + width;
  const bottom = rect.bottom ?? top + height;
  const res = {
    top,
    left,
    right,
    bottom,
    width,
    height,
    x: left,
    y: top,
  };
  return {
    ...res,
    toJSON: () => res,
  };
};

const setViewport = (width: number, height: number): void => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
};

describe("SessionsMenu commit tabs", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDismissStackForTests();
  });

  it("returns to a commit tab with its parent and history, and closes only that tab", async () => {
    const oid = "a".repeat(40);
    const nav = {
      walk: {
        id: "walk-1",
        start: { rev: "head-sha", path: "f.ts", line: 1, side: "RIGHT" as const },
        deep: false,
        scope: "head",
      },
      index: 2,
      label: null,
    };
    const second = { owner: "octo", repo: "purr", oid, parent: "p".repeat(40), nav, tab: "t2" };
    const first = { owner: "octo", repo: "purr", oid, parent: "q".repeat(40), tab: "t1" };
    resetUi({
      pr: prA,
      tabs: [prA],
      sessionsMenuOpen: true,
      commitTabs: [first, second],
      activeCommit: null,
    });
    renderMenu("capsule", [prA]);
    const rows = await screen.findAllByText(`octo/purr @ ${oid.slice(0, 7)}`);
    fireEvent.click(rows[1]!);
    expect(useUi.getState().activeCommit).toEqual(second);
    // Choosing a tab closes the menu; open it again to close the other one.
    act(() => useUi.setState({ sessionsMenuOpen: true }));
    // Active commit tab marks only the commit row as aria-current and participates in ArrowDown walk
    const commitBtn = screen.getAllByRole("button", {
      name: `Commit octo/purr @ ${oid.slice(0, 7)}`,
    })[1]!;
    expect(commitBtn.getAttribute("aria-current")).toBe("true");
    const prBtn = screen.getByRole("button", { name: "octo/purr#7" });
    expect(prBtn.getAttribute("aria-current")).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: `Close commit ${oid.slice(0, 7)}` })[0]!);
    expect(useUi.getState().commitTabs).toEqual([second]);
  });
});

describe("SessionsMenu", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDismissStackForTests();
    resetUi({ pr: prA, tabs: [prA, prB], sessionsMenuOpen: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetDismissStackForTests();
  });

  describe("Trigger and badge", () => {
    it("renders trigger with accessible label in capsule variant", () => {
      renderMenu("capsule", [prA, prB]);
      const trigger = screen.getByRole("button", { name: "Open pull requests: 2 open" });
      expect(trigger).toBeTruthy();
      expect(trigger.classList.contains("tb-sessions-trigger")).toBe(true);
      expect(trigger.querySelector(".pill")).toBeNull();
    });

    it("renders trigger in browse variant with the Sessions caret label", () => {
      resetUi({ pr: null, tabs: [prA, prB], sessionsMenuOpen: false });
      renderMenu("browse", [prA, prB]);
      const trigger = screen.getByRole("button", { name: "Open pull requests: 2 open" });
      expect(trigger.classList.contains("tb-sessions-trigger-browse")).toBe(true);
      expect(iconText(trigger)).toContain("Sessions [chevron-down]");
    });

    it("displays badge and updates aria-label when unseen activity exists", () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      const activity = {
        "octo/widgets#3": emptyPayload({
          events: [{ type: "commits", at: future, from: "aaa", to: "bbb" }],
          headOid: "bbb",
        }),
      };
      markSeen("octo/widgets#3", {
        seenAt: "2026-09-01T00:00:00Z",
        updatedAt: "2026-09-01T00:00:00Z",
        headOid: "aaa",
      });

      renderMenu("capsule", [prA, prB], activity);
      const trigger = screen.getByRole("button", {
        name: "Open pull requests: 2 open, 1 with new activity",
      });
      expect(trigger).toBeTruthy();
      const pill = trigger.querySelector(".pill");
      expect(pill?.textContent).toBe("1");
      expect(pill?.getAttribute("aria-hidden")).toBe("true");
    });
  });

  describe("Popover lifecycle and mutual exclusion", () => {
    it("opens popover when trigger is clicked and closes when clicked again", async () => {
      renderMenu("capsule", [prA, prB]);
      const trigger = screen.getByRole("button", { name: "Open pull requests: 2 open" });
      expect(screen.queryByRole("dialog", { name: "Open pull requests" })).toBeNull();

      fireEvent.click(trigger);
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      fireEvent.click(trigger);
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "Open pull requests" })).toBeNull();
      });
    });

    it("calls onOpen when opened", async () => {
      const onOpen = vi.fn();
      renderMenu("capsule", [prA, prB], {}, null, onOpen);
      const trigger = screen.getByRole("button", { name: "Open pull requests: 2 open" });

      fireEvent.click(trigger);
      await waitFor(() => {
        expect(onOpen).toHaveBeenCalledTimes(1);
      });
    });

    it("closes on Escape key", async () => {
      renderMenu("capsule", [prA, prB]);
      const trigger = screen.getByRole("button", { name: "Open pull requests: 2 open" });
      fireEvent.click(trigger);

      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      // If initial focus opened a row tooltip, first Escape dismisses tooltip, second dismisses menu
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });

      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "Open pull requests" })).toBeNull();
      });
    });
  });

  describe("Session rows rendering and structure", () => {
    beforeEach(async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        identities: {
          "octo/purr#7": {
            title: "Fix crash on reload",
            author: "alice",
            state: "OPEN",
            isDraft: false,
            headRefName: "main",
            asOf: new Date().toISOString(),
          },
          "octo/widgets#3": {
            title: "Rework gadget rail",
            author: "bob",
            state: "OPEN",
            isDraft: false,
            headRefName: "widgets",
            asOf: new Date().toISOString(),
          },
        },
        sessionsMenuOpen: true,
      });
    });

    it("renders rows with ref, title, and proper aria-label", async () => {
      renderMenu("capsule", [prA, prB]);
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      const rowA = screen.getByText("purr#7").closest(".sessions-row");
      const rowB = screen.getByText("widgets#3").closest(".sessions-row");
      expect(rowA).toBeTruthy();
      expect(rowB).toBeTruthy();

      expect(rowA?.classList.contains("active")).toBe(true);
      expect(rowB?.classList.contains("active")).toBe(false);

      const mainA = rowA?.querySelector(".sessions-row-main");
      expect(mainA?.getAttribute("aria-current")).toBe("true");
      expect(mainA?.getAttribute("aria-label")).toBe("octo/purr#7 — Fix crash on reload");

      const mainB = rowB?.querySelector(".sessions-row-main");
      expect(mainB?.getAttribute("aria-current")).toBeNull();

      const closeA = rowA?.querySelector(".sessions-row-close");
      expect(closeA).toBeTruthy();
      expect(closeA?.getAttribute("aria-label")).toBe("Close octo/purr#7");
      // Close button is a sibling, NOT child of main button
      expect(mainA?.contains(closeA!)).toBe(false);
    });

    it("preserves full owner-qualified identity and long titles in accessible names", async () => {
      const longTitle =
        "Very long pull request title that overflows visible bounds and contains lots of details";
      resetUi({
        pr: prA,
        tabs: [prA],
        identities: {
          "octo/purr#7": {
            title: longTitle,
            author: "alice",
            state: "OPEN",
            isDraft: false,
            headRefName: "main",
            asOf: "2026-09-01T00:00:00Z",
          },
        },
        sessionsMenuOpen: true,
      });
      renderMenu("capsule", [prA]);
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      const rowA = screen.getByText("purr#7").closest(".sessions-row");
      const mainA = rowA?.querySelector(".sessions-row-main");
      expect(mainA?.getAttribute("aria-label")).toBe(`octo/purr#7 — ${longTitle}`);
    });

    it("renders Positioner with data-align='end'", async () => {
      resetUi({ pr: prA, tabs: [prA], sessionsMenuOpen: true });
      renderMenu("capsule", [prA]);
      await waitFor(() => {
        const dialog = screen.getByRole("dialog", { name: "Open pull requests" });
        expect(dialog).toBeTruthy();
        expect(dialog.getAttribute("data-align")).toBe("end");
      });
    });

    it("clicking row main button activates PR and closes dropdown", async () => {
      const openPrSpy = vi.spyOn(actions, "openPr");
      renderMenu("capsule", [prA, prB]);
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      const mainB = screen.getByText("widgets#3").closest(".sessions-row-main")!;
      fireEvent.click(mainB);

      expect(openPrSpy).toHaveBeenCalledWith(prB, expect.anything());
      expect(useUi.getState().sessionsMenuOpen).toBe(false);
    });

    it("press-then-click still activates (no pointer capture on simple press)", async () => {
      // Regression: capturing the pointer on row pointerdown retargeted the
      // click to the row in real browsers, so the button's onClick never
      // fired. Capture must only start once a drag threshold is crossed.
      const openPrSpy = vi.spyOn(actions, "openPr");
      const captureSpy = vi.fn();
      renderMenu("capsule", [prA, prB]);
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      const rowB = screen.getByText("widgets#3").closest(".sessions-row")!;
      Object.defineProperty(rowB, "setPointerCapture", {
        value: captureSpy,
        configurable: true,
      });
      fireEvent.pointerDown(rowB, { button: 0, pointerId: 1, clientY: 100 });
      expect(captureSpy).not.toHaveBeenCalled();

      const mainB = rowB.querySelector(".sessions-row-main")!;
      fireEvent.click(mainB);
      expect(openPrSpy).toHaveBeenCalledWith(prB, expect.anything());
      expect(useUi.getState().sessionsMenuOpen).toBe(false);
    });

    it("clicking close button closes tab while menu remains open", async () => {
      resetUi({ pr: prA, tabs: [prA, prB, prC], sessionsMenuOpen: true });
      renderMenu("capsule", [prA, prB, prC]);
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      const closeB = screen.getByLabelText("Close octo/widgets#3");
      fireEvent.click(closeB);

      expect(useUi.getState().tabs).toEqual([prA, prC]);
      expect(useUi.getState().sessionsMenuOpen).toBe(true);
    });

    it("middle clicking anywhere on a row closes the tab", async () => {
      renderMenu("capsule", [prA, prB]);
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      const rowB = screen.getByText("widgets#3").closest(".sessions-row")!;
      fireEvent(rowB, new MouseEvent("auxclick", { button: 1, bubbles: true }));

      expect(useUi.getState().tabs).toEqual([prA]);
      expect(useUi.getState().sessionsMenuOpen).toBe(true);
    });
  });

  describe("Footer actions", () => {
    beforeEach(() => {
      resetUi({ pr: prA, tabs: [prA, prB], sessionsMenuOpen: true });
    });

    it("Browse all pull requests closes menu and calls showLanding", async () => {
      renderMenu("capsule", [prA, prB]);
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      const browseBtn = screen.getByRole("button", { name: "Browse all pull requests" });
      fireEvent.click(browseBtn);

      expect(useUi.getState().sessionsMenuOpen).toBe(false);
      expect(useUi.getState().pr).toBeNull();
    });

    it("Find a pull request closes menu and opens selector modal", async () => {
      renderMenu("capsule", [prA, prB]);
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      });

      const findBtn = screen.getByRole("button", { name: /Find a pull request…/ });
      fireEvent.click(findBtn);

      expect(useUi.getState().sessionsMenuOpen).toBe(false);
      expect(useUi.getState().activeModal).toBe("selector");
    });
  });

  describe("Keyboard navigation and chords", () => {
    beforeEach(() => {
      resetUi({
        pr: prA,
        tabs: [prA, prB, prC],
        sessionsMenuOpen: true,
      });
    });

    it("ArrowUp / ArrowDown walks focus through session main buttons and footer buttons with wrap", async () => {
      renderMenu("capsule", [prA, prB, prC]);
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });

      const mainA = asElement(screen.getByText("purr#7").closest(".sessions-row-main"));
      const mainB = asElement(screen.getByText("widgets#3").closest(".sessions-row-main"));
      const mainC = asElement(screen.getByText("gadgets#9").closest(".sessions-row-main"));
      const browseBtn = screen.getByRole("button", { name: "Browse all pull requests" });
      const findBtn = screen.getByRole("button", { name: /Find a pull request…/ });
      const actionsBtn = screen.getByRole("button", { name: "More session actions" });

      mainA.focus();
      expect(document.activeElement).toBe(mainA);

      fireEvent.keyDown(popup, { key: "ArrowDown" });
      expect(document.activeElement).toBe(mainB);

      fireEvent.keyDown(popup, { key: "ArrowDown" });
      expect(document.activeElement).toBe(mainC);

      fireEvent.keyDown(popup, { key: "ArrowDown" });
      expect(document.activeElement).toBe(browseBtn);

      fireEvent.keyDown(popup, { key: "ArrowDown" });
      expect(document.activeElement).toBe(findBtn);

      fireEvent.keyDown(popup, { key: "ArrowDown" });
      expect(document.activeElement).toBe(actionsBtn);
      expect(actionsBtn.getAttribute("aria-expanded")).not.toBe("true");

      // Wrap to first without opening the Actions menu
      fireEvent.keyDown(actionsBtn, { key: "ArrowDown" });
      expect(actionsBtn.getAttribute("aria-expanded")).not.toBe("true");
      expect(document.activeElement).toBe(mainA);

      // Wrap back to last (Actions button)
      fireEvent.keyDown(popup, { key: "ArrowUp" });
      expect(document.activeElement).toBe(actionsBtn);

      // Step up from Actions button to Find button without opening the menu
      fireEvent.keyDown(actionsBtn, { key: "ArrowUp" });
      expect(actionsBtn.getAttribute("aria-expanded")).not.toBe("true");
      expect(document.activeElement).toBe(findBtn);
    });

    it("opening the footer Actions menu keeps ArrowDown/ArrowUp inside the menu and Escape closes only the menu", async () => {
      renderMenu("capsule", [prA, prB, prC]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const actionsBtn = screen.getByRole("button", { name: "More session actions" });
      actionsBtn.focus();
      fireEvent.click(actionsBtn);

      const autoGroupItem = await screen.findByRole("menuitem", { name: "Auto-group now" });
      autoGroupItem.focus();
      expect(document.activeElement).toBe(autoGroupItem);

      // ArrowDown inside the portaled menu must not be hijacked by SessionsMenu's focus walk
      fireEvent.keyDown(autoGroupItem, { key: "ArrowDown" });
      const mainA = asElement(screen.getByText("purr#7").closest(".sessions-row-main"));
      expect(document.activeElement).not.toBe(mainA);
      expect(screen.getByRole("menu")).toContain(document.activeElement);

      // Escape closes the Actions menu first, keeping SessionsMenu open and returning focus
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByRole("menuitem", { name: "Auto-group now" })).toBeNull();
      });
      expect(useUi.getState().sessionsMenuOpen).toBe(true);
      expect(document.activeElement).toBe(actionsBtn);
    });

    it("⌥⇧↓ / ⌥⇧↑ moves the focused session, announces in live region, and stays focused", async () => {
      renderMenu("capsule", [prA, prB, prC]);
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
      const liveRegion = popup.querySelector('[role="status"]');

      const mainA = asElement(screen.getByText("purr#7").closest(".sessions-row-main"));
      mainA.focus();

      // Top edge: ⌥⇧↑ should not move or announce
      fireEvent.keyDown(popup, { key: "ArrowUp", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prA, prB, prC]);
      expect(liveRegion?.textContent).toBe("");

      // Move down: ⌥⇧↓
      fireEvent.keyDown(popup, { key: "ArrowDown", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prB, prA, prC]);

      await waitFor(() => {
        expect(liveRegion?.textContent).toBe("octo/purr#7 moved to position 2 of 3");
      });

      // Move down again to bottom: ⌥⇧↓
      fireEvent.keyDown(popup, { key: "ArrowDown", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prB, prC, prA]);

      await waitFor(() => {
        expect(liveRegion?.textContent).toBe("octo/purr#7 moved to position 3 of 3");
      });

      // Bottom edge: ⌥⇧↓ should not move
      fireEvent.keyDown(popup, { key: "ArrowDown", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prB, prC, prA]);

      // Move back up: ⌥⇧↑
      fireEvent.keyDown(popup, { key: "ArrowUp", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prB, prA, prC]);
      await waitFor(() => {
        expect(liveRegion?.textContent).toBe("octo/purr#7 moved to position 2 of 3");
      });
    });
  });

  describe("Vertical drag reorder", () => {
    beforeEach(() => {
      resetUi({
        pr: prA,
        tabs: [prA, prB, prC],
        sessionsMenuOpen: true,
      });
    });

    it("drag below threshold acts as click and does not move", async () => {
      renderMenu("capsule", [prA, prB, prC]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(0), button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", {
          pointerId: 1,
          clientY: centerOfRow(0) + 2,
          bubbles: true,
        }),
      );
      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(0) + 2, bubbles: true }),
      );

      expect(useUi.getState().tabs).toEqual([prA, prB, prC]);
      expect(rowA.classList.contains("dragging")).toBe(false);
    });

    it("drag past threshold commits reorder on drop and announces move", async () => {
      renderMenu("capsule", [prA, prB, prC]);
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(0), button: 0 });

      // Move past threshold to row 1
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      expect(rowA.classList.contains("dragging")).toBe(true);

      // Drop on row 1
      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      expect(useUi.getState().tabs).toEqual([prB, prA, prC]);

      const liveRegion = popup.querySelector('[role="status"]');
      await waitFor(() => {
        expect(liveRegion?.textContent).toBe("octo/purr#7 moved to position 2 of 3");
      });
    });

    it("Escape while dragging cancels gesture and leaves order unchanged", async () => {
      renderMenu("capsule", [prA, prB, prC]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(0), button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      expect(rowA.classList.contains("dragging")).toBe(true);

      fireEvent.keyDown(window, { key: "Escape" });
      expect(rowA.classList.contains("dragging")).toBe(false);
      expect(useUi.getState().tabs).toEqual([prA, prB, prC]);
    });

    it("pointercancel cancels gesture and leaves order unchanged", async () => {
      renderMenu("capsule", [prA, prB, prC]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(0), button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      expect(rowA.classList.contains("dragging")).toBe(true);

      fireEvent(
        window,
        new PointerEvent("pointercancel", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      expect(rowA.classList.contains("dragging")).toBe(false);
      expect(useUi.getState().tabs).toEqual([prA, prB, prC]);
    });

    it("autoscroll scrolls the list, not the popover", async () => {
      renderMenu("capsule", [prA, prB, prC]);
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();
      vi.useFakeTimers();

      const list = document.querySelector<HTMLElement>(".sessions-list")!;
      expect(list).toBeTruthy();

      Object.defineProperty(list, "scrollHeight", { value: 600, configurable: true });
      Object.defineProperty(list, "clientHeight", { value: 200, configurable: true });
      list.getBoundingClientRect = () => new DOMRect(0, 0, 360, 200);

      let listScrollTop = 0;
      Object.defineProperty(list, "scrollTop", {
        get: () => listScrollTop,
        set: (val: number) => {
          listScrollTop = val;
        },
        configurable: true,
      });

      let popupScrollTop = 0;
      Object.defineProperty(popup, "scrollTop", {
        get: () => popupScrollTop,
        set: (val: number) => {
          popupScrollTop = val;
        },
        configurable: true,
      });

      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(0), button: 0 });

      // Move past DRAG_THRESHOLD_PX into bottom autoscroll band (bottom is 200, edge is 36, so > 164)
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: 180, bubbles: true }),
      );
      expect(rowA.classList.contains("dragging")).toBe(true);

      // Advance timers by AUTOSCROLL_INTERVAL_MS * 2
      act(() => {
        vi.advanceTimersByTime(AUTOSCROLL_INTERVAL_MS * 2);
      });

      expect(list.scrollTop).toBeGreaterThan(0);
      expect(popup.scrollTop).toBe(0);

      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: 180, bubbles: true }),
      );
    });
  });

  describe("Hover cards and nested popups beside session rows", () => {
    const mockRects = (rects: Record<string, Partial<DOMRect>>): void => {
      const impl = function (this: Element) {
        for (const [selector, rect] of Object.entries(rects)) {
          if (this.matches(selector)) return domRect(rect);
        }
        return domRect({});
      };
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(impl);
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(impl);
    };

    beforeEach(() => {
      resetUi({ pr: prA, tabs: [prA, prB], sessionsMenuOpen: true });
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("opens hover card to the right beside popover without horizontal overlap when right fits", async () => {
      setViewport(1400, 900);
      mockRects({
        ".sessions-popover": {
          top: 40,
          left: 400,
          width: 560,
          height: 300,
          right: 960,
          bottom: 340,
        },
        ".sessions-row-main": {
          top: 80,
          left: 408,
          width: 500,
          height: 30,
          right: 908,
          bottom: 110,
        },
        ".tooltip": { width: 360, height: 140 },
      });
      renderMenu("capsule", [prA, prB]);
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
      expect(popup).toBeTruthy();

      const rowMain = screen.getByText("purr#7").closest(".sessions-row-main")!;
      vi.useFakeTimers();
      fireEvent.mouseEnter(rowMain);
      act(() => {
        vi.advanceTimersByTime(400);
      });

      const card = document.body.querySelector<HTMLElement>(".tooltip-wide")!;
      expect(card).toBeTruthy();
      expect(card.classList.contains("tooltip-beside")).toBe(true);
      expect(card.getAttribute("data-side")).toBe("right");

      const left = parseFloat(card.style.left);
      const top = parseFloat(card.style.top);

      expect(left).toBeGreaterThanOrEqual(960);
      expect(top).toBe(80);

      // Axis-aligned non-intersection predicate against the popover rect (400..960, 40..340)
      const expectedPopoverRect = { left: 400, right: 960, top: 40, bottom: 340 };
      const cardRect = { left, right: left + 360, top, bottom: top + 140 };
      const overlaps =
        cardRect.left < expectedPopoverRect.right &&
        cardRect.right > expectedPopoverRect.left &&
        cardRect.top < expectedPopoverRect.bottom &&
        cardRect.bottom > expectedPopoverRect.top;
      expect(overlaps).toBe(false);
    });

    it("flips hover card to left side when right does not fit", async () => {
      setViewport(1000, 900);
      mockRects({
        ".sessions-popover": {
          top: 40,
          left: 400,
          width: 580,
          height: 300,
          right: 980,
          bottom: 340,
        },
        ".sessions-row-main": {
          top: 80,
          left: 408,
          width: 500,
          height: 30,
          right: 908,
          bottom: 110,
        },
        ".tooltip": { width: 360, height: 140 },
      });
      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const rowMain = screen.getByText("purr#7").closest(".sessions-row-main")!;
      vi.useFakeTimers();
      fireEvent.mouseEnter(rowMain);
      act(() => {
        vi.advanceTimersByTime(400);
      });

      const card = document.body.querySelector<HTMLElement>(".tooltip-wide")!;
      expect(card).toBeTruthy();
      expect(card.classList.contains("tooltip-beside")).toBe(true);
      expect(card.getAttribute("data-side")).toBe("left");

      const left = parseFloat(card.style.left);
      expect(left).toBe(400 - 360 - 6);
    });

    it("falls back to below placement and applies .tooltip-layer-popover when neither side fits", async () => {
      setViewport(700, 900);
      const rowRect = { top: 80, left: 48, width: 500, height: 30, right: 548, bottom: 110 };
      mockRects({
        ".sessions-popover": {
          top: 40,
          left: 40,
          width: 620,
          height: 300,
          right: 660,
          bottom: 340,
        },
        ".sessions-row-main": rowRect,
        ".tooltip": { width: 360, height: 140 },
      });
      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const rowMain = screen.getByText("purr#7").closest(".sessions-row-main")!;
      vi.useFakeTimers();
      fireEvent.mouseEnter(rowMain);
      act(() => {
        vi.advanceTimersByTime(400);
      });

      const card = document.body.querySelector<HTMLElement>(".tooltip-wide")!;
      expect(card).toBeTruthy();
      expect(card.classList.contains("tooltip-layer-popover")).toBe(true);
      expect(card.classList.contains("tooltip-beside")).toBe(false);

      const top = parseFloat(card.style.top);
      expect(top).toBe(rowRect.bottom);
    });

    it("positions close button tooltip beside the popover with same anchoring", async () => {
      setViewport(1400, 900);
      mockRects({
        ".sessions-popover": {
          top: 40,
          left: 400,
          width: 560,
          height: 300,
          right: 960,
          bottom: 340,
        },
        ".sessions-row-close": {
          top: 80,
          left: 920,
          width: 28,
          height: 28,
          right: 948,
          bottom: 108,
        },
        ".tooltip": { width: 120, height: 28 },
      });
      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const closeBtn = document.querySelector<HTMLElement>(".sessions-row-close")!;
      expect(closeBtn).toBeTruthy();

      vi.useFakeTimers();
      fireEvent.mouseEnter(closeBtn);
      act(() => {
        vi.advanceTimersByTime(400);
      });

      const tip = document.body.querySelector<HTMLElement>(".tooltip-layer-popover")!;
      expect(tip).toBeTruthy();
      expect(tip.classList.contains("tooltip-beside")).toBe(true);
      expect(tip.getAttribute("data-side")).toBe("right");
      expect(parseFloat(tip.style.left)).toBe(960 + 6);
    });

    it("outside-press on the hovercard does not close the sessions menu", async () => {
      setViewport(1400, 900);
      mockRects({
        ".sessions-popover": {
          top: 40,
          left: 400,
          width: 560,
          height: 300,
          right: 960,
          bottom: 340,
        },
        ".sessions-row-main": {
          top: 80,
          left: 408,
          width: 500,
          height: 30,
          right: 908,
          bottom: 110,
        },
        ".tooltip": { width: 360, height: 140 },
      });
      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const rowMain = screen.getByText("purr#7").closest(".sessions-row-main")!;
      vi.useFakeTimers();
      fireEvent.mouseEnter(rowMain);
      act(() => {
        vi.advanceTimersByTime(400);
      });

      const card = document.body.querySelector<HTMLElement>(".tooltip-wide")!;
      expect(card).toBeTruthy();

      // Outside-press on the card target
      fireEvent.pointerDown(card);
      expect(useUi.getState().sessionsMenuOpen).toBe(true);
      expect(screen.queryByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
    });
  });

  describe("SessionsMenu and SessionLedger CSS modules", () => {
    it("truncates sessions row title with an ellipsis", () => {
      const title = sessionsRuleBody(".sessions-row-title", ledgerCss);
      expect(title).toMatch(/overflow:\s*hidden/);
      expect(title).toMatch(/text-overflow:\s*ellipsis/);
      expect(title).toMatch(/white-space:\s*nowrap/);
    });

    it("highlights hovered and keyboard-focused session rows and group headers", () => {
      expect(
        sessionsRuleBody(".sessions-row:hover,\n.sessions-row:focus-within", ledgerCss),
      ).toMatch(/background:\s*var\(--control-hover\)/);
      expect(
        sessionsRuleBody(
          ".sessions-row:has(.sessions-row-main:focus-visible),\n.commit-row:has(.sessions-row-main:focus-visible)",
          ledgerCss,
        ),
      ).toMatch(/outline:/);
      expect(
        sessionsRuleBody(
          ".group-header:hover,\n.group-header:focus-visible,\n.group-header:focus-within",
          ledgerCss,
        ),
      ).toMatch(/background:\s*var\(--control-hover\)/);
    });

    it("sizes sessions popover with responsive clamp and hidden overflow", () => {
      const popover = sessionsRuleBody(".sessions-popover");
      expect(popover).toMatch(/width:\s*clamp\(480px,\s*44vw,\s*720px\)/);
      expect(popover).toMatch(/max-width:\s*calc\(100vw\s*-\s*32px\)/);
      expect(popover).toMatch(/max-height:\s*calc\(100vh\s*-\s*var\(--toolbar-h\)\s*-\s*24px\)/);
      expect(popover).toMatch(/overflow:\s*hidden/);
    });

    it("configures .sessions-list to scroll internally and pins .sessions-foot", () => {
      const list = sessionsRuleBody(".sessions-list");
      expect(list).toMatch(/overflow-y:\s*auto/);
      expect(list).toMatch(/min-height:\s*0/);

      const foot = sessionsRuleBody(".sessions-foot");
      expect(foot).toMatch(/flex:\s*none/);
    });
  });

  describe("Stack groups", () => {
    const prD: PrRefPayload = { owner: "octo", repo: "purr", number: 129 };

    beforeEach(() => {
      resetUi({
        pr: prA,
        tabs: [prA, prB, prD],
        identities: {
          "octo/purr#7": {
            title: "current layer",
            asOf: new Date().toISOString(),
            stack: stackFor(2),
          },
          "octo/purr#129": {
            title: "top layer",
            asOf: new Date().toISOString(),
            stack: stackFor(3),
          },
        },
        sessionsMenuOpen: true,
      });
    });

    it("renders a group header above stack members, indented with layer badges", async () => {
      renderMenu("capsule", [prA, prB, prD]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      expect(screen.getByText("Stack #131")).toBeTruthy();
      expect(screen.getByText("2 of 5 open · lands on main")).toBeTruthy();
      const memberRow = screen
        .getByRole("button", { name: "octo/purr#7 — current layer" })
        .closest(".sessions-row")!;
      expect(memberRow.classList.contains("stack-group-member")).toBe(true);
      expect(screen.getByText("purr#7")).toBeTruthy();
      expect(screen.getByLabelText("Layer 2").textContent).toBe("2");
      expect(screen.getByText("purr#129")).toBeTruthy();
      expect(screen.getByLabelText("Layer 3").textContent).toBe("3");
      expect(screen.getByText("widgets#3")).toBeTruthy();
    });

    it("dragging one stack member moves the whole group as a contiguous block", async () => {
      renderMenu("capsule", [prA, prB, prD]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(0), button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(2), bubbles: true }),
      );
      expect(rowA.classList.contains("dragging")).toBe(true);
      const rowD = asElement(screen.getByText("purr#129").closest(".sessions-row"));
      expect(rowD.classList.contains("dragging")).toBe(true);

      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(2), bubbles: true }),
      );
      expect(useUi.getState().tabs).toEqual([prB, prA, prD]);
    });

    it("lands a dragged group directly after the row it passed, mid-list (downward drag)", async () => {
      const prExtra: PrRefPayload = { owner: "octo", repo: "extra", number: 55 };
      resetUi({
        pr: prA,
        tabs: [prC, prA, prD, prB, prExtra],
        identities: {
          "octo/purr#7": {
            title: "current layer",
            asOf: new Date().toISOString(),
            stack: stackFor(2),
          },
          "octo/purr#129": {
            title: "top layer",
            asOf: new Date().toISOString(),
            stack: stackFor(3),
          },
        },
        sessionsMenuOpen: true,
      });
      renderMenu("capsule", [prC, prA, prD, prB, prExtra]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(1), button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(3), bubbles: true }),
      );
      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(3), bubbles: true }),
      );

      expect(useUi.getState().tabs).toEqual([prC, prB, prA, prD, prExtra]);
    });

    it("lands a dragged group directly before the row it passed, mid-list (upward drag)", async () => {
      const prExtra2: PrRefPayload = { owner: "octo", repo: "extra2", number: 66 };
      resetUi({
        pr: prA,
        tabs: [prB, prExtra2, prA, prD, prC],
        identities: {
          "octo/purr#7": {
            title: "current layer",
            asOf: new Date().toISOString(),
            stack: stackFor(2),
          },
          "octo/purr#129": {
            title: "top layer",
            asOf: new Date().toISOString(),
            stack: stackFor(3),
          },
        },
        sessionsMenuOpen: true,
      });
      renderMenu("capsule", [prB, prExtra2, prA, prD, prC]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(2), button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );

      expect(useUi.getState().tabs).toEqual([prB, prA, prD, prExtra2, prC]);
    });

    describe("when the group is NOT contiguous in tabs[]", () => {
      // tabs[] = [prD (position 3), prB (singleton), prA (position 2)], so
      // the rendered rows are [header, prA, prD, prB] — display index and
      // tabs[] index disagree for every row. Everything the drag layer
      // computes has to be display-space or the gesture lands on the wrong
      // row (or, when the two indices collide, is swallowed entirely).
      const nonContiguous = [prD, prB, prA];

      beforeEach(() => {
        resetUi({
          pr: prA,
          tabs: nonContiguous,
          identities: {
            "octo/purr#7": {
              title: "current layer",
              asOf: new Date().toISOString(),
              stack: stackFor(2),
            },
            "octo/purr#129": {
              title: "top layer",
              asOf: new Date().toISOString(),
              stack: stackFor(3),
            },
          },
          sessionsMenuOpen: true,
        });
      });

      const renderNonContiguous = async (): Promise<void> => {
        renderMenu("capsule", nonContiguous);
        await screen.findByRole("dialog", { name: "Open pull requests" });
        layOutRows();
        // Sanity: the rows really do render regrouped, not in tabs[] order.
        const rows = [...document.querySelectorAll<HTMLElement>(".sessions-row")];
        expect(rows.map((row) => row.dataset.sessionKey)).toEqual([
          "octo/purr#7",
          "octo/purr#129",
          "octo/widgets#3",
        ]);
      };

      it("drags a singleton onto a group row instead of swallowing the gesture", async () => {
        await renderNonContiguous();

        // prB is display row 2 but tabs[] index 1 — exactly the collision
        // that used to make `to === from` and drop the move on the floor.
        const rowB = asElement(screen.getByText("widgets#3").closest(".sessions-row"));
        fireEvent.pointerDown(rowB, { pointerId: 1, clientY: centerOfRow(2), button: 0 });
        fireEvent(
          window,
          new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
        );
        fireEvent(
          window,
          new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
        );

        // Dropped above the group's second row on an upward drag: prB lands
        // before the whole group, both in tabs[] and on screen.
        expect(useUi.getState().tabs).toEqual([prB, prD, prA]);
        const rowsAfter = [...document.querySelectorAll<HTMLElement>(".sessions-row")];
        expect(rowsAfter.map((row) => row.dataset.sessionKey)).toEqual([
          "octo/widgets#3",
          "octo/purr#7",
          "octo/purr#129",
        ]);
      });

      it("drags the whole group past the singleton below it", async () => {
        await renderNonContiguous();

        const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
        fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(0), button: 0 });
        fireEvent(
          window,
          new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(2), bubbles: true }),
        );
        fireEvent(
          window,
          new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(2), bubbles: true }),
        );

        expect(useUi.getState().tabs).toEqual([prB, prD, prA]);
        const rowsAfter = [...document.querySelectorAll<HTMLElement>(".sessions-row")];
        expect(rowsAfter.map((row) => row.dataset.sessionKey)).toEqual([
          "octo/widgets#3",
          "octo/purr#7",
          "octo/purr#129",
        ]);
      });

      it("highlights the row the pointer is actually over", async () => {
        await renderNonContiguous();

        const rowB = asElement(screen.getByText("widgets#3").closest(".sessions-row"));
        const rowD = asElement(screen.getByText("purr#129").closest(".sessions-row"));
        fireEvent.pointerDown(rowB, { pointerId: 1, clientY: centerOfRow(2), button: 0 });
        fireEvent(
          window,
          new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
        );

        expect(rowD.classList.contains("drop-before")).toBe(true);
        const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
        expect(rowA.classList.contains("drop-before")).toBe(false);
        expect(rowA.classList.contains("drop-after")).toBe(false);

        fireEvent(
          window,
          new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
        );
      });
    });

    it("⌥⇧↓ / ⌥⇧↑ steps the whole group past the neighbouring group", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prD, prB],
        identities: {
          "octo/purr#7": {
            title: "current layer",
            asOf: new Date().toISOString(),
            stack: stackFor(2),
          },
          "octo/purr#129": {
            title: "top layer",
            asOf: new Date().toISOString(),
            stack: stackFor(3),
          },
        },
        sessionsMenuOpen: true,
      });
      renderMenu("capsule", [prA, prD, prB]);
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
      const liveRegion = popup.querySelector('[role="status"]');

      const mainA = asElement(screen.getByRole("button", { name: "octo/purr#7 — current layer" }));
      mainA.focus();

      // One member focused, but the whole stack steps past prB in one chord.
      fireEvent.keyDown(popup, { key: "ArrowDown", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prB, prA, prD]);
      await waitFor(() => {
        expect(liveRegion?.textContent).toBe("octo/purr#7 moved to position 2 of 3");
      });

      // Bottom edge: no group below, so nothing moves.
      fireEvent.keyDown(popup, { key: "ArrowDown", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prB, prA, prD]);

      // And back up over prB again.
      fireEvent.keyDown(popup, { key: "ArrowUp", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prA, prD, prB]);
      const rowsAfter = [...document.querySelectorAll<HTMLElement>(".sessions-row")];
      expect(rowsAfter.map((row) => row.dataset.sessionKey)).toEqual([
        "octo/purr#7",
        "octo/purr#129",
        "octo/widgets#3",
      ]);
    });

    it("still uses the plain single-tab move when only one layer of a stack is open", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        identities: {
          "octo/purr#7": {
            title: "current layer",
            asOf: new Date().toISOString(),
            stack: stackFor(2),
          },
        },
        sessionsMenuOpen: true,
      });
      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      // prA belongs to a "stack" TabGroup, but prD (its sibling layer) isn't
      // open, so the group has exactly one member — groupKeys stays [prA's
      // key], the same as Task 105's literal, and the drop still goes
      // through commitMove/moveTab rather than moveTabs.
      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(0), button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );

      expect(useUi.getState().tabs).toEqual([prB, prA]);
    });
  });

  describe("Custom tab groups in SessionsMenu", () => {
    it("renders custom group header with title, color, branch pill, and collapse toggle", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Backend Auth",
            color: "teal",
            branch: "feat/auth",
            keys: ["octo/purr#7", "octo/widgets#3"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString(), state: "MERGED" },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      // Group header is rendered
      expect(screen.getByText("Backend Auth")).toBeTruthy();
      expect(screen.getByText("2 sessions")).toBeTruthy();
      expect(screen.getByText("feat/auth")).toBeTruthy();
      // 1 merged
      expect(
        [...document.querySelectorAll("span")].some((el) => iconText(el) === "[git-merge]1 merged"),
      ).toBe(true);

      // Both rows are rendered as indented group members
      const rowA = screen.getByText("purr#7").closest(".sessions-row");
      const rowB = screen.getByText("widgets#3").closest(".sessions-row");
      expect(rowA?.classList.contains("stack-group-member")).toBe(true);
      expect(rowB?.classList.contains("stack-group-member")).toBe(true);

      // Collapse group: clicking collapse button
      const collapseBtn = screen.getByRole("button", { name: /Collapse Backend Auth/ });
      fireEvent.click(collapseBtn);
      expect(useUi.getState().tabGroups[0]?.collapsed).toBe(true);

      // Re-render menu with collapsed group
      // Rows should be hidden when collapsed
      expect(screen.queryByText("purr#7")).toBeNull();
    });

    it("keyboard shortcuts ⌥⇧← removes from group and ⌥⇧→ joins group above", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            keys: ["octo/purr#7"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });

      // ⌥⇧← on prA removes it from group-1
      const mainA = asElement(screen.getByText("purr#7").closest(".sessions-row-main"));
      mainA.focus();
      fireEvent.keyDown(popup, { key: "ArrowLeft", altKey: true, shiftKey: true });

      expect(useUi.getState().tabGroups).toHaveLength(0);

      // Now re-create group with prA
      useUi.setState({
        tabGroups: [{ id: "group-1", name: "Core", keys: ["octo/purr#7"] }],
      });

      // ⌥⇧→ on prB joins group-1 (the group above it)
      const mainB = asElement(screen.getByText("widgets#3").closest(".sessions-row-main"));
      mainB.focus();
      fireEvent.keyDown(popup, { key: "ArrowRight", altKey: true, shiftKey: true });

      expect(useUi.getState().tabGroups[0]?.keys).toContain("octo/widgets#3");
    });

    it("custom group menu has Move group up and Move group down actions", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            keys: ["octo/purr#7"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const menuTrigger = screen.getByRole("button", { name: "Actions for group Core" });
      fireEvent.click(menuTrigger);

      const moveDownItem = screen.getByText("Move group down");
      expect(moveDownItem).toBeDefined();
      const moveUpItem = screen.getByText("Move group up");
      expect(moveUpItem).toBeDefined();

      fireEvent.click(moveDownItem);
      expect(useUi.getState().tabs).toEqual([prB, prA]);

      // Open menu again and move up
      fireEvent.click(screen.getByRole("button", { name: "Actions for group Core" }));
      fireEvent.click(screen.getByText("Move group up"));
      expect(useUi.getState().tabs).toEqual([prA, prB]);
    });

    it("keyboard ⌥⇧↑ / ⌥⇧↓ on custom group header moves group", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            keys: ["octo/purr#7"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });

      const header = screen.getByTestId("group-header-group-1");
      header.focus();
      fireEvent.keyDown(popup, { key: "ArrowDown", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prB, prA]);

      fireEvent.keyDown(popup, { key: "ArrowUp", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prA, prB]);
    });

    it("dragging custom group header reorders the whole group", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            keys: ["octo/purr#7"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const header = screen.getByTestId("group-header-group-1");
      header.getBoundingClientRect = () => new DOMRect(0, 0, 360, 24);

      fireEvent.pointerDown(header, { pointerId: 1, clientY: 10, button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      expect(header.classList.contains("dragging")).toBe(true);

      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      expect(useUi.getState().tabs).toEqual([prB, prA]);
    });

    it("dragging group header over another group header shows drop line and reorders groups", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          { id: "g1", name: "Group 1", keys: ["octo/purr#7"] },
          { id: "g2", name: "Group 2", keys: ["octo/widgets#3"] },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const header1 = screen.getByTestId("group-header-g1");
      const header2 = screen.getByTestId("group-header-g2");
      header1.getBoundingClientRect = () => new DOMRect(0, 0, 360, 30);
      header2.getBoundingClientRect = () => new DOMRect(0, 40, 360, 30);

      fireEvent.pointerDown(header1, { pointerId: 1, clientY: 10, button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: 55, bubbles: true }),
      );

      // Drop line appears on target group header
      expect(header2.className).toContain("drop-after");

      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: 55, bubbles: true }),
      );
      expect(useUi.getState().tabs).toEqual([prB, prA]);
    });

    it("dragging a group header between singleton rows shows drop line on the singleton row and places group between them", async () => {
      resetUi({
        pr: prA,
        tabs: [prC, prA, prB],
        tabGroups: [{ id: "g1", name: "Group 1", keys: ["octo/purr#7"] }],
        identities: {
          "octo/gadgets#9": { title: "Gadgets", asOf: new Date().toISOString() },
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prC, prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const rowC = asElement(screen.getByText("gadgets#9").closest(".sessions-row"));
      const header1 = screen.getByTestId("group-header-g1");
      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      const rowB = asElement(screen.getByText("widgets#3").closest(".sessions-row"));

      rowC.getBoundingClientRect = () => new DOMRect(0, 0, 360, 30);
      header1.getBoundingClientRect = () => new DOMRect(0, 30, 360, 30);
      rowA.getBoundingClientRect = () => new DOMRect(0, 60, 360, 30);
      rowB.getBoundingClientRect = () => new DOMRect(0, 90, 360, 30);

      // Drag group header up onto rowC
      fireEvent.pointerDown(header1, { pointerId: 1, clientY: 45, button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: 15, bubbles: true }),
      );

      // Drop line appears before rowC
      expect(rowC.className).toContain("drop-before");

      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: 15, bubbles: true }),
      );
      expect(useUi.getState().tabs).toEqual([prA, prC, prB]);
    });

    it("reorders tabs within a custom group by dragging a member row", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            keys: ["octo/purr#7", "octo/widgets#3"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const rowA = asElement(screen.getByText("purr#7").closest(".sessions-row"));
      fireEvent.pointerDown(rowA, { pointerId: 1, clientY: centerOfRow(0), button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      expect(rowA.classList.contains("dragging")).toBe(true);

      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(1), bubbles: true }),
      );
      expect(useUi.getState().tabs).toEqual([prB, prA]);
    });

    it("keyboard navigation: ArrowDown and ArrowUp traverse group headers and member rows in DOM order", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            keys: ["octo/purr#7", "octo/widgets#3"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const header = screen.getByTestId("group-header-group-1");
      const mainA = asElement(screen.getByText("purr#7").closest(".sessions-row-main"));
      const mainB = asElement(screen.getByText("widgets#3").closest(".sessions-row-main"));

      header.focus();
      expect(document.activeElement).toBe(header);

      // ArrowDown from group header focuses the first member row
      fireEvent.keyDown(header, { key: "ArrowDown" });
      expect(document.activeElement).toBe(mainA);

      // ArrowDown from first row focuses second row
      fireEvent.keyDown(mainA, { key: "ArrowDown" });
      expect(document.activeElement).toBe(mainB);

      // ArrowUp from second row focuses first row
      fireEvent.keyDown(mainB, { key: "ArrowUp" });
      expect(document.activeElement).toBe(mainA);

      // ArrowUp from first row focuses group header
      fireEvent.keyDown(mainA, { key: "ArrowUp" });
      expect(document.activeElement).toBe(header);
    });

    it("keyboard navigation: Enter and Space on group header toggle collapsed state", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            keys: ["octo/purr#7", "octo/widgets#3"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const header = screen.getByTestId("group-header-group-1");
      header.focus();

      // Enter collapses group
      fireEvent.keyDown(header, { key: "Enter" });
      expect(useUi.getState().tabGroups[0]?.collapsed).toBe(true);

      // Space expands group
      fireEvent.keyDown(header, { key: " " });
      expect(useUi.getState().tabGroups[0]?.collapsed).toBe(false);

      // ArrowLeft collapses
      fireEvent.keyDown(header, { key: "ArrowLeft" });
      expect(useUi.getState().tabGroups[0]?.collapsed).toBe(true);

      // ArrowRight expands
      fireEvent.keyDown(header, { key: "ArrowRight" });
      expect(useUi.getState().tabGroups[0]?.collapsed).toBe(false);

      // ArrowRight on expanded header enters group (focuses first member row)
      const mainA = asElement(screen.getByText("purr#7").closest(".sessions-row-main"));
      fireEvent.keyDown(header, { key: "ArrowRight" });
      expect(document.activeElement).toBe(mainA);
    });

    it("keyboard navigation: ArrowLeft on member row focuses parent group header", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            keys: ["octo/purr#7", "octo/widgets#3"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: new Date().toISOString() },
          "octo/widgets#3": { title: "Widgets PR", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const header = screen.getByTestId("group-header-group-1");
      const mainB = asElement(screen.getByText("widgets#3").closest(".sessions-row-main"));

      mainB.focus();
      expect(document.activeElement).toBe(mainB);

      // Plain ArrowLeft focuses group header
      fireEvent.keyDown(mainB, { key: "ArrowLeft" });
      expect(document.activeElement).toBe(header);
    });

    it("checks failure pill on group line displays hover tooltip with repo, branch, and failing checks", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            keys: ["octo/purr#7", "octo/widgets#3"],
          },
        ],
        identities: {
          "octo/purr#7": {
            title: "Auth PR",
            headRefName: "feat/auth",
            asOf: new Date().toISOString(),
          },
          "octo/widgets#3": {
            title: "Widgets PR",
            headRefName: "fix/widgets",
            asOf: new Date().toISOString(),
          },
        },
        sessionsMenuOpen: true,
      });

      const checksPayload: PrChecksPayload = makeChecksPayload({
        checks: makeChecksRollup({
          overall: "failure",
          checks: [
            makeCheckStatus({
              name: "ci/unit-tests",
              status: "COMPLETED",
              conclusion: "FAILURE",
              startedAt: "2026-09-22T00:00:00Z",
              completedAt: "2026-09-22T00:05:00Z",
              url: null,
            }),
          ],
        }),
      });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(checksKey(prA), checksPayload);
      renderMenu("capsule", [prA, prB], {}, null, undefined, client);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const failurePill = [...document.querySelectorAll("span")].find(
        (el) => iconText(el) === "[circle-x]1 failing",
      )!;
      expect(failurePill).toBeTruthy();

      vi.useFakeTimers();
      try {
        fireEvent.mouseEnter(failurePill);
        act(() => {
          vi.advanceTimersByTime(400);
        });

        expect(screen.getByText("Failing Checks & Reviews")).toBeTruthy();
        expect(screen.getAllByText(/octo\/purr#7/).length).toBeGreaterThan(0);
        expect(screen.getAllByText(/feat\/auth/).length).toBeGreaterThan(0);
        expect(screen.getByText(/ci\/unit-tests/)).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("stack group header has actions menu with move, close, and sweep", async () => {
      const prD: PrRefPayload = { owner: "octo", repo: "purr", number: 129 };
      resetUi({
        pr: prA,
        tabs: [prA, prD, prB],
        tabGroups: [],
        identities: {
          "octo/purr#7": {
            title: "current layer",
            asOf: new Date().toISOString(),
            state: "MERGED",
            stack: stackFor(2),
          },
          "octo/purr#129": {
            title: "top layer",
            asOf: new Date().toISOString(),
            state: "OPEN",
            stack: stackFor(3),
          },
          "octo/widgets#3": { title: "other", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prD, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      const menuTrigger = screen.getByRole("button", { name: "Actions for Stack #131" });
      expect(menuTrigger).toBeDefined();
      fireEvent.click(menuTrigger);

      expect(screen.getByText("Move stack up")).toBeDefined();
      expect(screen.getByText("Move stack down")).toBeDefined();
      expect(screen.getByText("Close all in stack")).toBeDefined();
      expect(screen.getByText("Sweep merged & closed")).toBeDefined();

      // Test Move stack down
      fireEvent.click(screen.getByText("Move stack down"));
      expect(useUi.getState().tabs).toEqual([prB, prA, prD]);

      // Move stack up
      fireEvent.click(screen.getByRole("button", { name: "Actions for Stack #131" }));
      fireEvent.click(screen.getByText("Move stack up"));
      expect(useUi.getState().tabs).toEqual([prA, prD, prB]);

      // Test Sweep merged & closed: prA was MERGED, so it is closed; prD is OPEN, so it stays
      fireEvent.click(screen.getByRole("button", { name: "Actions for Stack #131" }));
      fireEvent.click(screen.getByText("Sweep merged & closed"));
      expect(useUi.getState().tabs).toEqual([prD, prB]);

      // Test Close all in stack: closes prD
      fireEvent.click(screen.getByRole("button", { name: "Actions for Stack #131" }));
      fireEvent.click(screen.getByText("Close all in stack"));
      expect(useUi.getState().tabs).toEqual([prB]);
    });

    it("keyboard ⌥⇧↑ / ⌥⇧↓ on stack header moves the stack", async () => {
      const prD: PrRefPayload = { owner: "octo", repo: "purr", number: 129 };
      resetUi({
        pr: prA,
        tabs: [prA, prD, prB],
        tabGroups: [],
        identities: {
          "octo/purr#7": {
            title: "current layer",
            asOf: new Date().toISOString(),
            stack: stackFor(2),
          },
          "octo/purr#129": {
            title: "top layer",
            asOf: new Date().toISOString(),
            stack: stackFor(3),
          },
          "octo/widgets#3": { title: "other", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prD, prB]);
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });

      const stackHeader = screen.getByTestId("stack-group-header-octo/purr/stack:131");
      stackHeader.focus();
      fireEvent.keyDown(popup, { key: "ArrowDown", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prB, prA, prD]);

      fireEvent.keyDown(popup, { key: "ArrowUp", altKey: true, shiftKey: true });
      expect(useUi.getState().tabs).toEqual([prA, prD, prB]);
    });

    it("dragging stack header reorders the entire stack", async () => {
      const prD: PrRefPayload = { owner: "octo", repo: "purr", number: 129 };
      resetUi({
        pr: prA,
        tabs: [prA, prD, prB],
        tabGroups: [],
        identities: {
          "octo/purr#7": {
            title: "current layer",
            asOf: new Date().toISOString(),
            stack: stackFor(2),
          },
          "octo/purr#129": {
            title: "top layer",
            asOf: new Date().toISOString(),
            stack: stackFor(3),
          },
          "octo/widgets#3": { title: "other", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prD, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });
      layOutRows();

      const stackHeader = screen.getByTestId("stack-group-header-octo/purr/stack:131");
      stackHeader.getBoundingClientRect = () => new DOMRect(0, 0, 360, 24);

      fireEvent.pointerDown(stackHeader, { pointerId: 1, clientY: 10, button: 0 });
      fireEvent(
        window,
        new PointerEvent("pointermove", { pointerId: 1, clientY: centerOfRow(2), bubbles: true }),
      );
      expect(stackHeader.classList.contains("dragging")).toBe(true);

      fireEvent(
        window,
        new PointerEvent("pointerup", { pointerId: 1, clientY: centerOfRow(2), bubbles: true }),
      );
      expect(useUi.getState().tabs).toEqual([prB, prA, prD]);
    });

    it("stack header allows collapsing the stack, displaying the repo name in collapsed view and hiding members", async () => {
      const prD: PrRefPayload = { owner: "octo", repo: "purr", number: 129 };
      resetUi({
        pr: prA,
        tabs: [prA, prD, prB],
        tabGroups: [],
        identities: {
          "octo/purr#7": {
            title: "current layer",
            asOf: new Date().toISOString(),
            stack: stackFor(2),
          },
          "octo/purr#129": {
            title: "top layer",
            asOf: new Date().toISOString(),
            stack: stackFor(3),
          },
          "octo/widgets#3": { title: "other", asOf: new Date().toISOString() },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prD, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      // Before collapse: members are visible
      expect(screen.getByText("purr#7")).toBeTruthy();
      expect(screen.getByLabelText("Layer 2").textContent).toBe("2");

      // Collapse stack
      const collapseBtn = screen.getByRole("button", { name: "Collapse Stack #131" });
      fireEvent.click(collapseBtn);

      expect(useUi.getState().collapsedStackKeys).toContain("octo/purr/stack:131");

      // Collapsed view shows repo name prefix in meta!
      expect(screen.getByText("Stack #131")).toBeTruthy();
      expect(screen.getByText("octo/purr · 2 of 5 open · lands on main")).toBeTruthy();

      // Member rows are hidden
      expect(screen.queryByText("purr#7")).toBeNull();

      // Expand again
      const expandBtn = screen.getByRole("button", { name: "Expand Stack #131" });
      fireEvent.click(expandBtn);
      expect(useUi.getState().collapsedStackKeys).not.toContain("octo/purr/stack:131");
      expect(screen.getByText("purr#7")).toBeTruthy();
    });

    it("typing in Rename & Color… preserves draft name and color across background identity updates", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          {
            id: "group-1",
            name: "Core",
            color: "teal",
            keys: ["octo/purr#7"],
          },
        ],
        identities: {
          "octo/purr#7": { title: "Auth PR", asOf: "2026-09-01T00:00:00Z" },
          "octo/widgets#3": { title: "Widgets PR", asOf: "2026-09-01T00:00:00Z" },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      // Pressing Escape cancels EditGroupDialog without closing SessionsMenu
      fireEvent.click(screen.getByRole("button", { name: "Actions for group Core" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename & Color…" }));
      const cancelInput = screen.getByPlaceholderText<HTMLInputElement>("Group name");
      fireEvent.change(cancelInput, { target: { value: "Discarded Draft" } });
      fireEvent.keyDown(cancelInput, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Edit group" })).toBeNull();
      expect(useUi.getState().sessionsMenuOpen).toBe(true);
      expect(useUi.getState().tabGroups[0]?.name).toBe("Core");

      // Re-open Rename & Color…, type, and verify background identity poll preserves draft
      fireEvent.click(screen.getByRole("button", { name: "Actions for group Core" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename & Color…" }));

      const input = screen.getByPlaceholderText<HTMLInputElement>("Group name");
      expect(input.value).toBe("Core");

      fireEvent.change(input, { target: { value: "Platform Core" } });
      fireEvent.click(screen.getByRole("button", { name: "Purple" }));
      expect(input.value).toBe("Platform Core");

      // Simulate a background identity poll recomputing `groups` with a new TabGroup object
      act(() => {
        upsertTabIdentity(prA, { title: "Auth PR", asOf: "2026-09-02T00:00:00Z" });
      });

      expect(input.value).toBe("Platform Core");
      expect(screen.getByRole("button", { name: "Purple" }).getAttribute("aria-pressed")).toBe(
        "true",
      );

      // Pressing Enter saves the edited name and color
      fireEvent.keyDown(input, { key: "Enter" });
      expect(useUi.getState().tabGroups[0]?.name).toBe("Platform Core");
      expect(useUi.getState().tabGroups[0]?.color).toBe("purple");
      expect(screen.queryByRole("dialog", { name: "Edit group" })).toBeNull();
    });

    it("row actions menu shows group color dots in Add to group and matches SessionList actions", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [
          { id: "g1", name: "Group 1", color: "teal", keys: ["octo/purr#7"] },
          { id: "g2", name: "Group 2", color: "coral", keys: ["octo/widgets#3"] },
        ],
        identities: {
          "octo/purr#7": { title: "PR 7", asOf: "2026-09-01T00:00:00Z" },
          "octo/widgets#3": { title: "Widgets PR", asOf: "2026-09-01T00:00:00Z" },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      fireEvent.click(screen.getByRole("button", { name: "Actions for octo/purr#7" }));
      const group2Item = await screen.findByRole("menuitem", { name: "Group 2" });
      const dot = group2Item.querySelector<HTMLElement>('[data-group-color="coral"]');
      expect(dot).not.toBeNull();
      expect(dot?.style.getPropertyValue("--group-dot")).toBe(TAB_GROUP_COLOR_CONFIG.coral.dot);
      expect(screen.getByRole("menuitem", { name: "Remove from group" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "New group with this PR" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "Close session" })).toBeTruthy();
    });

    it("restores focus to the group header after saving or cancelling Edit group", async () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        tabGroups: [{ id: "g1", name: "Core", color: "teal", keys: ["octo/purr#7"] }],
        identities: {
          "octo/purr#7": { title: "PR 7", asOf: "2026-09-01T00:00:00Z" },
          "octo/widgets#3": { title: "Widgets PR", asOf: "2026-09-01T00:00:00Z" },
        },
        sessionsMenuOpen: true,
      });

      renderMenu("capsule", [prA, prB]);
      await screen.findByRole("dialog", { name: "Open pull requests" });

      fireEvent.click(screen.getByRole("button", { name: "Actions for group Core" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename & Color…" }));
      const input = screen.getByPlaceholderText<HTMLInputElement>("Group name");
      fireEvent.keyDown(input, { key: "Escape" });

      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByTestId("group-header-g1"));
      });
    });

    it("renders shared ledger status cues (lifecycle state, since summary, CI icon) and empty state", async () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      resetUi({
        pr: prA,
        tabs: [prA, prB],
        identities: {
          "octo/purr#7": { title: "Merged PR", state: "MERGED", asOf: "2026-09-01T00:00:00Z" },
          "octo/widgets#3": { title: "Active PR", state: "OPEN", asOf: "2026-09-01T00:00:00Z" },
        },
        sessionsMenuOpen: true,
      });
      markSeen("octo/widgets#3", {
        seenAt: "2026-09-01T00:00:00Z",
        updatedAt: "2026-09-01T00:00:00Z",
        headOid: "aaa",
      });

      const view = renderMenu("capsule", [prA, prB], {
        "octo/widgets#3": emptyPayload({
          updatedAt: future,
          headOid: "bbb",
          checksOverall: "success",
          readyToMerge: true,
          events: [{ type: "review", at: future, login: "alice", state: "APPROVED" }],
        }),
      });

      await screen.findByRole("dialog", { name: "Open pull requests" });
      expect(screen.getByText("merged")).toBeTruthy();
      expect(screen.getByText("ready to merge")).toBeTruthy();
      expect(screen.getByText("alice approved")).toBeTruthy();
      expect(screen.getByRole("img", { name: "Checks passing" })).toBeTruthy();
      view.unmount();

      // Empty browse menu renders empty state and focuses Find a pull request…
      resetUi({ pr: null, tabs: [], commitTabs: [], sessionsMenuOpen: true });
      const emptyView = renderMenu("browse", []);
      expect(emptyView.getByText("No open pull requests")).toBeTruthy();
      expect(
        emptyView
          .getByRole("button", { name: "Browse all pull requests" })
          .getAttribute("aria-current"),
      ).toBe("page");
    });
  });
});
