// A panel behind another tab in its dock group stays mounted.
//
// The artifacts gate waits for every diff panel's diff (queries/artifacts.ts,
// `useShownDiffsSettled`). That costs no request of its own only if each listed panel already
// reads its diff, hidden tabs included: dockview-react's default renderer detaches a hidden
// panel's DOM but keeps its React tree (its portal) until the panel is disposed, and PrDock
// renders a `DiffPane` for every diff panel. Driven against the REAL dockview-react.
import { useEffect, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { DockviewReact, type DockviewReadyEvent, type IDockviewPanelProps } from "dockview-react";

const mounted = new Set<string>();

const Probe = (props: IDockviewPanelProps): ReactNode => {
  const id = props.api.id;
  useEffect(() => {
    mounted.add(id);
    return () => {
      mounted.delete(id);
    };
  }, [id]);
  return <div data-testid={`probe-${id}`} />;
};

afterEach(() => {
  cleanup();
  mounted.clear();
  vi.unstubAllGlobals();
});

describe("a dock group's hidden tab", () => {
  it("keeps its panel's React tree mounted while another tab is shown", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    let ready: DockviewReadyEvent | null = null;
    render(
      <div style={{ width: 800, height: 600 }}>
        <DockviewReact
          components={{ probe: Probe }}
          onReady={(event) => {
            ready = event;
            event.api.addPanel({ id: "a", component: "probe" });
            event.api.addPanel({
              id: "b",
              component: "probe",
              position: { referencePanel: "a", direction: "within" },
            });
          }}
        />
      </div>,
    );
    await waitFor(() => expect(mounted.has("b")).toBe(true));
    const api = ready!.api;
    // One group, two tabs: b is shown, a is hidden behind it.
    expect(api.groups).toHaveLength(1);
    expect(api.activePanel?.id).toBe("b");
    expect(document.querySelector("[data-testid=probe-a]")).toBeNull();
    expect(mounted.has("a")).toBe(true);
  });
});
