// The PR-level split-panel workspace: a Dockview instance whose panels each
// host one file diff. The zustand store owns WHICH panels exist and which is
// active (pure logic in lib/panels.ts); Dockview owns the geometry — drags,
// docking, group arrangement. The two are kept in step here:
//
//   store → dock: a subscription reconciles dockview panels against the
//     store layout (adds/removes/activates/titles), so actions like
//     "open in split" or j/k stay plain store updates.
//   dock → store: user gestures on dockview chrome (clicking a tab, closing
//     a panel) flow back through dockview events.
//
// Geometry plus the panel list are persisted per PR to localStorage on every
// change, and restored when the PR is mounted again (tab switch or reload).

import { useCallback, useEffect, useRef, type ReactNode } from "react";
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewPanelProps,
} from "dockview-react";

import { loadLayout, saveLayout } from "../lib/layoutStorage.ts";
import type { PanelLayout, PanelState } from "../lib/panels.ts";
import { closePanelById, prTabKey, setActivePanel, useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

/** Skinned via the `.dockview-theme-purr` variable block in styles.css. */
const purrTheme: DockviewTheme = { name: "purr", className: "dockview-theme-purr" };

const DiffPanel = (props: IDockviewPanelProps): ReactNode => <DiffPane panelId={props.api.id} />;

const components = { diff: DiffPanel };

const panelTitle = (panel: PanelState): string => {
  if (panel.dir !== null)
    return panel.dir === "" ? "All files" : (panel.dir.split("/").pop() ?? "");
  return panel.path?.split("/").pop() ?? "No file";
};

const sameIds = (a: readonly PanelState[], b: readonly PanelState[]): boolean =>
  a.length === b.length && a.every((panel, index) => panel.id === b[index]?.id);

const SAVE_DEBOUNCE_MS = 250;

export const PrDock = ({ prKey }: { prKey: string }): ReactNode => {
  const cleanup = useRef<(() => void) | null>(null);

  const onReady = useCallback(
    (event: DockviewReadyEvent) => {
      const api: DockviewApi = event.api;
      // Only act while this PR is still the active tab: dockview can emit
      // events while being disposed after a tab switch, and two PRs' saved
      // layouts may even reuse panel ids.
      const isCurrent = (): boolean => {
        const pr = useUi.getState().pr;
        return pr !== null && prTabKey(pr) === prKey;
      };

      const seed = (layout: PanelLayout): void => {
        let previous: string | null = null;
        for (const panel of layout.panels) {
          api.addPanel({
            id: panel.id,
            component: "diff",
            title: panelTitle(panel),
            ...(previous ? { position: { referencePanel: previous, direction: "right" } } : {}),
          });
          previous = panel.id;
        }
        api.getPanel(layout.active)?.api.setActive();
      };

      /** Brings dockview's panels in line with the store layout. Idempotent. */
      const reconcile = (): void => {
        if (!isCurrent()) return;
        const layout = useUi.getState().panels;
        for (const panel of layout.panels) {
          const existing = api.getPanel(panel.id);
          if (!existing) {
            // `api.activePanel` can still name a panel dockview is in the
            // middle of removing — reconcile runs synchronously off
            // `onDidRemovePanel` (below), inside that removal — so a stale
            // id here would make `addPanel`'s `referencePanel` point at a
            // panel dockview no longer has, which throws and aborts the
            // reconcile before this panel (often the layout's only one) is
            // ever added. Confirm the candidate still exists first.
            const activeId = api.activePanel?.id;
            const reference = activeId && api.getPanel(activeId) ? activeId : undefined;
            api.addPanel({
              id: panel.id,
              component: "diff",
              title: panelTitle(panel),
              ...(reference ? { position: { referencePanel: reference, direction: "right" } } : {}),
            });
          } else if (existing.title !== panelTitle(panel)) {
            existing.api.setTitle(panelTitle(panel));
          }
        }
        // Copy via filter: removePanel mutates `api.panels` mid-iteration.
        const stale = api.panels.filter(
          (panel) => !layout.panels.some((entry) => entry.id === panel.id),
        );
        for (const panel of stale) api.removePanel(panel);
        if (api.activePanel?.id !== layout.active) api.getPanel(layout.active)?.api.setActive();
      };

      // On unmount after a tab switch the store already points at the next
      // PR, so the final save reads this PR's freshly stashed snapshot.
      const layoutToSave = (): PanelLayout | null => {
        const state = useUi.getState();
        if (state.pr && prTabKey(state.pr) === prKey) return state.panels;
        return state.stash[prKey]?.panels ?? null;
      };

      let saveTimer: ReturnType<typeof setTimeout> | undefined;
      const persist = (): void => {
        const layout = layoutToSave();
        if (!layout) return;
        try {
          saveLayout(prKey, {
            dock: api.toJSON(),
            panels: [...layout.panels],
            active: layout.active,
          });
        } catch {
          // A disposed api (unmount race) just skips this save.
        }
      };
      const schedulePersist = (): void => {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(persist, SAVE_DEBOUNCE_MS);
      };

      // The store already holds this PR's layout (stashed, restored from
      // localStorage, or fresh — see openTab). Reuse the saved dockview
      // geometry when it describes the same panel set; otherwise lay the
      // panels out left-to-right.
      const layout = useUi.getState().panels;
      const saved = loadLayout(prKey);
      let seeded = false;
      if (saved?.dock && sameIds(saved.panels, layout.panels)) {
        try {
          api.fromJSON(saved.dock);
          seeded = true;
        } catch {
          seeded = false;
        }
      }
      if (!seeded) seed(layout);
      reconcile();

      const disposables = [
        api.onDidActivePanelChange(({ panel }) => {
          if (panel && isCurrent()) setActivePanel(panel.id);
        }),
        api.onDidRemovePanel((panel) => {
          if (isCurrent()) closePanelById(panel.id);
        }),
        api.onDidLayoutChange(() => schedulePersist()),
      ];
      const unsubscribe = useUi.subscribe((state, previous) => {
        if (state.panels === previous.panels) return;
        reconcile();
        schedulePersist();
      });

      cleanup.current = () => {
        clearTimeout(saveTimer);
        persist();
        unsubscribe();
        disposables.forEach((disposable) => disposable.dispose());
      };
    },
    [prKey],
  );

  useEffect(() => {
    return () => {
      cleanup.current?.();
      cleanup.current = null;
    };
  }, [prKey]);

  return (
    <DockviewReact
      className="pr-dock"
      components={components}
      onReady={onReady}
      theme={purrTheme}
    />
  );
};
