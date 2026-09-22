import {
  Fragment,
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronRight, GitBranch, MoreHorizontal } from "lucide-react";
import type { PrRefPayload } from "@purr/api-types";

import { openPr } from "../actions.ts";
import { cx } from "../lib/cx.ts";
import {
  groupTabs,
  TAB_GROUP_COLORS,
  type TabGroup,
  type TabGroupColor,
} from "../lib/tabGroups.ts";
import { TAB_GROUP_COLOR_CONFIG } from "../lib/tabGroupColors.ts";
import { computeGroupStatusCounts } from "../lib/groupStatus.ts";
import { Menu } from "../ui/Menu/Menu.tsx";
import {
  addTabsToGroup,
  closeMergedAndClosed,
  closeTabsInGroup,
  closeTab,
  createTabGroup,
  deleteTabGroup,
  moveGroup,
  moveTabs,
  prTabKey,
  removeTabFromGroup,
  renameTabGroup,
  setAutoGroupByBranch,
  setStackGroupCollapsed,
  setTabGroupCollapsed,
  sortTabs,
  stopFollowingBranch,
  useUi,
} from "../store.ts";
import styles from "./SessionList.module.css";

const formatRef = (tab: PrRefPayload): string => `${tab.owner}/${tab.repo}#${tab.number}`;

const handleGroupHeaderKeyDown = (event: KeyboardEvent<HTMLElement>, groupKey: string): void => {
  if (event.altKey && event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    event.preventDefault();
    event.stopPropagation();
    moveGroup(groupKey, event.key === "ArrowDown" ? "down" : "up");
  }
};

export const SessionList = (): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const identities = useUi((state) => state.identities);
  const tabGroups = useUi((state) => state.tabGroups);
  const collapsedStackKeys = useUi((state) => state.collapsedStackKeys);

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [lastSelectedKey, setLastSelectedKey] = useState<string | null>(null);

  // Group creation dialog state for selection bar
  const [groupingOpen, setGroupingOpen] = useState(false);
  const [groupName, setGroupName] = useState("");
  const [groupColor, setGroupColor] = useState<TabGroupColor>("blue");

  // Inline editing group state
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editColor, setEditColor] = useState<TabGroupColor | undefined>(undefined);

  const groups = useMemo(
    () => groupTabs(tabs, identities, tabGroups, collapsedStackKeys),
    [tabs, identities, tabGroups, collapsedStackKeys],
  );
  const displayTabs = useMemo(
    () => groups.flatMap((group) => (group.collapsed ? [] : group.tabs)),
    [groups],
  );

  // Multi-select handlers
  const handleToggleSelect = useCallback(
    (key: string, shiftKey: boolean): void => {
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastSelectedKey) {
          const allKeys = displayTabs.map(prTabKey);
          const fromIdx = allKeys.indexOf(lastSelectedKey);
          const toIdx = allKeys.indexOf(key);
          if (fromIdx !== -1 && toIdx !== -1) {
            const start = Math.min(fromIdx, toIdx);
            const end = Math.max(fromIdx, toIdx);
            for (let i = start; i <= end; i++) {
              const k = allKeys[i];
              if (k) next.add(k);
            }
            return next;
          }
        }
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      });
      setLastSelectedKey(key);
    },
    [displayTabs, lastSelectedKey],
  );

  const handleGroupSelected = (): void => {
    if (selectedKeys.size === 0) return;
    createTabGroup(Array.from(selectedKeys), groupName.trim() || "New group", groupColor);
    setSelectedKeys(new Set());
    setGroupingOpen(false);
    setGroupName("");
  };

  const handleAddToGroup = (groupId: string): void => {
    if (selectedKeys.size === 0) return;
    addTabsToGroup(groupId, Array.from(selectedKeys));
    setSelectedKeys(new Set());
  };

  const handleCloseSelected = (): void => {
    if (selectedKeys.size === 0) return;
    const toClose = tabs.filter((t) => selectedKeys.has(prTabKey(t)));
    for (const tab of toClose) {
      closeTab(tab);
    }
    setSelectedKeys(new Set());
  };

  // Keyboard navigation and reordering
  const handleRowKeyDown = (event: KeyboardEvent<HTMLElement>, tab: PrRefPayload): void => {
    const key = prTabKey(tab);
    const isAltShift = event.altKey && event.shiftKey;

    if (isAltShift) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const currentIdx = tabs.findIndex((t) => prTabKey(t) === key);
        if (currentIdx === -1) return;
        const targetIdx = currentIdx + delta;
        if (targetIdx < 0 || targetIdx >= tabs.length) return;

        const owningGroup = groups.find((g) => g.tabs.some((t) => prTabKey(t) === key));
        if (
          (owningGroup?.kind === "custom" || owningGroup?.stack !== undefined) &&
          owningGroup.tabs.length > 1
        ) {
          const groupIdx = groups.indexOf(owningGroup);
          const neighbour = groups[groupIdx + delta];
          if (!neighbour) return;
          const groupKeys = owningGroup.tabs.map(prTabKey);
          const keySet = new Set(groupKeys);
          const remaining = tabs.filter((t) => !keySet.has(prTabKey(t)));
          const anchor =
            delta === 1 ? neighbour.tabs[neighbour.tabs.length - 1] : neighbour.tabs[0];
          if (!anchor) return;
          const anchorIdx = remaining.findIndex((t) => prTabKey(t) === prTabKey(anchor));
          moveTabs(groupKeys, delta === 1 ? anchorIdx + 1 : anchorIdx);
        } else {
          moveTabs([key], delta === 1 ? targetIdx : targetIdx);
        }
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        removeTabFromGroup(key);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        const groupIdx = groups.findIndex((g) => g.tabs.some((t) => prTabKey(t) === key));
        if (groupIdx > 0) {
          const aboveGroup = groups[groupIdx - 1];
          if (aboveGroup?.kind === "custom" && aboveGroup.id) {
            addTabsToGroup(aboveGroup.id, [key]);
          } else if (aboveGroup) {
            createTabGroup([...aboveGroup.tabs.map(prTabKey), key], "New group");
          }
        }
      }
    }
  };

  // Pointer drag reorder with ZERO setState in pointermove
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    fromIndex: number;
    rowEls: HTMLElement[];
    draggedEl: HTMLElement | null;
    keys: string[];
    extents: Array<{ top: number; bottom: number }>;
  } | null>(null);

  const onPointerDownRow = (event: ReactPointerEvent<HTMLElement>, tab: PrRefPayload): void => {
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("input, button, a")) return;

    const rowEl = event.currentTarget;
    const parent = rowEl.parentElement?.parentElement;
    if (!parent) return;

    const rowEls = Array.from(parent.querySelectorAll<HTMLElement>("[data-session-list-row]"));
    const fromIndex = rowEls.indexOf(rowEl);
    if (fromIndex === -1) return;

    const extents = rowEls.map((el) => {
      const rect = el.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });

    const key = prTabKey(tab);
    const owningGroup = groups.find((g) => g.tabs.some((t) => prTabKey(t) === key));
    const keys =
      (owningGroup?.kind === "custom" || owningGroup?.stack !== undefined) &&
      owningGroup.tabs.length > 1
        ? owningGroup.tabs.map(prTabKey)
        : [key];

    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      fromIndex,
      rowEls,
      draggedEl: rowEl,
      keys,
      extents,
    };

    let rafId: number | null = null;
    let targetIndex = fromIndex;

    const onPointerMove = (moveEv: PointerEvent): void => {
      const drag = dragRef.current;
      if (!drag || moveEv.pointerId !== drag.pointerId) return;

      const dy = moveEv.clientY - drag.startY;
      if (Math.abs(dy) > 4 && drag.draggedEl) {
        drag.draggedEl.style.opacity = "0.7";
        if (rafId) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          if (drag.draggedEl) {
            drag.draggedEl.style.transform = `translateY(${dy}px)`;
          }
        });

        // Binary/scan over measured extents (no DOM layout reads!)
        for (let i = 0; i < drag.extents.length; i++) {
          const ext = drag.extents[i]!;
          if (moveEv.clientY >= ext.top && moveEv.clientY <= ext.bottom) {
            targetIndex = i;
            break;
          }
        }
      }
    };

    const onPointerUp = (upEv: PointerEvent): void => {
      const drag = dragRef.current;
      if (!drag || upEv.pointerId !== drag.pointerId) return;

      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);

      if (rafId) cancelAnimationFrame(rafId);
      if (drag.draggedEl) {
        drag.draggedEl.style.transform = "";
        drag.draggedEl.style.opacity = "";
      }

      if (targetIndex !== drag.fromIndex) {
        const remaining = tabs.filter((t) => !drag.keys.includes(prTabKey(t)));
        const clamped = Math.max(0, Math.min(targetIndex, remaining.length));
        moveTabs(drag.keys, clamped);
      }
      dragRef.current = null;
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  };

  const onPointerDownGroupHeader = (
    event: ReactPointerEvent<HTMLElement>,
    group: TabGroup,
  ): void => {
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("input, button, a")) return;

    const headerEl = event.currentTarget;
    const parent = headerEl.parentElement?.parentElement ?? headerEl.parentElement;
    if (!parent) return;

    const groupKeys = group.tabs.map(prTabKey);
    if (groupKeys.length === 0) return;

    const fromGroupIndex = groups.indexOf(group);
    if (fromGroupIndex === -1) return;

    const container = headerEl.closest('[role="list"]') ?? parent;
    const groupExtents = groups.map((g) => {
      let top = Infinity;
      let bottom = -Infinity;
      if (g.id) {
        const h = container.querySelector<HTMLElement>(`[data-testid="sessionlist-group-${g.id}"]`);
        if (h) {
          const r = h.getBoundingClientRect();
          top = Math.min(top, r.top);
          bottom = Math.max(bottom, r.bottom);
        }
      } else if (g.kind === "stack") {
        const h = container.querySelector<HTMLElement>(`[data-stack-group-key="${g.key}"]`);
        if (h) {
          const r = h.getBoundingClientRect();
          top = Math.min(top, r.top);
          bottom = Math.max(bottom, r.bottom);
        }
      }
      if (!g.collapsed) {
        for (const tab of g.tabs) {
          const rowBtn = container.querySelector<HTMLElement>(`[aria-label*="${formatRef(tab)}"]`);
          if (rowBtn) {
            const r = rowBtn.getBoundingClientRect();
            top = Math.min(top, r.top);
            bottom = Math.max(bottom, r.bottom);
          }
        }
      }
      if (top === Infinity) {
        const r = headerEl.getBoundingClientRect();
        top = r.top;
        bottom = r.bottom;
      }
      return { group: g, top, bottom };
    });

    let rafId: number | null = null;
    const startY = event.clientY;
    let targetGroupIndex = fromGroupIndex;

    const onPointerMove = (moveEv: PointerEvent): void => {
      const dy = moveEv.clientY - startY;
      if (Math.abs(dy) > 4) {
        const draggingClass = styles["dragging"];
        if (draggingClass) headerEl.classList.add(draggingClass);
        if (rafId) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          headerEl.style.transform = `translateY(${dy}px)`;
        });

        if (moveEv.clientY < groupExtents[0]!.top) {
          targetGroupIndex = 0;
        } else if (moveEv.clientY > groupExtents[groupExtents.length - 1]!.bottom) {
          targetGroupIndex = groups.length - 1;
        } else {
          for (let i = 0; i < groupExtents.length; i++) {
            const ext = groupExtents[i]!;
            if (moveEv.clientY >= ext.top && moveEv.clientY <= ext.bottom) {
              targetGroupIndex = i;
              break;
            }
          }
        }
      }
    };

    const onPointerUp = (): void => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);

      if (rafId) cancelAnimationFrame(rafId);
      headerEl.style.transform = "";
      const draggingClass = styles["dragging"];
      if (draggingClass) headerEl.classList.remove(draggingClass);

      if (targetGroupIndex !== fromGroupIndex) {
        const targetGroup = groups[targetGroupIndex];
        if (!targetGroup) return;
        const remaining = tabs.filter((t) => !groupKeys.includes(prTabKey(t)));
        if (targetGroupIndex < fromGroupIndex) {
          const firstTab = targetGroup.tabs[0];
          const foundIdx = firstTab
            ? remaining.findIndex((t) => prTabKey(t) === prTabKey(firstTab))
            : -1;
          const insertIdx = foundIdx === -1 ? 0 : foundIdx;
          moveTabs(groupKeys, insertIdx);
        } else {
          const lastTab = targetGroup.tabs[targetGroup.tabs.length - 1];
          const foundIdx = lastTab
            ? remaining.findIndex((t) => prTabKey(t) === prTabKey(lastTab))
            : -1;
          const insertIdx = foundIdx === -1 ? remaining.length : foundIdx + 1;
          moveTabs(groupKeys, insertIdx);
        }
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  };

  if (tabs.length === 0) {
    return null;
  }

  return (
    <section className="session-list" aria-label="Open sessions">
      <div className="session-list-header">
        <h2 className="session-list-heading">Open sessions ({tabs.length})</h2>
        <div className={styles["toolbar"]}>
          <button
            type="button"
            className={styles["action-btn"]}
            onClick={() => setAutoGroupByBranch(true)}
          >
            Group by branch now
          </button>
          <Menu.Root>
            <Menu.Trigger type="button" className={styles["action-btn"]}>
              Sort by ▾
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                <Menu.Popup tone="pop">
                  <Menu.Item onClick={() => sortTabs("unread")}>Unread</Menu.Item>
                  <Menu.Item onClick={() => sortTabs("repo")}>Repo</Menu.Item>
                  <Menu.Item onClick={() => sortTabs("updated")}>Updated</Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
          <button
            type="button"
            className={styles["action-btn"]}
            onClick={() => closeMergedAndClosed()}
          >
            Sweep closed
          </button>
        </div>
      </div>

      {selectedKeys.size > 0 && (
        <div className={styles["selection-bar"]}>
          <span>{selectedKeys.size} selected</span>
          <div className={styles["selection-actions"]}>
            <button
              type="button"
              className={styles["action-btn"]}
              onClick={() => setGroupingOpen(true)}
            >
              Group selected
            </button>
            {tabGroups.length > 0 && (
              <Menu.Root>
                <Menu.Trigger type="button" className={styles["action-btn"]}>
                  Add to group ▾
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                    <Menu.Popup tone="pop">
                      {tabGroups.map((g) => (
                        <Menu.Item key={g.id} onClick={() => handleAddToGroup(g.id)}>
                          {g.name}
                        </Menu.Item>
                      ))}
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>
            )}
            <button type="button" className={styles["action-btn"]} onClick={handleCloseSelected}>
              Close selected
            </button>
            <button
              type="button"
              className={styles["action-btn"]}
              onClick={() => setSelectedKeys(new Set())}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {groupingOpen && (
        <div
          role="dialog"
          aria-label="Group selected sessions"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            padding: "10px 12px",
            background: "var(--bg)",
            border: "1px solid var(--border)",
            borderRadius: "var(--r-md)",
          }}
        >
          <input
            type="text"
            value={groupName}
            onChange={(e) => setGroupName(e.target.value)}
            placeholder="Group name"
            autoFocus
            style={{
              padding: "4px 8px",
              fontSize: "12px",
              borderRadius: "var(--r-sm)",
              border: "1px solid var(--border)",
              background: "var(--bg-raised)",
              color: "var(--text)",
            }}
          />
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            {TAB_GROUP_COLORS.map((c) => {
              const isSelected = groupColor === c;
              return (
                <button
                  key={c}
                  type="button"
                  aria-label={TAB_GROUP_COLOR_CONFIG[c].label}
                  aria-pressed={isSelected}
                  onClick={() => setGroupColor(c)}
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: "50%",
                    backgroundColor: TAB_GROUP_COLOR_CONFIG[c].dot,
                    border: isSelected ? "2px solid var(--text)" : "1px solid transparent",
                    cursor: "pointer",
                    padding: 0,
                  }}
                />
              );
            })}
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <button
              type="button"
              className={styles["action-btn"]}
              onClick={() => setGroupingOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className={styles["action-btn"]}
              style={{ background: "var(--accent)", color: "var(--accent-fg)" }}
              onClick={handleGroupSelected}
            >
              Save group
            </button>
          </div>
        </div>
      )}

      <div className="session-list-items" role="list">
        {groups.map((group) => {
          const counts = computeGroupStatusCounts(group.tabs, identities);

          return (
            <Fragment key={group.key}>
              {group.kind === "custom" && (
                <div
                  className={styles["group-header"]}
                  data-testid={`sessionlist-group-${group.id}`}
                  data-group-header-id={group.id}
                  data-group-header-key={group.key}
                  tabIndex={0}
                  onPointerDown={(e) => onPointerDownGroupHeader(e, group)}
                  onKeyDown={(e) => handleGroupHeaderKeyDown(e, group.id ?? group.key)}
                >
                  <div className={styles["group-header-left"]}>
                    <button
                      type="button"
                      className={styles["group-collapse-btn"]}
                      aria-label={
                        group.collapsed ? `Expand ${group.name}` : `Collapse ${group.name}`
                      }
                      onClick={() => group.id && setTabGroupCollapsed(group.id, !group.collapsed)}
                    >
                      {group.collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    </button>
                    {group.color && (
                      <span
                        className={styles["group-color-dot"]}
                        style={{ backgroundColor: TAB_GROUP_COLOR_CONFIG[group.color].dot }}
                        aria-hidden="true"
                      />
                    )}
                    <span className={styles["group-title"]}>{group.name}</span>
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      ({group.tabs.length})
                    </span>
                    {counts.approved > 0 && (
                      <span className={cx(styles["group-pill"], styles["group-pill-approved"])}>
                        ✓ {counts.approved}
                      </span>
                    )}
                    {counts.changesRequested > 0 && (
                      <span className={cx(styles["group-pill"], styles["group-pill-changes"])}>
                        ✗ {counts.changesRequested}
                      </span>
                    )}
                    {counts.merged > 0 && (
                      <span className={cx(styles["group-pill"], styles["group-pill-merged"])}>
                        ⚑ {counts.merged}
                      </span>
                    )}
                    {group.branch && (
                      <span
                        className={styles["group-pill"]}
                        style={{ background: "var(--control-bg)", color: "var(--text-muted)" }}
                      >
                        <GitBranch size={10} /> {group.branch}
                      </span>
                    )}
                  </div>
                  <Menu.Root>
                    <Menu.Trigger
                      type="button"
                      className={styles["action-btn"]}
                      aria-label={`Actions for ${group.name}`}
                    >
                      <MoreHorizontal size={12} />
                    </Menu.Trigger>
                    <Menu.Portal>
                      <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                        <Menu.Popup tone="pop">
                          <Menu.Item
                            onClick={() => {
                              setEditingGroupId(group.id ?? null);
                              setEditName(group.name ?? "");
                              setEditColor(group.color);
                            }}
                          >
                            Rename & Color…
                          </Menu.Item>
                          <Menu.Item onClick={() => group.id && moveGroup(group.id, "up")}>
                            Move group up
                          </Menu.Item>
                          <Menu.Item onClick={() => group.id && moveGroup(group.id, "down")}>
                            Move group down
                          </Menu.Item>
                          <Menu.Item onClick={() => group.id && closeMergedAndClosed(group.id)}>
                            Sweep merged & closed
                          </Menu.Item>
                          <Menu.Item onClick={() => group.id && closeTabsInGroup(group.id)}>
                            Close all in group
                          </Menu.Item>
                          {group.branch && (
                            <Menu.Item onClick={() => group.id && stopFollowingBranch(group.id)}>
                              Stop following branch
                            </Menu.Item>
                          )}
                          <Menu.Separator />
                          <Menu.Item onClick={() => group.id && deleteTabGroup(group.id)}>
                            Ungroup (keep tabs)
                          </Menu.Item>
                        </Menu.Popup>
                      </Menu.Positioner>
                    </Menu.Portal>
                  </Menu.Root>
                </div>
              )}

              {editingGroupId === group.id && (
                <div
                  role="dialog"
                  aria-label="Edit group"
                  style={{
                    padding: "8px 10px",
                    margin: "4px 0",
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--r-md)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <input
                    type="text"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    placeholder="Group name"
                    autoFocus
                    style={{
                      padding: "4px 8px",
                      fontSize: "12px",
                      borderRadius: "var(--r-sm)",
                      border: "1px solid var(--border)",
                      background: "var(--bg-raised)",
                      color: "var(--text)",
                    }}
                  />
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    {TAB_GROUP_COLORS.map((c) => {
                      const isSelected = editColor === c;
                      return (
                        <button
                          key={c}
                          type="button"
                          aria-label={TAB_GROUP_COLOR_CONFIG[c].label}
                          aria-pressed={isSelected}
                          onClick={() => setEditColor(c)}
                          style={{
                            width: 18,
                            height: 18,
                            borderRadius: "50%",
                            backgroundColor: TAB_GROUP_COLOR_CONFIG[c].dot,
                            border: isSelected ? "2px solid var(--text)" : "1px solid transparent",
                            cursor: "pointer",
                            padding: 0,
                          }}
                        />
                      );
                    })}
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                    <button
                      type="button"
                      className={styles["action-btn"]}
                      onClick={() => setEditingGroupId(null)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className={styles["action-btn"]}
                      style={{ background: "var(--accent)", color: "var(--accent-fg)" }}
                      onClick={() => {
                        if (group.id) {
                          renameTabGroup(group.id, editName, editColor);
                        }
                        setEditingGroupId(null);
                      }}
                    >
                      Save
                    </button>
                  </div>
                </div>
              )}

              {group.kind === "stack" && group.stack && (
                <div
                  className={styles["group-header"]}
                  style={{ color: "var(--text-muted)", fontSize: "var(--fs-small)" }}
                  data-testid={`sessionlist-stack-${group.key}`}
                  data-stack-group-key={group.key}
                  tabIndex={0}
                  onPointerDown={(e) => onPointerDownGroupHeader(e, group)}
                  onKeyDown={(e) => handleGroupHeaderKeyDown(e, group.key)}
                >
                  <div className={styles["group-header-left"]}>
                    <button
                      type="button"
                      className={styles["group-collapse-btn"]}
                      aria-label={
                        group.collapsed
                          ? `Expand Stack #${group.stack.number}`
                          : `Collapse Stack #${group.stack.number}`
                      }
                      onClick={() => setStackGroupCollapsed(group.key, !group.collapsed)}
                    >
                      {group.collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    </button>
                    <span>
                      {group.collapsed && group.tabs[0]
                        ? `${group.tabs[0].owner}/${group.tabs[0].repo} · `
                        : ""}
                      Stack #{group.stack.number} · {group.tabs.length} of {group.stack.size} open ·
                      lands on {group.stack.baseRefName}
                    </span>
                    {counts.approved > 0 && (
                      <span className={cx(styles["group-pill"], styles["group-pill-approved"])}>
                        ✓ {counts.approved}
                      </span>
                    )}
                    {counts.changesRequested > 0 && (
                      <span className={cx(styles["group-pill"], styles["group-pill-changes"])}>
                        ✗ {counts.changesRequested}
                      </span>
                    )}
                    {counts.merged > 0 && (
                      <span className={cx(styles["group-pill"], styles["group-pill-merged"])}>
                        ⚑ {counts.merged}
                      </span>
                    )}
                  </div>
                  <Menu.Root>
                    <Menu.Trigger
                      type="button"
                      className={styles["action-btn"]}
                      aria-label={`Actions for Stack #${group.stack.number}`}
                    >
                      <MoreHorizontal size={12} />
                    </Menu.Trigger>
                    <Menu.Portal>
                      <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                        <Menu.Popup tone="pop">
                          <Menu.Item onClick={() => moveGroup(group.key, "up")}>
                            Move stack up
                          </Menu.Item>
                          <Menu.Item onClick={() => moveGroup(group.key, "down")}>
                            Move stack down
                          </Menu.Item>
                          <Menu.Item onClick={() => closeTabsInGroup(group.key)}>
                            Close all in stack
                          </Menu.Item>
                          <Menu.Item onClick={() => closeMergedAndClosed(group.key)}>
                            Sweep merged & closed
                          </Menu.Item>
                        </Menu.Popup>
                      </Menu.Positioner>
                    </Menu.Portal>
                  </Menu.Root>
                </div>
              )}

              {!group.collapsed &&
                group.tabs.map((tab) => {
                  const key = prTabKey(tab);
                  const identity = identities[key];
                  const title = identity?.title;
                  const position = identity?.stack?.position;
                  const refPrefix =
                    (group.kind === "custom" || group.kind === "stack") && position !== undefined
                      ? `${position} · `
                      : "";
                  const refText = `${refPrefix}${formatRef(tab)}`;
                  const ariaLabel = title ? `${refText} — ${title}` : refText;
                  const isSelected = selectedKeys.has(key);

                  return (
                    <div
                      key={key}
                      role="listitem"
                      className={styles["row-wrapper"]}
                      style={group.kind === "custom" ? { paddingLeft: 12 } : undefined}
                      onKeyDown={(e) => handleRowKeyDown(e, tab)}
                    >
                      <input
                        type="checkbox"
                        className={styles["row-checkbox"]}
                        aria-label={`Select ${refText}`}
                        checked={isSelected}
                        onChange={(e) => {
                          const shiftKey =
                            "shiftKey" in e.nativeEvent && Boolean(e.nativeEvent.shiftKey);
                          handleToggleSelect(key, shiftKey);
                        }}
                      />
                      <button
                        type="button"
                        className="session-list-row"
                        data-session-list-row="true"
                        aria-label={ariaLabel}
                        onClick={() => openPr(tab, identity)}
                        onPointerDown={(e) => onPointerDownRow(e, tab)}
                      >
                        <span className="session-list-row-info">
                          <span className="session-list-row-ref">{refText}</span>
                          {title && <span className="session-list-row-title">{title}</span>}
                        </span>
                      </button>
                    </div>
                  );
                })}
            </Fragment>
          );
        })}
      </div>
    </section>
  );
};
