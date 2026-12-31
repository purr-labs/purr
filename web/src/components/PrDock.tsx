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
// Geometry plus the panel list are persisted per PR on every change — through
// the durable ui-state store (`lib/uiState.ts`, `layout` key), so they survive a
// relaunch on a different port — and restored when the PR is mounted again (tab
// switch, reload, or a later session).

import {
  useCallback,
  useEffect,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { css, cva } from "styled-system/css";
import {
  DockviewReact,
  Orientation,
  type DockviewApi,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
  type SerializedDockview,
} from "dockview-react";

import type { PanelLayout, PanelState } from "../lib/panels.ts";

import { persistPr, readPr } from "../lib/uiState.ts";
import { closePanelById, setActivePanel, useUi } from "../store.ts";
import { recordRender } from "../perfInstrumentation.ts";
import { DiffPane } from "./DiffPane.tsx";
import { BlobPane } from "./BlobPane.tsx";
import { FindBar } from "./FindBar.tsx";
import { BesideArea } from "./walk/WalkBeside.tsx";
import { WalkHeader } from "./walk/WalkHeader.tsx";

const dockClass = css({
  flex: "[1]",
  minHeight: "[0]",
  "& .diff": {
    height: "full",
    contain: "size",
  },
});

const panelClass = css({
  position: "relative",
  height: "full",
  width: "full",
  // What a stop is for goes above its code, which has the rest of the panel.
  display: "flex",
  flexDirection: "column",
  "& > .diff": { flex: "[1 1 0]", minHeight: "[0]" },
});

const dockTabRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "3",
    height: "full",
    paddingBlock: "0",
    paddingInline: "4.5",
    fontSize: "caption",
    minWidth: "[0]",
    maxWidth: "[200px]",
    flex: "[1 1 auto]",
    cursor: "pointer",
    color: "text.muted",
    background: "transparent",
    border: "none",
    borderRightWidth: "1px",
    borderRightStyle: "solid",
    borderRightColor: "hairline.soft",
    borderRadius: "none",
    whiteSpace: "nowrap",
    userSelect: "none",
    touchAction: "none",
    position: "relative",
    boxSizing: "border-box",
    "&:hover [data-dock-tab-close]": {
      opacity: "[0.6]",
      "&:hover": {
        background: "border.muted",
        opacity: "[1]",
      },
    },
    ".dv-tab.dv-tab-active &": {
      "& [data-dock-tab-close]": {
        opacity: "[0.6]",
        "&:hover": {
          background: "border.muted",
          opacity: "[1]",
        },
      },
    },
  },
  variants: {
    active: {
      true: {
        background: "bg",
        color: "text",
        boxShadow: "[inset 0 2px 0 {colors.accent}]",
        "& [data-dock-tab-close]": {
          opacity: "[0.6]",
          "&:hover": {
            background: "border.muted",
            opacity: "[1]",
          },
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    active: false,
  },
});

const dockTabTitleClass = css({
  display: "inline-block",
  maxWidth: "[200px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "middle",
  minWidth: "[0]",
});

const dockTabCloseClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  border: "none",
  background: "transparent",
  color: "inherit",
  cursor: "pointer",
  fontSize: "body",
  lineHeight: "[1]",
  paddingBlock: "0",
  paddingInline: "1.5",
  // 2px leading offset from tab title
  // oxlint-disable-next-line @pandacss/no-margin-properties
  marginInlineStart: "1",
  borderRadius: "smAlt",
  opacity: "[0]",
  flex: "none",
  "&:hover": {
    background: "border.muted",
    opacity: "[1]",
  },
});

/** Skinned via the `.dockview-theme-purr` variable block in dock.css. */
// Built once: every dock tab renders one.
const CLOSE_ICON = <X size={12} aria-hidden="true" />;

const purrTheme: DockviewTheme = { name: "purr", className: "dockview-theme-purr", gap: 0 };

const DiffPanel = (props: IDockviewPanelProps): ReactNode => {
  const panelId = props.api.id;
  if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
    recordRender(`panel:${panelId}`);
  }
  const findOpen = useUi((state) => !!state.find[panelId]?.open);
  return (
    <div
      className={panelClass}
      data-panel-id={panelId}
      onPointerDownCapture={() => {
        if (panelId && useUi.getState().panels.active !== panelId) {
          setActivePanel(panelId);
        }
      }}
    >
      <WalkHeader panelId={panelId} />
      <BesideArea panelId={panelId}>
        <DiffPane panelId={panelId} />
      </BesideArea>
      {findOpen && <FindBar panelId={panelId} />}
    </div>
  );
};
const BlobPanel = (props: IDockviewPanelProps): ReactNode => {
  if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
    recordRender(`panel:${props.api.id}`);
  }
  const panelId = props.api.id;
  const findOpen = useUi((state) => !!state.find[panelId]?.open);
  return (
    <div
      className={panelClass}
      data-panel-id={panelId}
      onPointerDownCapture={() => {
        if (props.api.id && useUi.getState().panels.active !== props.api.id) {
          setActivePanel(props.api.id);
        }
      }}
    >
      <BlobPane panelId={panelId} />
      {findOpen && <FindBar panelId={panelId} />}
    </div>
  );
};

const components = { diff: DiffPanel, blob: BlobPanel };

/**
 * Makes `panel` dockview's active panel. When it already shows in its group
 * (a lone split panel always does), only the group is activated: dockview's
 * `panel.api.setActive()` re-appends a shown panel's content element, and
 * moving a node in the DOM resets every scroll position inside it — the
 * panel jumped to the top from under the click that activated it.
 */
const activateDockPanel = (panel: IDockviewPanel): void => {
  if (panel.group.activePanel === panel) panel.group.api.setActive();
  else panel.api.setActive();
};

export type PrDockTabApi = Pick<
  IDockviewPanelHeaderProps["api"],
  "close" | "isActive" | "onDidActiveChange" | "onDidTitleChange" | "setActive" | "title"
>;

export interface PrDockTabProps {
  api: PrDockTabApi;
}

/**
 * Custom tab component rendered for groups with 2+ panels, styled like document tabs.
 */
export const PrDockTab = ({ api }: PrDockTabProps): ReactNode => {
  const [title, setTitle] = useState(api.title);
  const [active, setActive] = useState(api.isActive);

  useEffect(() => {
    const d1 = api.onDidTitleChange((event) => setTitle(event.title));
    const d2 = api.onDidActiveChange((event) => setActive(event.isActive));
    setTitle(api.title);
    setActive(api.isActive);
    return () => {
      d1.dispose();
      d2.dispose();
    };
  }, [api]);

  const onClose = (event: MouseEvent | KeyboardEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    api.close();
  };

  const onCloseKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Enter" || event.key === " ") {
      onClose(event);
    }
  };

  return (
    <div
      data-dock-tab=""
      data-active={active ? "true" : undefined}
      className={dockTabRecipe({ active })}
      onClick={() => api.setActive()}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          api.setActive();
        }
      }}
      tabIndex={0}
      role="tab"
      aria-selected={active}
    >
      <span data-dock-tab-title="" className={dockTabTitleClass}>
        {title}
      </span>
      <button
        type="button"
        data-dock-tab-close=""
        className={dockTabCloseClass}
        aria-label={`Close ${title}`}
        onClick={onClose}
        onKeyDown={onCloseKeyDown}
      >
        {CLOSE_ICON}
      </button>
    </div>
  );
};

/**
 * A panel's tab title: its folder in folder view, else its file's basename.
 *
 * The path-less fallback used to read "No file" and was reached routinely,
 * because selecting the old "overview" scope nulled every panel's path to
 * render the Conversation inside the dock — so the active tab was retitled
 * "No file" while the conversation showed under it. The Conversation is a pane
 * now (nothing nulls a path on purpose), leaving only the honest case: a scope
 * whose visible file list is empty, e.g. under an aggressive filter. The
 * wording matches the body's own empty state.
 */
const panelTitle = (panel: PanelState): string => {
  if (panel.kind === "blob" && panel.path && panel.rev) {
    const filename = panel.path.split("/").pop() ?? panel.path;
    const shortRev = panel.rev.slice(0, 7);
    return `${filename} @ ${shortRev}`;
  }
  if (panel.stop !== undefined) return "Walkthrough";
  if (panel.dir !== null)
    return panel.dir === "" ? "All files" : (panel.dir.split("/").pop() ?? "");
  return panel.path?.split("/").pop() ?? "Select a file";
};

const sameIds = (a: readonly PanelState[], b: readonly PanelState[]): boolean =>
  a.length === b.length && a.every((panel, index) => panel.id === b[index]?.id);

/**
 * One node of dockview's serialized layout tree (`api.toJSON().grid.root`):
 * a `branch` is a splitview whose children alternate orientation per depth;
 * a `leaf` is one tab group. `size` is the child's extent along its PARENT
 * branch's axis.
 */
type GridNode = SerializedDockview["grid"]["root"];

const isBranch = (node: GridNode): node is GridNode & { data: GridNode[] } =>
  node.type === "branch" && Array.isArray(node.data);

const leafGroupId = (node: GridNode): string | null =>
  node.type === "leaf" && !Array.isArray(node.data) && typeof node.data.id === "string"
    ? node.data.id
    : null;

/** Child-index path from `node` down to the leaf for `groupId`, or null. */
const pathToGroup = (node: GridNode, groupId: string): number[] | null => {
  if (leafGroupId(node) === groupId) return [];
  if (!isBranch(node)) return null;
  for (const [index, child] of node.data.entries()) {
    const rest = pathToGroup(child, groupId);
    if (rest) return [index, ...rest];
  }
  return null;
};

const nodeAt = (node: GridNode, path: readonly number[]): GridNode | null => {
  let current: GridNode | null = node;
  for (const index of path) {
    if (!current || !isBranch(current)) return null;
    current = current.data[index] ?? null;
  }
  return current;
};

/**
 * The group whose `setSize` resizes `node` itself within `node`'s parent
 * branch. A `{ width }` setSize on a group propagates up to the nearest
 * splitview laid out along that axis and resizes ITS child there — so the
 * handle must be the node (if it's a leaf) or a DIRECT leaf child of it
 * (one level deeper flips orientation once, landing the resize exactly on
 * `node`). A node whose direct children are all branches has no such handle
 * — see `addPanelWithEqualShare`'s boundary note.
 */
const resizeHandleGroupId = (node: GridNode): string | null => {
  const own = leafGroupId(node);
  if (own !== null) return own;
  if (!isBranch(node)) return null;
  for (const child of node.data) {
    const id = leafGroupId(child);
    if (id !== null) return id;
  }
  return null;
};

/**
 * Adds a split panel next to `referencePanel` and reshapes the branch the
 * new group lands in, so the newcomer gets an equal 1/(C+1) share of that
 * branch while its C pre-existing siblings shrink proportionally, keeping
 * their mutual ratios (1:2 stays 1:2 inside the reduced share). A sibling
 * that is itself a branch — e.g. a vertical stack the user dragged together
 * — counts as ONE column and only its overall width changes; its internal
 * splits are untouched. Dockview's own default for a positioned add
 * ("distribute") would instead equalise every GROUP, which both destroys
 * dragged-in-place ratios and, with a stack in play, inverts the goal
 * entirely (the stacked column shrinks hardest, its flat neighbour not at
 * all).
 *
 * Boundary: the reshape runs when the new group joins a horizontal branch
 * (always true for our direction-"right" adds) and every sibling column is
 * resizable through a group handle — a leaf, or a stack with at least one
 * direct leaf child. Anything more exotic (a stack whose every row is
 * itself a nested split — dockview offers no public way to resize such a
 * column), or any structural surprise, falls back to dockview's own
 * distribute result: equal columns, never overflow, never the inverted
 * behavior.
 *
 * Exported for tests, which drive it against a real dockview instance.
 */
export const addPanelWithEqualShare = (
  api: Pick<DockviewApi, "addPanel" | "getGroup" | "toJSON" | "width">,
  options: { id: string; component: string; title: string; referencePanel: string },
): ReturnType<DockviewApi["addPanel"]> => {
  // Snapshot the layout tree BEFORE the add — afterwards dockview has
  // already equalised the target branch.
  const before = api.toJSON().grid;
  const added = api.addPanel({
    id: options.id,
    component: options.component,
    title: options.title,
    position: { referencePanel: options.referencePanel, direction: "right" },
  });
  // A zero-size dock (e.g. before its first real layout, or jsdom) has
  // nothing meaningful to apportion; dockview's own distribute result stands.
  if (!(api.width > 0)) return added;
  const after = api.toJSON().grid;
  const path = pathToGroup(after.root, added.group.id);
  // Root-level leaf (the dock's only panel) has no siblings to share with.
  if (!path || path.length === 0) return added;
  const parentPath = path.slice(0, -1);
  const insertIndex = path[path.length - 1]!;
  // Branch orientation alternates per depth from the root's.
  const rootHorizontal = after.orientation === Orientation.HORIZONTAL;
  const parentHorizontal = parentPath.length % 2 === 0 ? rootHorizontal : !rootHorizontal;
  if (!parentHorizontal) return added;
  const afterParent = nodeAt(after.root, parentPath);
  const beforeParent = nodeAt(before.root, parentPath);
  if (!afterParent || !isBranch(afterParent) || !beforeParent || !isBranch(beforeParent))
    return added;
  // The add must have been a plain single-child insertion into this branch;
  // anything else means dockview restructured the tree in a way this math
  // doesn't model.
  if (beforeParent.data.length !== afterParent.data.length - 1) return added;
  const oldSizes = beforeParent.data.map((child) => child.size);
  if (oldSizes.some((size) => typeof size !== "number" || size <= 0)) return added;
  const extent = oldSizes.reduce<number>((sum, size) => sum + (size ?? 0), 0);
  // Old columns keep their mutual ratios inside C/(C+1) of the branch; the
  // new group gets the remaining 1/(C+1).
  const share = oldSizes.length / (oldSizes.length + 1);
  const targets: { group: NonNullable<ReturnType<DockviewApi["getGroup"]>>; width: number }[] = [];
  const survivors = afterParent.data.filter((_, index) => index !== insertIndex);
  for (const [index, child] of survivors.entries()) {
    const handleId = resizeHandleGroupId(child);
    const group = handleId === null ? undefined : api.getGroup(handleId);
    if (!group) return added; // unresizable column — boundary above
    targets.push({ group, width: oldSizes[index]! * share });
  }
  // Applied largest-first so each setSize's rebalancing pulls space from
  // columns that still hold their pre-shrink excess.
  for (const target of targets.toSorted((a, b) => b.width - a.width)) {
    target.group.api.setSize({ width: target.width });
  }
  added.group.api.setSize({ width: extent * (1 - share) });
  return added;
};

const SAVE_DEBOUNCE_MS = 250;

/**
 * Hides the tab strip header for a lone panel in the dock, and shows
 * it once two or more panels exist across the dock.
 */
const updateHeaders = (api: DockviewApi): void => {
  const total = typeof api.totalPanels === "number" ? api.totalPanels : api.panels.length;
  const lone = total <= 1;
  for (const group of api.groups) {
    const header = group.model?.header ?? group.header;
    if (header && header.hidden !== lone) {
      header.hidden = lone;
    }
  }
};

/**
 * Lays a fresh dockview out from the store's layout for `prKey`: the saved geometry when it
 * describes the same panel set, else the panels left to right. Once per dockview (`onReady`).
 */
const seedDock = (api: DockviewApi, prKey: string): PanelLayout => {
  const layout = useUi.getState().panels;
  const saved = readPr(prKey).layout ?? null;
  if (saved?.dock && sameIds(saved.panels, layout.panels)) {
    try {
      api.fromJSON(saved.dock);
      updateHeaders(api);
      return layout;
    } catch {
      // Laid out afresh below.
    }
  }
  let previous: string | null = null;
  for (const panel of layout.panels) {
    api.addPanel({
      id: panel.id,
      component: panel.kind === "blob" ? "blob" : "diff",
      title: panelTitle(panel),
      ...(previous ? { position: { referencePanel: previous, direction: "right" } } : {}),
    });
    previous = panel.id;
  }
  const active = api.getPanel(layout.active);
  if (active) activateDockPanel(active);
  updateHeaders(api);
  return layout;
};

/**
 * Keeps `api`'s dock and the store in step for `prKey` (store → dock: a subscription reconciles;
 * dock → store: dockview's events) and saves its layout as it changes, from `seeded`, the layout
 * the dock was laid out from. Returns the disconnect, which saves once more.
 */
const connectDock = (api: DockviewApi, prKey: string, seeded: PanelLayout): (() => void) => {
  // Only act while this PR is still the active tab: dockview can emit
  // events while being disposed after a tab switch, and two PRs' saved
  // layouts may even reuse panel ids.
  const isCurrent = (): boolean => {
    const pr = useUi.getState().pr;
    return pr !== null && pr.locator === prKey;
  };

  const updateHeaderVisibility = (): void => updateHeaders(api);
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
        const activeId = api.activePanel?.id ?? api.panels.at(-1)?.id;
        const reference = activeId && api.getPanel(activeId) ? activeId : undefined;
        const component = panel.kind === "blob" ? "blob" : "diff";
        if (reference) {
          addPanelWithEqualShare(api, {
            id: panel.id,
            component,
            title: panelTitle(panel),
            referencePanel: reference,
          });
        } else {
          api.addPanel({ id: panel.id, component, title: panelTitle(panel) });
        }
      } else if (existing.title !== panelTitle(panel)) {
        existing.api.setTitle(panelTitle(panel));
      }
    }
    // Copy via filter: removePanel mutates `api.panels` mid-iteration.
    const stale = api.panels.filter(
      (panel) => !layout.panels.some((entry) => entry.id === panel.id),
    );
    for (const panel of stale) api.removePanel(panel);
    const active = api.activePanel?.id === layout.active ? undefined : api.getPanel(layout.active);
    if (active) activateDockPanel(active);
    updateHeaderVisibility();
  };

  // On unmount after a tab switch the store already points at the next
  // PR, so the final save reads this PR's freshly stashed snapshot.
  const layoutToSave = (): PanelLayout | null => {
    const state = useUi.getState();
    if (state.pr && state.pr.locator === prKey) return state.panels;
    return state.stash[prKey]?.panels ?? null;
  };

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const persist = (): void => {
    const layout = layoutToSave();
    if (!layout) return;
    try {
      persistPr(
        { locator: prKey },
        {
          layout: {
            version: 2,
            dock: api.toJSON(),
            panels: [...layout.panels],
            active: layout.active,
          },
        },
      );
    } catch {
      // A disposed api (unmount race) just skips this save.
    }
  };
  const schedulePersist = (): void => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persist, SAVE_DEBOUNCE_MS);
  };

  updateHeaderVisibility();
  reconcile();
  // The store moved on while the dock was being connected (an app mount effect applying a deep
  // link's file): the dock has caught up, and its layout is saved as any change's is.
  if (useUi.getState().panels !== seeded) schedulePersist();

  const disposables = [
    api.onDidActivePanelChange(({ panel }) => {
      if (panel && isCurrent()) setActivePanel(panel.id);
    }),
    api.onDidRemovePanel((panel) => {
      if (isCurrent()) closePanelById(panel.id);
      updateHeaderVisibility();
    }),
    api.onDidAddPanel(() => {
      updateHeaderVisibility();
    }),
    api.onDidAddGroup(() => {
      updateHeaderVisibility();
    }),
    api.onDidRemoveGroup(() => {
      updateHeaderVisibility();
    }),
    api.onDidLayoutChange(() => schedulePersist()),
  ];
  const unsubscribe = useUi.subscribe((state, previous) => {
    if (state.panels === previous.panels) return;
    reconcile();
    schedulePersist();
  });

  return () => {
    clearTimeout(saveTimer);
    persist();
    unsubscribe();
    disposables.forEach((disposable) => disposable.dispose());
  };
};

export const PrDock = ({ prKey }: { prKey: string }): ReactNode => {
  // The dockview, once it is ready. dockview-react keeps one across an effect cleanup that is no
  // unmount (StrictMode's replay), calling `onReady` once: what connects it to the store lives in
  // the effect below, so each replay connects it again.
  const [dock, setDock] = useState<{ api: DockviewApi; seeded: PanelLayout } | null>(null);
  const onReady = useCallback(
    (event: DockviewReadyEvent) => {
      setDock({ api: event.api, seeded: seedDock(event.api, prKey) });
    },
    [prKey],
  );
  useEffect(() => (dock ? connectDock(dock.api, prKey, dock.seeded) : undefined), [dock, prKey]);

  return (
    <DockviewReact
      className={dockClass}
      components={components}
      defaultTabComponent={PrDockTab}
      disableDnd
      disableFloatingGroups
      dndEdges={false}
      hideBorders
      onReady={onReady}
      theme={purrTheme}
    />
  );
};
