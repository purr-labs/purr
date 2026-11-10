import {
  Fragment,
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArchiveX,
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronRight,
  CircleX,
  Ellipsis,
  GitBranch,
  GitMerge,
  Layers,
  Layers2,
} from "lucide-react";
import type {
  ChecksOverallState,
  PrActivityPayload,
  PrIdentity,
  PrRefPayload,
} from "@purr/api-types";
import { useQuery } from "@tanstack/react-query";

import { openPr } from "../actions.ts";
import { cx } from "../lib/cx.ts";
import { tabActivity, type DotKind } from "../lib/activity.ts";
import type { StatusMark } from "../lib/statusMark.ts";
import { sessionAriaLabel, sessionSince, unseenSessionCount } from "../lib/sessionRow.ts";
import { isTrackedActivity } from "../lib/tabCard.ts";
import { relativeTime } from "../lib/time.ts";
import { activityQuery } from "../queries/activity.ts";
import { useStripViewerLogin } from "../queries.ts";
import { groupTabs, TAB_GROUP_COLORS, type TabGroupColor } from "../lib/tabGroups.ts";
import { TAB_GROUP_COLOR_CONFIG } from "../lib/tabGroupColors.ts";
import {
  computeGroupStatusCounts,
  useGroupStatusChecks,
  useGroupStatusSessions,
  type GroupStatusCounts,
} from "../lib/groupStatus.ts";
import { useListDrag } from "../lib/useListDrag.ts";
import { Menu } from "../ui/Menu/Menu.tsx";
import { STATUS_MARK_ICON, StatusLineView } from "./statusIcons.tsx";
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
  const lastSeen = useUi((state) => state.lastSeen);
  const pr = useUi((state) => state.pr);
  const viewerLogin = useStripViewerLogin(tabs, pr ? prTabKey(pr) : null);
  // Read-only view of the activity poll the window already runs for every
  // open tab (the tab strip's own `useActivity`); `enabled: false` so this
  // list never starts a second poller, same as `SessionsMenu`.
  const activityQueryOpts = useMemo(() => ({ ...activityQuery(tabs), enabled: false }), [tabs]);
  const activity = useQuery(activityQueryOpts).data;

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

  const unseenCount = unseenSessionCount(tabs, activity, lastSeen, viewerLogin);

  return (
    <section className={cx("session-list", styles["list"])} aria-label="Open sessions">
      <div className={styles["head"]}>
        <h2 className={styles["heading"]}>
          Open sessions <span className={styles["count"]}>{tabs.length}</span>
        </h2>
        {unseenCount > 0 && (
          <span className={styles["summary"]}>
            <b>{unseenCount}</b> with new activity
          </span>
        )}
        <div className={styles["toolbar"]}>
          <button type="button" className={styles["action-btn"]} onClick={() => autoGroupNow()}>
            <Layers size={13} aria-hidden="true" />
            Auto-group now
          </button>
          <Menu.Root>
            <Menu.Trigger type="button" className={styles["action-btn"]}>
              <ArrowUpDown size={13} aria-hidden="true" />
              Sort by
              <ChevronDown size={12} aria-hidden="true" />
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
            <ArchiveX size={13} aria-hidden="true" />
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
                  Add to group
                  <ChevronDown size={12} aria-hidden="true" />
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
        <GroupEditor
          ariaLabel="Group selected sessions"
          name={groupName}
          color={groupColor}
          saveLabel="Save group"
          onNameChange={setGroupName}
          onColorChange={setGroupColor}
          onCancel={() => setGroupingOpen(false)}
          onSave={handleGroupSelected}
        />
      )}

      <div
        className={cx(
          "session-list-items",
          styles["items"],
          selectedKeys.size > 0 && styles["selecting"],
        )}
        role="list"
        ref={containerRef}
      >
        {groups.map((group) => {
          const counts = computeGroupStatusCounts(group.tabs, identities, checksMap, sessionsMap);
          const inGroup = group.kind === "custom" || group.kind === "stack";
          const railColor =
            group.kind === "custom"
              ? group.color
                ? TAB_GROUP_COLOR_CONFIG[group.color].dot
                : "var(--text-muted)"
              : "var(--purple)";

          return (
            <Fragment key={group.key}>
              {group.kind === "custom" && (
                <div
                  className={styles["group-header"]}
                  style={{ "--rail": railColor }}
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
                    {/* Every header leads with a mark in the same fixed slot
                     * (color dot, or a neutral one for a group with no color;
                     * the stack icon below), so all titles start at one x. */}
                    <span className={styles["group-mark"]} aria-hidden="true">
                      <span className={styles["group-color-dot"]} />
                    </span>
                    <span className={styles["group-title"]}>{group.name}</span>
                    <span className={styles["group-meta"]}>
                      {group.tabs.length === 1 ? "1 session" : `${group.tabs.length} sessions`}
                    </span>
                    <GroupStatusPills counts={counts} />
                    {group.branch && (
                      <span className={styles["group-pill"]}>
                        <GitBranch size={10} aria-hidden="true" /> {group.branch}
                      </span>
                    )}
                    {group.title && !group.branch && (
                      <span className={styles["group-pill"]}>{group.title}</span>
                    )}
                  </div>
                  <Menu.Root>
                    <Menu.Trigger
                      type="button"
                      className={styles["group-menu-btn"]}
                      aria-label={`Actions for ${group.name}`}
                    >
                      <Ellipsis size={14} aria-hidden="true" />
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

              {editingGroupId !== null && editingGroupId === group.id && (
                <GroupEditor
                  ariaLabel="Edit group"
                  name={editName}
                  color={editColor}
                  saveLabel="Save"
                  onNameChange={setEditName}
                  onColorChange={setEditColor}
                  onCancel={() => setEditingGroupId(null)}
                  onSave={() => {
                    if (group.id) renameTabGroup(group.id, editName, editColor);
                    setEditingGroupId(null);
                  }}
                />
              )}

              {group.kind === "stack" && group.stack && (
                <div
                  className={styles["group-header"]}
                  style={{ "--rail": railColor }}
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
                    <span className={styles["group-mark"]} aria-hidden="true">
                      <Layers2 size={13} className={styles["group-icon"]} />
                    </span>
                    <span className={styles["group-title"]}>Stack #{group.stack.number}</span>
                    <span className={styles["group-meta"]}>
                      {group.collapsed && group.tabs[0]
                        ? `${group.tabs[0].owner}/${group.tabs[0].repo} · `
                        : ""}
                      {group.tabs.length} of {group.stack.size} open · lands on{" "}
                      {group.stack.baseRefName}
                    </span>
                    <GroupStatusPills counts={counts} />
                  </div>
                  <Menu.Root>
                    <Menu.Trigger
                      type="button"
                      className={styles["group-menu-btn"]}
                      aria-label={`Actions for Stack #${group.stack.number}`}
                    >
                      <Ellipsis size={14} aria-hidden="true" />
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
                  const position = inGroup ? identity?.stack?.position : undefined;
                  const refText = formatRef(tab);
                  const payload = activity?.[key];
                  const mark = lastSeen[key];
                  const act = tabActivity(payload, mark, viewerLogin);
                  const since = sessionSince(payload, mark, viewerLogin);
                  const ariaLabel = sessionAriaLabel(tab, title, act);
                  const isSelected = selectedKeys.has(key);
                  const checks = isTrackedActivity(payload) ? payload?.checksOverall : undefined;
                  const state = rowState(identity, payload);
                  const availableGroups = tabGroups
                    ? tabGroups.filter((g) => !g.keys.includes(key))
                    : [];

                  return (
                    <div
                      key={key}
                      role="listitem"
                      className={cx(styles["row-wrapper"], inGroup && styles["member"])}
                      style={inGroup ? { "--rail": railColor } : undefined}
                      {...(isSelected ? { "data-selected": "" } : {})}
                      data-drag-item={key}
                      data-drag-kind="row"
                      data-drag-group={group.key}
                      data-drag-group-kind={group.kind}
                      {...(group.id ? { "data-drag-group-id": group.id } : {})}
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
                      <Tooltip
                        content={<SessionRowTip refText={refText} title={title} act={act} />}
                      >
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
                          <span
                            className={styles["unread"]}
                            {...(act.showDot ? { "data-unread": "" } : {})}
                            aria-hidden="true"
                          />
                          <span className={cx("session-list-row-ref", styles["ref"])}>
                            {tab.repo} #{tab.number}
                          </span>
                          <span className={styles["title"]}>
                            {position !== undefined && (
                              <span className={styles["layer"]} aria-label={`Layer ${position}`}>
                                {position}
                              </span>
                            )}
                            <span className={styles["title-text"]}>{title ?? refText}</span>
                            {state && (
                              <span className={styles["state"]} data-state={state}>
                                {state}
                              </span>
                            )}
                          </span>
                          <span className={styles["since"]} data-kind={since?.kind}>
                            {since && (
                              <>
                                <SinceIcon kind={since.kind} />
                                {since.text}
                                {since.more > 0 && (
                                  <span className={styles["since-more"]}>+{since.more}</span>
                                )}
                              </>
                            )}
                          </span>
                          <span className={styles["ci"]} data-ci={checks}>
                            <ChecksIcon state={checks} />
                          </span>
                          <span className={styles["updated"]}>
                            {identity?.updatedAt ? shortTime(identity.updatedAt) : ""}
                          </span>
                        </button>
                      </Tooltip>
                      {tabGroups !== undefined && (
                        <Menu.Root>
                          <Menu.Trigger
                            type="button"
                            className={styles["row-menu-btn"]}
                            aria-label={`Actions for #${tab.number}`}
                            onClick={(event) => event.stopPropagation()}
                          >
                            <Ellipsis size={14} aria-hidden="true" />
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

/* ------------------------------------------------------------ row pieces */

/** "merged" / "closed" / "draft", or null for an open, ready PR. The live
 * poll wins over the saved identity, since it is the newer of the two. */
const rowState = (
  identity: PrIdentity | undefined,
  payload: PrActivityPayload | undefined,
): "merged" | "closed" | "draft" | null => {
  const tracked = isTrackedActivity(payload) ? payload : undefined;
  const state = tracked?.prState ?? identity?.state;
  if (state === "MERGED") return "merged";
  if (state === "CLOSED") return "closed";
  return (tracked?.isDraft ?? identity?.isDraft) ? "draft" : null;
};

/** `relativeTime` without its " ago": the column header is the context. */
const shortTime = (iso: string): string => relativeTime(iso).replace(/ ago$/, "");

const CHECKS_LABEL: Record<ChecksOverallState, string> = {
  success: "Checks passing",
  failure: "Checks failing",
  running: "Checks running",
  none: "No checks",
};

const ChecksIcon = ({ state }: { state: ChecksOverallState | undefined }): ReactNode => {
  if (state === undefined || state === "none") return null;
  return (
    <span role="img" aria-label={CHECKS_LABEL[state]}>
      {STATUS_MARK_ICON[`checks_${state}`]}
    </span>
  );
};

/** The "since" line's icon: the shared status icon for the change it names
 * (`statusIcons.tsx`), so a state looks the same here as in the tab card. A
 * merge, close or draft flip has no shared status, so it gets its own. */
const STATE_CHANGE_ICON = <GitMerge size={12} className="inline-icon" aria-hidden="true" />;
const SINCE_MARK: Record<Exclude<DotKind, "state">, StatusMark> = {
  commits: "commits",
  approved: "approved",
  "changes-requested": "changes_requested",
  commented: "commented",
  "review-requested": "requested",
  "checks-failure": "checks_failure",
  "checks-success": "checks_success",
  activity: "updated",
};
const SinceIcon = ({ kind }: { kind: DotKind }): ReactNode =>
  kind === "state" ? STATE_CHANGE_ICON : STATUS_MARK_ICON[SINCE_MARK[kind]];

/** The row's tooltip: the full ref and title, then every unseen change the
 * "since" line summarised (the same lines the tab card lists). */
const SessionRowTip = ({
  refText,
  title,
  act,
}: {
  refText: string;
  title: string | undefined;
  act: ReturnType<typeof tabActivity>;
}): ReactNode => (
  <div className={styles["group-pill-list"]}>
    <strong>{refText}</strong>
    {title && <span>{title}</span>}
    {act.tooltipLines.map((line, index) => (
      // Unseen events, newest first, rebuilt on every render: the position
      // is the identity (two lines can share their text).
      // oxlint-disable-next-line no-array-index-key -- see above
      <span key={index}>
        <StatusLineView line={line} />
      </span>
    ))}
    {act.tooltipMore > 0 && <span>+{act.tooltipMore} more</span>}
  </div>
);

/** A group header's approved / failing / merged counts, each with the list
 * of PRs behind it in a tooltip. One component for custom and stack groups. */
const GroupStatusPills = ({ counts }: { counts: GroupStatusCounts }): ReactNode => (
  <>
    {counts.approved > 0 && (
      <Tooltip
        content={
          <div className={styles["group-pill-list"]}>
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
          <Check size={11} aria-label="Approved" role="img" />
          {counts.approved}
        </span>
      </Tooltip>
    )}
    {counts.failingItems.length > 0 && (
      <Tooltip
        content={
          <div className={styles["group-pill-list"]}>
            <strong>Failing Checks & Reviews</strong>
            {counts.failingItems.map((item) => (
              <div key={prTabKey(item.tab)}>
                <div>
                  <strong>{item.repo}</strong>
                  {item.branch ? ` (${item.branch})` : ""}
                </div>
                {item.failingChecks.length > 0 && (
                  <div className={styles["group-pill-failure"]}>
                    Checks: {item.failingChecks.join(", ")}
                  </div>
                )}
                {item.reviewDecision === "changes_requested" && (
                  <div className={styles["group-pill-failure"]}>Changes requested</div>
                )}
              </div>
            ))}
          </div>
        }
      >
        <span className={cx(styles["group-pill"], styles["group-pill-changes"])}>
          <CircleX size={11} aria-label="Failing" role="img" />
          {counts.failingItems.length}
        </span>
      </Tooltip>
    )}
    {counts.merged > 0 && (
      <Tooltip
        content={
          <div className={styles["group-pill-list"]}>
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
          <GitMerge size={11} aria-label="Merged" role="img" />
          {counts.merged}
        </span>
      </Tooltip>
    )}
  </>
);

/** The name + color form, shared by "Group selected" and "Rename & Color…". */
const GroupEditor = ({
  ariaLabel,
  name,
  color,
  saveLabel,
  onNameChange,
  onColorChange,
  onCancel,
  onSave,
}: {
  ariaLabel: string;
  name: string;
  color: TabGroupColor | undefined;
  saveLabel: string;
  onNameChange: (name: string) => void;
  onColorChange: (color: TabGroupColor) => void;
  onCancel: () => void;
  onSave: () => void;
}): ReactNode => (
  <div role="dialog" aria-label={ariaLabel} className={styles["editor"]}>
    <input
      {...NO_AUTOCORRECT}
      type="text"
      className={styles["editor-input"]}
      value={name}
      onChange={(e) => onNameChange(e.target.value)}
      placeholder="Group name"
      autoFocus
    />
    <div className={styles["editor-swatches"]}>
      {TAB_GROUP_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          className={styles["editor-swatch"]}
          style={{ "--swatch": TAB_GROUP_COLOR_CONFIG[c].dot }}
          aria-label={TAB_GROUP_COLOR_CONFIG[c].label}
          aria-pressed={color === c}
          onClick={() => onColorChange(c)}
        />
      ))}
    </div>
    <div className={styles["editor-actions"]}>
      <button type="button" className={styles["action-btn"]} onClick={onCancel}>
        Cancel
      </button>
      <button
        type="button"
        className={cx(styles["action-btn"], styles["action-btn-primary"])}
        onClick={onSave}
      >
        {saveLabel}
      </button>
    </div>
  </div>
);
