import {
  Fragment,
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronRight, GitBranch, MoreHorizontal } from "lucide-react";
import type { PrRefPayload } from "@purr/api-types";

import { openPr } from "../actions.ts";
import { cx } from "../lib/cx.ts";
import { groupTabs, TAB_GROUP_COLORS, type TabGroupColor } from "../lib/tabGroups.ts";
import { TAB_GROUP_COLOR_CONFIG } from "../lib/tabGroupColors.ts";
import {
  computeGroupStatusCounts,
  useGroupStatusChecks,
  useGroupStatusSessions,
} from "../lib/groupStatus.ts";
import { useListDrag } from "../lib/useListDrag.ts";
import { Menu } from "../ui/Menu/Menu.tsx";
import { Tooltip } from "./Tooltip.tsx";
import {
  addTabsToGroup,
  autoGroupNow,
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
  setStackGroupCollapsed,
  setTabGroupCollapsed,
  sortTabs,
  stopFollowingBranch,
  stopFollowingTitle,
  useUi,
} from "../store.ts";
import styles from "./SessionList.module.css";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

const formatRef = (tab: PrRefPayload): string => `${tab.owner}/${tab.repo}#${tab.number}`;

const handleGroupHeaderKeyDown = (
  event: KeyboardEvent<HTMLElement>,
  groupKey: string,
  isCollapsed?: boolean,
  isCustom?: boolean,
): void => {
  if (event.altKey && event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    event.preventDefault();
    event.stopPropagation();
    moveGroup(groupKey, event.key === "ArrowDown" ? "down" : "up");
    return;
  }
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    event.stopPropagation();
    if (isCustom) setTabGroupCollapsed(groupKey, !isCollapsed);
    else setStackGroupCollapsed(groupKey, !isCollapsed);
    return;
  }
  if (event.key === "ArrowRight" && isCollapsed) {
    event.preventDefault();
    event.stopPropagation();
    if (isCustom) setTabGroupCollapsed(groupKey, false);
    else setStackGroupCollapsed(groupKey, false);
    return;
  }
  if (event.key === "ArrowLeft" && !isCollapsed) {
    event.preventDefault();
    event.stopPropagation();
    if (isCustom) setTabGroupCollapsed(groupKey, true);
    else setStackGroupCollapsed(groupKey, true);
    return;
  }
};

export const SessionList = (): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const identities = useUi((state) => state.identities);
  const tabGroups = useUi((state) => state.tabGroups);
  const collapsedStackKeys = useUi((state) => state.collapsedStackKeys);
  const checksMap = useGroupStatusChecks(tabs);
  const sessionsMap = useGroupStatusSessions(tabs);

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

  const containerRef = useRef<HTMLDivElement | null>(null);
  const { startDrag, isClickSuppressed } = useListDrag({
    containerRef,
    groups,
    tabs,
    dropBeforeClass: styles["drop-before"] ?? "drop-before",
    dropAfterClass: styles["drop-after"] ?? "drop-after",
    draggingClass: styles["dragging"] ?? "dragging",
  });

  if (tabs.length === 0) {
    return null;
  }

  return (
    <section className="session-list" aria-label="Open sessions">
      <div className="session-list-header">
        <h2 className="session-list-heading">Open sessions ({tabs.length})</h2>
        <div className={styles["toolbar"]}>
          <button type="button" className={styles["action-btn"]} onClick={() => autoGroupNow()}>
            Auto-group now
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
            {...NO_AUTOCORRECT}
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

      <div className="session-list-items" role="list" ref={containerRef}>
        {groups.map((group) => {
          const counts = computeGroupStatusCounts(group.tabs, identities, checksMap, sessionsMap);

          return (
            <Fragment key={group.key}>
              {group.kind === "custom" && (
                <div
                  className={styles["group-header"]}
                  data-testid={`sessionlist-group-${group.id}`}
                  data-group-header-id={group.id}
                  data-group-header-key={group.key}
                  data-drag-item={group.id ?? group.key}
                  data-drag-kind="header"
                  data-drag-group={group.key}
                  data-drag-group-kind="custom"
                  data-drag-group-id={group.id}
                  {...(group.collapsed ? { "data-drag-collapsed": "" } : {})}
                  tabIndex={0}
                  onPointerDown={(e) => {
                    if (e.target instanceof Element && e.target.closest("button, a, input")) return;
                    startDrag(e, { draggedKey: group.id ?? group.key, isGroup: true, group });
                  }}
                  onKeyDown={(e) =>
                    handleGroupHeaderKeyDown(e, group.id ?? group.key, group.collapsed, true)
                  }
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
                      <Tooltip
                        content={
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 4,
                              fontSize: 11,
                            }}
                          >
                            <strong>Approved PRs</strong>
                            {counts.approvedItems.map((item) => (
                              <div key={prTabKey(item.tab)}>
                                {item.repo}
                                {item.branch ? ` (${item.branch})` : ""}
                              </div>
                            ))}
                          </div>
                        }
                      >
                        <span className={cx(styles["group-pill"], styles["group-pill-approved"])}>
                          ✓ {counts.approved}
                        </span>
                      </Tooltip>
                    )}
                    {counts.failingItems.length > 0 && (
                      <Tooltip
                        content={
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 4,
                              fontSize: 11,
                            }}
                          >
                            <strong>Failing Checks & Reviews</strong>
                            {counts.failingItems.map((item) => (
                              <div key={prTabKey(item.tab)}>
                                <div>
                                  <strong>{item.repo}</strong>
                                  {item.branch ? ` (${item.branch})` : ""}
                                </div>
                                {item.failingChecks.length > 0 && (
                                  <div style={{ color: "var(--danger)", paddingLeft: 6 }}>
                                    Checks: {item.failingChecks.join(", ")}
                                  </div>
                                )}
                                {item.reviewDecision === "changes_requested" && (
                                  <div style={{ color: "var(--danger)", paddingLeft: 6 }}>
                                    Changes requested
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        }
                      >
                        <span className={cx(styles["group-pill"], styles["group-pill-changes"])}>
                          ✗ {counts.failingItems.length}
                        </span>
                      </Tooltip>
                    )}
                    {counts.merged > 0 && (
                      <Tooltip
                        content={
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 4,
                              fontSize: 11,
                            }}
                          >
                            <strong>Merged PRs</strong>
                            {counts.mergedItems.map((item) => (
                              <div key={prTabKey(item.tab)}>
                                {item.repo}
                                {item.branch ? ` (${item.branch})` : ""}
                              </div>
                            ))}
                          </div>
                        }
                      >
                        <span className={cx(styles["group-pill"], styles["group-pill-merged"])}>
                          ⚑ {counts.merged}
                        </span>
                      </Tooltip>
                    )}
                    {group.branch && (
                      <span
                        className={styles["group-pill"]}
                        style={{ background: "var(--control-bg)", color: "var(--text-muted)" }}
                      >
                        <GitBranch size={10} /> {group.branch}
                      </span>
                    )}
                    {group.title && !group.branch && (
                      <span
                        className={styles["group-pill"]}
                        style={{ background: "var(--control-bg)", color: "var(--text-muted)" }}
                      >
                        {group.title}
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
                          {group.title && (
                            <Menu.Item onClick={() => group.id && stopFollowingTitle(group.id)}>
                              Stop following title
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
                    {...NO_AUTOCORRECT}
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
                  data-drag-item={group.key}
                  data-drag-kind="header"
                  data-drag-group={group.key}
                  data-drag-group-kind="stack"
                  {...(group.collapsed ? { "data-drag-collapsed": "" } : {})}
                  tabIndex={0}
                  onPointerDown={(e) => {
                    if (e.target instanceof Element && e.target.closest("button, a, input")) return;
                    startDrag(e, { draggedKey: group.key, isGroup: true, group });
                  }}
                  onKeyDown={(e) => handleGroupHeaderKeyDown(e, group.key, group.collapsed, false)}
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
                      <Tooltip
                        content={
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 4,
                              fontSize: 11,
                            }}
                          >
                            <strong>Approved PRs</strong>
                            {counts.approvedItems.map((item) => (
                              <div key={prTabKey(item.tab)}>
                                {item.repo}
                                {item.branch ? ` (${item.branch})` : ""}
                              </div>
                            ))}
                          </div>
                        }
                      >
                        <span className={cx(styles["group-pill"], styles["group-pill-approved"])}>
                          ✓ {counts.approved}
                        </span>
                      </Tooltip>
                    )}
                    {counts.failingItems.length > 0 && (
                      <Tooltip
                        content={
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 4,
                              fontSize: 11,
                            }}
                          >
                            <strong>Failing Checks & Reviews</strong>
                            {counts.failingItems.map((item) => (
                              <div key={prTabKey(item.tab)}>
                                <div>
                                  <strong>{item.repo}</strong>
                                  {item.branch ? ` (${item.branch})` : ""}
                                </div>
                                {item.failingChecks.length > 0 && (
                                  <div style={{ color: "var(--danger)", paddingLeft: 6 }}>
                                    Checks: {item.failingChecks.join(", ")}
                                  </div>
                                )}
                                {item.reviewDecision === "changes_requested" && (
                                  <div style={{ color: "var(--danger)", paddingLeft: 6 }}>
                                    Changes requested
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        }
                      >
                        <span className={cx(styles["group-pill"], styles["group-pill-changes"])}>
                          ✗ {counts.failingItems.length}
                        </span>
                      </Tooltip>
                    )}
                    {counts.merged > 0 && (
                      <Tooltip
                        content={
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 4,
                              fontSize: 11,
                            }}
                          >
                            <strong>Merged PRs</strong>
                            {counts.mergedItems.map((item) => (
                              <div key={prTabKey(item.tab)}>
                                {item.repo}
                                {item.branch ? ` (${item.branch})` : ""}
                              </div>
                            ))}
                          </div>
                        }
                      >
                        <span className={cx(styles["group-pill"], styles["group-pill-merged"])}>
                          ⚑ {counts.merged}
                        </span>
                      </Tooltip>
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
                  const availableGroups = tabGroups
                    ? tabGroups.filter((g) => !g.keys.includes(key))
                    : [];

                  return (
                    <div
                      key={key}
                      role="listitem"
                      className={styles["row-wrapper"]}
                      data-drag-item={key}
                      data-drag-kind="row"
                      data-drag-group={group.key}
                      data-drag-group-kind={group.kind}
                      {...(group.id ? { "data-drag-group-id": group.id } : {})}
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
                        className={cx("session-list-row", styles["row-btn"])}
                        data-session-list-row="true"
                        aria-label={ariaLabel}
                        onClick={() => {
                          if (isClickSuppressed(key)) return;
                          openPr(tab, identity);
                        }}
                        onPointerDown={(e) => {
                          startDrag(e, { draggedKey: key, isGroup: false, group });
                        }}
                      >
                        <span className="session-list-row-info">
                          <span className="session-list-row-ref">{refText}</span>
                          {title && <span className="session-list-row-title">{title}</span>}
                        </span>
                      </button>
                      {tabGroups !== undefined && (
                        <Menu.Root>
                          <Menu.Trigger
                            type="button"
                            className={styles["row-menu-btn"]}
                            aria-label={`Actions for #${tab.number}`}
                            onClick={(event) => event.stopPropagation()}
                          >
                            <MoreHorizontal size={14} />
                          </Menu.Trigger>
                          <Menu.Portal>
                            <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                              <Menu.Popup tone="pop">
                                {availableGroups.length > 0 && (
                                  <>
                                    <Menu.Group>
                                      <Menu.GroupLabel>Add to group</Menu.GroupLabel>
                                      {availableGroups.map((g) => (
                                        <Menu.Item
                                          key={g.id}
                                          onClick={() => addTabsToGroup(g.id, [key])}
                                        >
                                          {g.name}
                                        </Menu.Item>
                                      ))}
                                    </Menu.Group>
                                    <Menu.Separator />
                                  </>
                                )}
                                {group.kind === "custom" && (
                                  <Menu.Item onClick={() => removeTabFromGroup(key)}>
                                    Remove from group
                                  </Menu.Item>
                                )}
                                <Menu.Item onClick={() => closeTab(tab)}>Close session</Menu.Item>
                              </Menu.Popup>
                            </Menu.Positioner>
                          </Menu.Portal>
                        </Menu.Root>
                      )}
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
