// Activating a split panel must leave its content where it is in the DOM.
//
// Every split panel sits alone in its dockview group, so it is always its
// group's active panel. Dockview's `panel.api.setActive()` on such a panel
// still runs `openPanel` → `renderPanel`, which removes the panel's content
// element and appends it again. A DOM move resets every scroll position
// inside the moved subtree: clicking back into a split panel you had
// scrolled jumped it to the top, away from the line just clicked.
//
// Driven against the REAL dockview-react (like PrDock.sizing.test.tsx), with
// the panes stubbed: the bug lives entirely in dockview's DOM handling.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import { resetUi } from "../test/fixtures.tsx";
import { openSplitPanel, prTabKey, setActivePanel, useUi } from "../store.ts";
import { initialLayout } from "../lib/panels.ts";

vi.mock("./DiffPane.tsx", () => ({
  DiffPane: ({ panelId }: { panelId?: string }): ReactNode => (
    <div data-testid={`pane-${panelId ?? "main"}`} />
  ),
}));
vi.mock("./BlobPane.tsx", () => ({ BlobPane: (): ReactNode => null }));
vi.mock("./FindBar.tsx", () => ({ FindBar: (): ReactNode => null }));

const { PrDock } = await import("./PrDock.tsx");

const pr = { owner: "octo", repo: "purr", number: 7 };

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/** Every pane node that left the DOM, by panel id, while `run` ran. */
const panesDetachedDuring = async (run: () => void): Promise<string[]> => {
  const detached: string[] = [];
  const collect = (records: MutationRecord[]): void => {
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (!(node instanceof Element)) continue;
        const panes = node.matches("[data-testid^=pane-]")
          ? [node]
          : [...node.querySelectorAll("[data-testid^=pane-]")];
        for (const pane of panes) detached.push(pane.getAttribute("data-testid")!);
      }
    }
  };
  const observer = new MutationObserver(collect);
  observer.observe(document.body, { childList: true, subtree: true });
  act(run);
  collect(observer.takeRecords());
  observer.disconnect();
  return detached;
};

describe("activating a split panel", () => {
  it("keeps every panel's content attached, so its scroll position survives", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    resetUi({ pr, panels: initialLayout("a.ts"), booted: true });
    const first = useUi.getState().panels.active;
    const second = openSplitPanel("b.ts");

    render(<PrDock prKey={prTabKey(pr)} />);
    await waitFor(() => {
      expect(document.querySelector(`[data-testid=pane-${first}]`)).not.toBeNull();
      expect(document.querySelector(`[data-testid=pane-${second}]`)).not.toBeNull();
    });

    // A click into each panel in turn — what DiffPanel's pointerdown does.
    expect(await panesDetachedDuring(() => setActivePanel(first))).toEqual([]);
    expect(await panesDetachedDuring(() => setActivePanel(second))).toEqual([]);
    expect(await panesDetachedDuring(() => setActivePanel(first))).toEqual([]);

    // The activation still reached dockview: its active group is the clicked panel's.
    expect(document.querySelector(".dv-groupview.dv-active-group [data-testid]")).toBe(
      document.querySelector(`[data-testid=pane-${first}]`),
    );
  });
});
