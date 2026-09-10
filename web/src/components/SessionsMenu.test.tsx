import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { PrActivityPayload, PrRefPayload } from "@purr/api-types";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as actions from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { AUTOSCROLL_INTERVAL_MS } from "../lib/tabReorder.ts";
import { makeSession, resetUi } from "../test/fixtures.tsx";
import { activityKey, sessionKey } from "../queries.ts";
import { markSeen, useUi } from "../store.ts";
import { SessionsMenu } from "./SessionsMenu.tsx";

const currentDir = dirname(fileURLToPath(import.meta.url));
const sessionsCss = readFileSync(join(currentDir, "SessionsMenu.module.css"), "utf-8");

const sessionsRuleBody = (selector: string, source: string = sessionsCss): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(source);
  if (!match) throw new Error(`stylesheet has no rule for selector: ${selector}`);
  return match[1] ?? "";
};

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
const prB: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };
const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 9 };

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
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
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

    it("renders trigger in browse variant with Sessions ▾ text", () => {
      resetUi({ pr: null, tabs: [prA, prB], sessionsMenuOpen: false });
      renderMenu("browse", [prA, prB]);
      const trigger = screen.getByRole("button", { name: "Open pull requests: 2 open" });
      expect(trigger.classList.contains("tb-sessions-trigger-browse")).toBe(true);
      expect(trigger.textContent).toContain("Sessions ▾");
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

      // Wrap to first
      fireEvent.keyDown(popup, { key: "ArrowDown" });
      expect(document.activeElement).toBe(mainA);

      // Wrap back to last
      fireEvent.keyDown(popup, { key: "ArrowUp" });
      expect(document.activeElement).toBe(findBtn);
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

  describe("SessionsMenu CSS module", () => {
    it("truncates sessions row title with an ellipsis", () => {
      const title = sessionsRuleBody(".sessions-row-title");
      expect(title).toMatch(/overflow:\s*hidden/);
      expect(title).toMatch(/text-overflow:\s*ellipsis/);
      expect(title).toMatch(/white-space:\s*nowrap/);
    });

    it("highlights hovered and keyboard-focused session rows", () => {
      expect(sessionsRuleBody(".sessions-row:hover,\n.sessions-row:focus-within")).toMatch(
        /background:\s*var\(--control-hover\)/,
      );
      expect(
        sessionsRuleBody(
          ".sessions-row-main:hover,\n.sessions-row-main:focus-visible,\n.sessions-row-main:focus",
        ),
      ).toMatch(/background:\s*var\(--control-hover\)/);
    });

    it("sizes sessions popover with responsive clamp and hidden overflow", () => {
      const popover = sessionsRuleBody(".sessions-popover");
      expect(popover).toMatch(/width:\s*clamp\(480px,\s*44vw,\s*720px\)/);
      expect(popover).toMatch(/max-width:\s*calc\(100vw\s*-\s*32px\)/);
      expect(popover).toMatch(/max-height:\s*calc\(100vh\s*-\s*80px\)/);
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
});
