// The dock follows the store under React's StrictMode, as the dev server renders it.
//
// dockview-react keeps its dockview across an effect cleanup that is no unmount (StrictMode's
// replay, `<Activity mode="hidden">`), so it calls `onReady` once. PrDock's own cleanup must not
// take down what that one `onReady` set up: under the dev server it did, and a panel the store
// opened afterwards never reached the dock.
//
// Driven against the REAL dockview-react (like PrDock.activation.test.tsx), with the panes stubbed.
import { StrictMode, useEffect, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";

import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { closePanelById, openSplitPanel, setActivePanelPath, useUi } from "../store.ts";
import { initialLayout } from "../lib/panels.ts";
import { readPr } from "../lib/uiState.ts";

vi.mock("./DiffPane.tsx", () => ({
  DiffPane: ({ panelId }: { panelId?: string }): ReactNode => (
    <div data-testid={`pane-${panelId ?? "main"}`} />
  ),
}));
vi.mock("./BlobPane.tsx", () => ({ BlobPane: (): ReactNode => null }));
vi.mock("./FindBar.tsx", () => ({ FindBar: (): ReactNode => null }));

const { PrDock } = await import("./PrDock.tsx");

const pr = fixtureRef;
const pane = (id: string): Element | null => document.querySelector(`[data-testid=pane-${id}]`);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("the dock under StrictMode", () => {
  it("shows a panel the store opens after mount, drops one it closes, and saves its layout on unmount", async () => {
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
    const view = render(
      <StrictMode>
        <PrDock prKey={pr.locator} />
      </StrictMode>,
    );
    await waitFor(() => expect(pane(first)).not.toBeNull());

    let second = "";
    act(() => {
      second = openSplitPanel("b.ts");
    });
    await waitFor(() => expect(pane(second)).not.toBeNull());

    act(() => closePanelById(second));
    await waitFor(() => expect(pane(second)).toBeNull());
    expect(pane(first)).not.toBeNull();

    // A real unmount still takes it all down, saving the layout as it goes.
    view.unmount();
    expect(readPr(pr.locator).layout?.panels.map((panel) => panel.id)).toEqual([first]);
  });

  // A deep link's file, applied by the app's own mount effect: after the dock is laid out from
  // the saved layout, before it is connected to the store. The dock catches up, and so must the
  // saved layout, with no further gesture to save it.
  it.each([
    ["under StrictMode", true],
    ["without it", false],
  ])(
    "saves a layout the store changed while the dock was being connected (%s)",
    async (_, strict) => {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        },
      );
      resetUi({ pr, panels: initialLayout("a.ts"), booted: true });
      const AppliesDeepLink = ({ children }: { children: ReactNode }): ReactNode => {
        useEffect(() => setActivePanelPath("b.ts"), []);
        return children;
      };
      const dock = (
        <AppliesDeepLink>
          <PrDock prKey={pr.locator} />
        </AppliesDeepLink>
      );
      render(strict ? <StrictMode>{dock}</StrictMode> : dock);
      expect(useUi.getState().panels.panels.map((panel) => panel.path)).toEqual(["b.ts"]);
      await waitFor(() =>
        expect(readPr(pr.locator).layout?.panels.map((panel) => panel.path)).toEqual(["b.ts"]),
      );
    },
  );
});
