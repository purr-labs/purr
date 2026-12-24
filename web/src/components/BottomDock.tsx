import { lazy, Suspense, type ReactNode } from "react";
import { css, cva } from "styled-system/css";

import { DockCoveredContext } from "../lib/dockCovered.ts";
import { selectSearchOpen } from "../lib/searchTabs.ts";
import { effectiveRabbitHolePlacement, useUi, type UiState } from "../store.ts";
import { SearchPanel } from "./SearchPanel.tsx";

export { DockCoveredContext };

const LazyRabbitHoleDock = lazy(() =>
  import("./RabbitHole.tsx").then((m) => ({ default: m.RabbitHoleDock })),
);

/** The trace's place in the slot. Covered, it keeps its own size, so its lists keep their scroll. */
const traceSlotRecipe = cva({
  base: { flexShrink: "0", minWidth: "[0]" },
  variants: {
    covered: {
      true: { position: "absolute", insetInline: "0", bottom: "0", visibility: "hidden" },
      false: {},
    },
  },
});

const dockClass = css({ position: "relative", flexShrink: "0", minWidth: "[0]" });

const traceDocked = (s: UiState): boolean =>
  s.rabbitHole !== null &&
  effectiveRabbitHolePlacement(s.rabbitHolePlacement, s.pr !== null, s.activeCommit !== null) ===
    "dock";

/** Which occupant shows. The only place that decides. */
export const dockOccupant = (s: UiState): "search" | "rabbit" | null =>
  selectSearchOpen(s) ? "search" : traceDocked(s) ? "rabbit" : null;

/**
 * The one slot below the diff, shared by search and a docked trace. Search shows over the trace,
 * which stays mounted and follows the view as if it showed, but can't be reached until search
 * closes.
 */
export const BottomDock = (): ReactNode => {
  const docked = useUi(traceDocked);
  const covered = useUi((state) => dockOccupant(state) === "search");
  return (
    <div className={dockClass}>
      {docked && (
        <div className={traceSlotRecipe({ covered })} inert={covered}>
          <DockCoveredContext.Provider value={covered}>
            <Suspense fallback={null}>
              <LazyRabbitHoleDock />
            </Suspense>
          </DockCoveredContext.Provider>
        </div>
      )}
      <SearchPanel />
    </div>
  );
};
