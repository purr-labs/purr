import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  CircleX,
  Ellipsis,
  GitBranch,
  GitCommit,
  GitMerge,
  MoreHorizontal,
  X,
} from "lucide-react";
import type { PrActivityPayload, PrRefPayload } from "@purr/api-types";
import { useQuery } from "@tanstack/react-query";

import { activateCommitTab, closeCommitSession, openPr } from "../actions.ts";
import { tabActivity, type LastSeenMark } from "../lib/activity.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { cx } from "../lib/cx.ts";
import { hasOtherOpenSurface } from "../ui/surface.ts";
import { Popover } from "../ui/Popover/Popover.tsx";
import { Menu } from "../ui/Menu/Menu.tsx";
import { samePrRef } from "../lib/hash.ts";
import {
  sessionAriaLabel,
  sessionLabel,
  sessionTitle,
  unseenSessionCount,
} from "../lib/sessionRow.ts";
import { isTrackedActivity } from "../lib/tabCard.ts";
import {
  groupTabs,
  TAB_GROUP_COLORS,
  type TabGroup,
  type TabGroupColor,
  type TabGroupRecord,
} from "../lib/tabGroups.ts";
import { TAB_GROUP_COLOR_CONFIG } from "../lib/tabGroupColors.ts";
import {
  computeGroupStatusCounts,
  useGroupStatusChecks,
  useGroupStatusSessions,
} from "../lib/groupStatus.ts";
import { activityQuery } from "../queries/activity.ts";
import { useStripViewerLogin } from "../queries.ts";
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
  openExclusiveModal,
  prTabKey,
  removeTabFromGroup,
  renameTabGroup,
  setSessionsMenuOpen,
  setStackGroupCollapsed,
  setTabGroupCollapsed,
  showLanding,
  sortTabs,
  stopFollowingBranch,
  stopFollowingTitle,
  useUi,
} from "../store.ts";
import { TabCard } from "./TabCard.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { useListDrag } from "../lib/useListDrag.ts";
import styles from "./SessionsMenu.module.css";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

const DEFAULT_HOVER_DELAY_MS = 400;

// Static icon elements, built once: the rows below render per session.
const ROW_MENU_ICON = <Ellipsis size={16} aria-hidden="true" />;
const CLOSE_ICON = <X size={16} aria-hidden="true" />;
const COMMIT_CLOSE_ICON = <X size={14} aria-hidden="true" />;
const MENU_CARET = <ChevronDown size={12} className="inline-icon" aria-hidden="true" />;
const APPROVED_ICON = <Check size={11} aria-hidden="true" />;
const FAILING_ICON = <CircleX size={11} aria-hidden="true" />;
const MERGED_ICON = <GitMerge size={11} aria-hidden="true" />;
const WARM_WINDOW_MS = 300;

export interface SessionsMenuActions {
  close: () => void;
}

export interface SessionsMenuProps {
  variant: "capsule" | "browse";
  onOpen?: () => void;
  actionsRef?: RefObject<SessionsMenuActions | null>;
}

const useWarmHoverDelay = (): {
  hoverDelayMs: number;
  onCardOpenChange: (key: string, open: boolean) => void;
} => {
  const [hoverDelayMs, setHoverDelayMs] = useState(DEFAULT_HOVER_DELAY_MS);
  const openCards = useRef<Set<string>>(new Set());
  const cooldown = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleCooldown = (): void => {
    if (cooldown.current) clearTimeout(cooldown.current);
    cooldown.current = setTimeout(() => setHoverDelayMs(DEFAULT_HOVER_DELAY_MS), WARM_WINDOW_MS);
  };

  const onCardOpenChange = useCallback((key: string, open: boolean): void => {
    if (cooldown.current) {
      clearTimeout(cooldown.current);
      cooldown.current = null;
    }
    if (open) {
      openCards.current.add(key);
      setHoverDelayMs(0);
      return;
    }
    openCards.current.delete(key);
    if (openCards.current.size > 0) return;
    scheduleCooldown();
  }, []);

  useEffect(
    () => () => {
      if (cooldown.current) clearTimeout(cooldown.current);
    },
    [],
  );

  return { hoverDelayMs, onCardOpenChange };
};

interface SessionRowItemProps {
  tab: PrRefPayload;
  /** The row's DISPLAY index — its offset in the flattened, grouped row
   * list the menu renders, which is what every drag/keyboard/focus index in
   * this component speaks. */
  index: number;
  active: boolean;
  payload: PrActivityPayload | undefined;
  mark: LastSeenMark | undefined;
  viewerLogin: string | null | undefined;
  identityTitle: string | undefined;
  /** The stack position prefix ("23") when this row is a stack-group
   * member, else undefined — plain singleton tabs render unprefixed. */
  positionLabel?: string;
  indented?: boolean;
  tabGroups?: readonly TabGroupRecord[];
  isInCustomGroup?: boolean;
  hoverDelayMs: number;
  group: TabGroup;
  onCardOpenChange: (key: string, open: boolean) => void;
  onStartDrag: (
    event: ReactPointerEvent<HTMLElement>,
    options: { draggedKey: string; isGroup: boolean; group: TabGroup },
  ) => void;
  onActivate: (tab: PrRefPayload) => void;
  onClose: (tab: PrRefPayload, keyboard: boolean, index: number) => void;
  popupRef?: RefObject<HTMLElement | null>;
}

const SessionRowItem = memo(
  ({
    tab,
    index,
    active,
    payload,
    mark,
    viewerLogin,
    identityTitle,
    positionLabel,
    indented,
    tabGroups,
    isInCustomGroup,
    hoverDelayMs,
    group,
    onCardOpenChange,
    onStartDrag,
    onActivate,
    onClose,
    popupRef,
  }: SessionRowItemProps): ReactNode => {
    const key = prTabKey(tab);
    const act = tabActivity(payload, mark, viewerLogin);
    const { kind, unseenCount } = act;
    const tabTitle = (isTrackedActivity(payload) ? payload?.title : undefined) ?? identityTitle;
    const ariaLabel = sessionAriaLabel(tab, tabTitle, act);
    const refLabel =
      positionLabel !== undefined ? `${positionLabel} · ${sessionLabel(tab)}` : sessionLabel(tab);

    const availableGroups = tabGroups ? tabGroups.filter((g) => !g.keys.includes(key)) : [];

    return (
      <li
        className={cx(
          styles["sessions-row"],
          active && styles["active"],
          indented && styles["stack-group-member"],
        )}
        data-session-key={key}
        data-drag-item={key}
        data-drag-kind="row"
        data-drag-group={group.key}
        data-drag-group-kind={group.kind}
        {...(group.id ? { "data-drag-group-id": group.id } : {})}
        onDragStart={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('[data-sessions-part="close"]')
          ) {
            return;
          }
          onStartDrag(event, { draggedKey: key, isGroup: false, group });
        }}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault();
            onClose(tab, false, index);
          }
        }}
      >
        <Tooltip
          content={
            <TabCard
              tab={tab}
              activity={payload}
              mark={mark}
              viewerLogin={viewerLogin ?? null}
              active={active}
            />
          }
          width="wide"
          layer="popover"
          hoverDelayMs={hoverDelayMs}
          placement="beside"
          besideOf={popupRef}
          onOpenChange={(open) => onCardOpenChange(key, open)}
        >
          <button
            type="button"
            className={styles["sessions-row-main"]}
            data-sessions-part="row-main"
            aria-current={active ? "true" : undefined}
            aria-label={ariaLabel}
            onDragStart={(event) => event.preventDefault()}
            onClick={() => onActivate(tab)}
          >
            {kind && <span className={`pr-tab-dot pr-tab-dot-${kind}`} aria-hidden="true" />}
            <span className={cx(styles["sessions-row-ref"], "pr-tab-ref")}>{refLabel}</span>
            {tabTitle && <span className={styles["sessions-row-title"]}>{tabTitle}</span>}
            {unseenCount > 0 && (
              <span className={styles["sessions-row-news"]}>{unseenCount} new</span>
            )}
          </button>
        </Tooltip>
        {tabGroups !== undefined && (
          <Menu.Root>
            <Menu.Trigger
              type="button"
              className={styles["sessions-row-menu-btn"]}
              aria-label={`Actions for ${sessionTitle(tab)}`}
              onClick={(event) => event.stopPropagation()}
            >
              {ROW_MENU_ICON}
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                <Menu.Popup tone="pop">
                  {availableGroups.length > 0 && (
                    <>
                      <Menu.Group>
                        <Menu.GroupLabel>Add to group</Menu.GroupLabel>
                        {availableGroups.map((g) => (
                          <Menu.Item key={g.id} onClick={() => addTabsToGroup(g.id, [key])}>
                            {g.name}
                          </Menu.Item>
                        ))}
                      </Menu.Group>
                      <Menu.Separator />
                    </>
                  )}
                  {isInCustomGroup && (
                    <Menu.Item onClick={() => removeTabFromGroup(key)}>Remove from group</Menu.Item>
                  )}
                  <Menu.Item onClick={() => createTabGroup([key], tabTitle ?? sessionTitle(tab))}>
                    New group with this tab
                  </Menu.Item>
                  <Menu.Separator />
                  <Menu.Item onClick={() => onClose(tab, false, index)}>Close</Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        )}
        <Tooltip
          content={`Close ${sessionTitle(tab)}`}
          layer="popover"
          placement="beside"
          besideOf={popupRef}
        >
          <button
            type="button"
            className={styles["sessions-row-close"]}
            data-sessions-part="close"
            aria-label={`Close ${sessionTitle(tab)}`}
            onClick={(event) => {
              event.stopPropagation();
              onClose(tab, event.detail === 0, index);
            }}
          >
            {CLOSE_ICON}
          </button>
        </Tooltip>
      </li>
    );
  },
);
SessionRowItem.displayName = "SessionRowItem";

interface EditGroupDialogProps {
  group: TabGroup;
  open: boolean;
  onClose: () => void;
}

const EditGroupDialog = ({ group, open, onClose }: EditGroupDialogProps): ReactNode => {
  const [name, setName] = useState(group.name ?? "");
  const [color, setColor] = useState<TabGroupColor | undefined>(group.color);

  useEffect(() => {
    setName(group.name ?? "");
    setColor(group.color);
  }, [group, open]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-label="Edit group"
      style={{
        padding: "8px 10px",
        margin: "4px 8px",
        background: "var(--bg-raised)",
        border: "1px solid var(--border)",
        borderRadius: "var(--r-md)",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <input
        {...NO_AUTOCORRECT}
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Group name"
        autoFocus
        style={{
          padding: "4px 8px",
          fontSize: "12px",
          borderRadius: "var(--r-sm)",
          border: "1px solid var(--border)",
          background: "var(--bg)",
          color: "var(--text)",
          width: "100%",
          boxSizing: "border-box",
        }}
      />
      <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
        {TAB_GROUP_COLORS.map((c) => {
          const isSelected = color === c;
          return (
            <button
              key={c}
              type="button"
              aria-label={TAB_GROUP_COLOR_CONFIG[c].label}
              aria-pressed={isSelected}
              onClick={() => setColor(c)}
              style={{
                width: "18px",
                height: "18px",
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
      <div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
        <button
          type="button"
          onClick={onClose}
          style={{
            padding: "2px 8px",
            fontSize: "11px",
            borderRadius: "var(--r-sm)",
            border: "1px solid var(--border)",
            background: "transparent",
            color: "var(--text-muted)",
            cursor: "pointer",
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => {
            if (group.id) {
              renameTabGroup(group.id, name, color);
            }
            onClose();
          }}
          style={{
            padding: "2px 8px",
            fontSize: "11px",
            borderRadius: "var(--r-sm)",
            border: "none",
            background: "var(--accent)",
            color: "var(--accent-fg)",
            cursor: "pointer",
          }}
        >
          Save
        </button>
      </div>
    </div>
  );
};

const handleBrowseAll = (): void => {
  setSessionsMenuOpen(false);
  showLanding();
};

const resolveFinalFocus = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-focus-fallback="sessions-trigger"]');

export const SessionsMenu = ({ variant, onOpen, actionsRef }: SessionsMenuProps): ReactNode => {
  const open = useUi((state) => state.sessionsMenuOpen);
  const tabs = useUi((state) => state.tabs);
  const pr = useUi((state) => state.pr);
  const commitTabs = useUi((state) => state.commitTabs);
  const activeCommit = useUi((state) => state.activeCommit);
  const lastSeen = useUi((state) => state.lastSeen);
  const identities = useUi((state) => state.identities);

  const tabGroups = useUi((state) => state.tabGroups);
  const collapsedStackKeys = useUi((state) => state.collapsedStackKeys);
  const activeKey = pr ? prTabKey(pr) : null;
  const viewerLogin = useStripViewerLogin(tabs, activeKey);
  const activityQueryOpts = useMemo(() => ({ ...activityQuery(tabs), enabled: false }), [tabs]);
  const activityQueryRes = useQuery(activityQueryOpts);
  const activity = activityQueryRes.data;
  const checksMap = useGroupStatusChecks(tabs);
  const sessionsMap = useGroupStatusSessions(tabs);

  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);

  const groups = useMemo(
    () => groupTabs(tabs, identities, tabGroups, collapsedStackKeys),
    [tabs, identities, tabGroups, collapsedStackKeys],
  );

  // The rows the menu actually renders, flattened out of uncollapsed `groups` — stack
  // members sit next to each other here even when `tabs[]` interleaves them
  // with other sessions. Reordering is a DISPLAY-space gesture (that is what
  // the user sees and what `dropIndexAt` measures), so `from`/`to`/drop
  // highlighting/focus-after-close are all indices into THIS array;
  // `commitDisplayMove` is the single place that translates back into a
  // `tabs[]` operation. `tabs[]` itself is never rewritten to display order.
  const displayTabs = useMemo(
    () => groups.flatMap((group) => (group.collapsed ? [] : group.tabs)),
    [groups],
  );

  const { hoverDelayMs, onCardOpenChange } = useWarmHoverDelay();

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  useEffect(() => {
    if (actionsRef) {
      actionsRef.current = {
        close: () => setSessionsMenuOpen(false),
      };
    }
  }, [actionsRef]);

  const unseenCount = unseenSessionCount(tabs, activity, lastSeen, viewerLogin);
  const triggerAriaLabel =
    unseenCount > 0
      ? `Open pull requests: ${tabs.length} open, ${unseenCount} with new activity`
      : `Open pull requests: ${tabs.length} open`;

  // Focus and announcement bookkeeping
  const refocusKeyRef = useRef<string | null>(null);
  const focusIndexAfterCloseRef = useRef<number | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [announceTick, setAnnounceTick] = useState(0);
  const pendingAnnouncementRef = useRef<string | null>(null);

  /** `to` is a DISPLAY position — the row number the user can count on
   * screen — not an index into `tabs[]`. */
  const announceMove = useCallback((ref: PrRefPayload, to: number, total: number): void => {
    pendingAnnouncementRef.current = `${sessionTitle(ref)} moved to position ${to + 1} of ${total}`;
    setAnnouncement("");
    setAnnounceTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    const text = pendingAnnouncementRef.current;
    if (text === null) return;
    pendingAnnouncementRef.current = null;
    setAnnouncement(text);
  }, [announceTick]);

  /**
   * The ONLY display-space → store-space translation in this component.
   * `keys` is the block being moved (one tab, or every member of a stack
   * group) and `at` is where its first row lands in the display list once
   * the block itself is taken out of it.
   *
   * `moveTabs` wants a `tabs[]` index, and `tabs[]` need not agree with the
   * display order at all (a stack group can be scattered across it). What
   * decides display order is `groupTabs`' anchor rule — a group renders at
   * the FIRST `tabs[]` index any of its members occupies. So the block is
   * spliced in just before the first store slot held by any tab that must
   * end up after it: that puts the block's anchor below every trailing
   * group's anchor and above every leading one, which is exactly the
   * display order we just computed.
   */
  const commitDisplayMove = useCallback(
    (keys: readonly string[], at: number, moved: PrRefPayload | undefined): void => {
      const keySet = new Set(keys);
      const blockAt = displayTabs.findIndex((tab) => keySet.has(prTabKey(tab)));
      if (blockAt === -1) return;
      const remainingDisplay = displayTabs.filter((tab) => !keySet.has(prTabKey(tab)));
      const clamped = Math.max(0, Math.min(at, remainingDisplay.length));
      // The block already starts there — nothing to do, and nothing to say.
      if (clamped === blockAt) return;
      const trailing = new Set(remainingDisplay.slice(clamped).map(prTabKey));
      const remainingStore = tabs.filter((tab) => !keySet.has(prTabKey(tab)));
      const firstTrailing = remainingStore.findIndex((tab) => trailing.has(prTabKey(tab)));
      moveTabs(keys, firstTrailing === -1 ? remainingStore.length : firstTrailing);
      if (moved) {
        const offset = Math.max(0, keys.indexOf(prTabKey(moved)));
        announceMove(moved, clamped + offset, displayTabs.length);
      }
    },
    [announceMove, displayTabs, tabs],
  );

  const refocusHeaderKeyRef = useRef<string | null>(null);

  // Focus restore after move or close
  useEffect(() => {
    if (!open || !popupRef.current) return;
    if (refocusHeaderKeyRef.current) {
      const headerKey = refocusHeaderKeyRef.current;
      refocusHeaderKeyRef.current = null;
      const headerEl = popupRef.current.querySelector<HTMLElement>(
        `[data-group-header-key="${headerKey}"], [data-group-header-id="${headerKey}"], [data-stack-group-key="${headerKey}"]`,
      );
      headerEl?.focus();
      return;
    }
    if (refocusKeyRef.current) {
      const key = refocusKeyRef.current;
      refocusKeyRef.current = null;
      const row = popupRef.current.querySelector<HTMLElement>(`[data-session-key="${key}"]`);
      row?.querySelector<HTMLElement>('[data-sessions-part="row-main"]')?.focus();
      return;
    }
    if (focusIndexAfterCloseRef.current !== null) {
      const index = focusIndexAfterCloseRef.current;
      focusIndexAfterCloseRef.current = null;
      const mains = Array.from(
        popupRef.current.querySelectorAll<HTMLElement>('[data-sessions-part="row-main"]'),
      );
      if (mains.length === 0) {
        // Fallback to first footer button if all rows were closed
        popupRef.current.querySelector<HTMLElement>('[data-sessions-part="foot"]')?.focus();
        return;
      }
      const targetIndex = Math.min(index, mains.length - 1);
      mains[targetIndex]?.focus();
    }
  }, [tabs, open]);

  const { startDrag, isClickSuppressed } = useListDrag({
    containerRef: listRef,
    groups,
    tabs,
    dropBeforeClass: styles["drop-before"] ?? "drop-before",
    dropAfterClass: styles["drop-after"] ?? "drop-after",
    draggingClass: styles["dragging"] ?? "dragging",
    onAnnounceMove: (draggedKey, toDisplayIndex, total) => {
      const moved = tabs.find((t) => prTabKey(t) === draggedKey);
      if (moved) announceMove(moved, toDisplayIndex, total);
    },
    onRestoreFocus: (key, isGroup) => {
      if (isGroup) refocusHeaderKeyRef.current = key;
      else refocusKeyRef.current = key;
    },
  });

  const handleGroupHeaderKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>, groupKey: string, isCollapsed?: boolean): void => {
      if (
        event.altKey &&
        event.shiftKey &&
        (event.key === "ArrowUp" || event.key === "ArrowDown")
      ) {
        event.preventDefault();
        event.stopPropagation();
        refocusHeaderKeyRef.current = groupKey;
        moveGroup(groupKey, event.key === "ArrowDown" ? "down" : "up");
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        const customGroup = tabGroups?.find((g) => g.id === groupKey || g.name === groupKey);
        if (customGroup) {
          setTabGroupCollapsed(customGroup.id, !customGroup.collapsed);
        } else {
          setStackGroupCollapsed(groupKey, !isCollapsed);
        }
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        if (isCollapsed) {
          const customGroup = tabGroups?.find((g) => g.id === groupKey || g.name === groupKey);
          if (customGroup) {
            setTabGroupCollapsed(customGroup.id, false);
          } else {
            setStackGroupCollapsed(groupKey, false);
          }
        } else {
          const popup = popupRef.current;
          const group = groups.find((g) => g.key === groupKey || (g.id && g.id === groupKey));
          const firstTab = group?.tabs[0];
          if (firstTab && popup) {
            const firstKey = prTabKey(firstTab);
            const row = popup.querySelector<HTMLElement>(`[data-session-key="${firstKey}"]`);
            row?.querySelector<HTMLElement>('[data-sessions-part="row-main"]')?.focus();
          }
        }
        return;
      }
      if (event.key === "ArrowLeft" && !isCollapsed) {
        event.preventDefault();
        event.stopPropagation();
        const customGroup = tabGroups?.find((g) => g.id === groupKey || g.name === groupKey);
        if (customGroup) {
          setTabGroupCollapsed(customGroup.id, true);
        } else {
          setStackGroupCollapsed(groupKey, true);
        }
        return;
      }
    },
    [groups, tabGroups],
  );

  // Activation & Close handlers
  const onActivate = useCallback(
    (tab: PrRefPayload): void => {
      if (isClickSuppressed(prTabKey(tab))) return;
      openPr(tab, useUi.getState().identities[prTabKey(tab)]);
      setSessionsMenuOpen(false);
    },
    [isClickSuppressed],
  );

  const onClose = useCallback((tab: PrRefPayload, keyboard: boolean, index: number): void => {
    if (keyboard) {
      focusIndexAfterCloseRef.current = index;
    }
    closeTab(tab);
  }, []);

  const handleFindPr = (): void => {
    triggerRef.current?.focus();
    setSessionsMenuOpen(false);
    openExclusiveModal("selector");
  };

  // Keyboard navigation inside popover
  const onPopupKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape") {
      if (hasOtherOpenSurface(popupRef.current)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setSessionsMenuOpen(false);
      return;
    }

    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const isAltShift = event.altKey && event.shiftKey;
      if (isAltShift) {
        event.preventDefault();
        event.stopPropagation();
        const focusedEl = document.activeElement;
        const rowEl = focusedEl?.closest<HTMLElement>("[data-session-key]");
        if (!rowEl) return;
        const key = rowEl.dataset.sessionKey;
        if (key === undefined) return;

        if (event.key === "ArrowLeft") {
          // ⌥⇧←: Remove from group
          removeTabFromGroup(key);
          refocusKeyRef.current = key;
          return;
        }

        if (event.key === "ArrowRight") {
          // ⌥⇧→: Join group above
          const groupIdx = groups.findIndex((g) => g.tabs.some((t) => prTabKey(t) === key));
          if (groupIdx > 0) {
            const aboveGroup = groups[groupIdx - 1];
            if (aboveGroup && aboveGroup.kind === "custom" && aboveGroup.id) {
              addTabsToGroup(aboveGroup.id, [key]);
              refocusKeyRef.current = key;
            } else if (aboveGroup) {
              const newKeys = [...aboveGroup.tabs.map(prTabKey), key];
              createTabGroup(newKeys, "New group");
              refocusKeyRef.current = key;
            }
          }
          return;
        }
      } else if (event.key === "ArrowLeft") {
        const current = document.activeElement;
        const rowEl = current?.closest<HTMLElement>("[data-session-key]");
        if (rowEl) {
          const key = rowEl.dataset.sessionKey;
          if (key !== undefined) {
            const group = groups.find((g) => g.tabs.some((t) => prTabKey(t) === key));
            if (group && (group.kind === "custom" || group.stack !== undefined)) {
              event.preventDefault();
              event.stopPropagation();
              const popup = popupRef.current;
              const headerEl = popup?.querySelector<HTMLElement>(
                `[data-group-header-key="${group.key}"], [data-group-header-id="${group.id ?? group.key}"], [data-stack-group-key="${group.key}"]`,
              );
              headerEl?.focus();
              return;
            }
          }
        }
      }
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const isAltShift = event.altKey && event.shiftKey;
      if (isAltShift) {
        // ⌥⇧↑ / ⌥⇧↓: Chord reorder
        event.preventDefault();
        event.stopPropagation();
        const focusedEl = document.activeElement;
        const groupHeaderEl = focusedEl?.closest<HTMLElement>(
          "[data-group-header-id], [data-group-header-key], [data-stack-group-key]",
        );
        if (groupHeaderEl) {
          const targetKey =
            groupHeaderEl.dataset.groupHeaderKey ??
            groupHeaderEl.dataset.groupHeaderId ??
            groupHeaderEl.dataset.stackGroupKey;
          if (targetKey) {
            refocusHeaderKeyRef.current = targetKey;
            moveGroup(targetKey, event.key === "ArrowDown" ? "down" : "up");
            return;
          }
        }
        const rowEl = focusedEl?.closest<HTMLElement>("[data-session-key]");
        if (!rowEl) return;
        const key = rowEl.dataset.sessionKey;
        if (key === undefined) return;
        const index = displayTabs.findIndex((t) => prTabKey(t) === key);
        if (index === -1) return;
        const delta = event.key === "ArrowDown" ? 1 : -1;

        // A row that belongs to a multi-member group (custom or stack) never moves on
        // its own — the whole group steps past the whole neighbouring group
        // (design §4.2: a stack/group is one block in the strip), so the chord
        // reorders GROUPS, not rows, whenever the focus sits inside one.
        const group = groups.find((g) => g.tabs.some((t) => prTabKey(t) === key));
        if ((group?.kind === "custom" || group?.stack !== undefined) && group.tabs.length > 1) {
          const neighbour = groups[groups.indexOf(group) + delta];
          if (!neighbour) return;
          const keys = group.tabs.map(prTabKey);
          const keySet = new Set(keys);
          const anchor =
            delta === 1 ? neighbour.tabs[neighbour.tabs.length - 1] : neighbour.tabs[0];
          if (!anchor) return;
          const anchorKey = prTabKey(anchor);
          const anchorAt = displayTabs
            .filter((t) => !keySet.has(prTabKey(t)))
            .findIndex((t) => prTabKey(t) === anchorKey);
          if (anchorAt === -1) return;
          refocusKeyRef.current = key;
          commitDisplayMove(keys, delta === 1 ? anchorAt + 1 : anchorAt, displayTabs[index]);
          return;
        }

        const target = index + delta;
        if (target < 0 || target >= displayTabs.length) return;
        const targetKey = prTabKey(displayTabs[target]!);
        const targetAt = displayTabs
          .filter((t) => prTabKey(t) !== key)
          .findIndex((t) => prTabKey(t) === targetKey);
        if (targetAt === -1) return;
        refocusKeyRef.current = key;
        commitDisplayMove([key], delta === 1 ? targetAt + 1 : targetAt, displayTabs[index]);
        return;
      }

      // Plain ↑ / ↓: focus walk
      event.preventDefault();
      const popup = popupRef.current;
      if (!popup) return;
      const focusables = Array.from(
        popup.querySelectorAll<HTMLElement>(
          '[data-sessions-part="group-header"], [data-sessions-part="row-main"], [data-sessions-part="foot"]',
        ),
      );
      if (focusables.length === 0) return;
      const current = document.activeElement;
      const currentEl = current instanceof HTMLElement ? current : null;
      let currentIndex = currentEl ? focusables.indexOf(currentEl) : -1;
      if (currentIndex === -1 && currentEl) {
        const header = currentEl.closest<HTMLElement>('[data-sessions-part="group-header"]');
        if (header) {
          currentIndex = focusables.indexOf(header);
        } else {
          const row = currentEl.closest("[data-session-key]");
          if (row) {
            currentIndex = focusables.findIndex((el) => el.closest("[data-session-key]") === row);
          }
        }
      }
      if (currentIndex === -1) {
        currentIndex = 0;
      }
      const nextIndex =
        event.key === "ArrowDown"
          ? (currentIndex + 1) % focusables.length
          : (currentIndex - 1 + focusables.length) % focusables.length;
      focusables[nextIndex]?.focus();
      focusables[nextIndex]?.scrollIntoView?.({ block: "nearest" });
    }
  };

  // Dismiss stack and OpenChange guards
  useEffect(() => {
    if (!open) return undefined;
    return pushDismissible(() => setSessionsMenuOpen(false));
  }, [open]);

  const onPopoverOpenChange = (nextOpen: boolean): void => {
    if (nextOpen) {
      onOpen?.();
    }
    setSessionsMenuOpen(nextOpen);
  };

  const resolveInitialFocus = (): HTMLElement | null => {
    if (popupRef.current) {
      const active = popupRef.current.querySelector<HTMLElement>(
        '[data-sessions-part="row-main"][aria-current="true"]',
      );
      if (active) return active;
      const first = popupRef.current.querySelector<HTMLElement>(
        '[data-sessions-part="row-main"], [data-sessions-part="group-header"]',
      );
      if (first) return first;
      const foot = popupRef.current.querySelector<HTMLElement>('[data-sessions-part="foot"]');
      if (foot) return foot;
    }
    return null;
  };

  return (
    <Popover.Root open={open} onOpenChange={onPopoverOpenChange} guardNested modal={false}>
      <Tooltip content="Open pull requests (t)" suppressed={open}>
        {variant === "capsule" ? (
          <Popover.Trigger
            ref={triggerRef}
            type="button"
            className={cx(
              "btn btn-icon-btn tb-btn tb-sessions-trigger",
              styles["tb-sessions-trigger"],
            )}
            data-focus-fallback="sessions-trigger"
            aria-label={triggerAriaLabel}
          >
            <ChevronsUpDown size={14} aria-hidden="true" className="btn-icon" />
            {unseenCount > 0 && (
              <span className={cx("pill", styles["pill"])} aria-hidden="true">
                {unseenCount}
              </span>
            )}
          </Popover.Trigger>
        ) : (
          <Popover.Trigger
            ref={triggerRef}
            type="button"
            className={cx(
              "btn tb-btn tb-sessions-trigger tb-sessions-trigger-browse",
              styles["tb-sessions-trigger"],
              styles["tb-sessions-trigger-browse"],
            )}
            data-focus-fallback="sessions-trigger"
            aria-label={triggerAriaLabel}
          >
            <span>Sessions {MENU_CARET}</span>
            {unseenCount > 0 && (
              <span className={cx("pill", styles["pill"])} aria-hidden="true">
                {unseenCount}
              </span>
            )}
          </Popover.Trigger>
        )}
      </Tooltip>
      {open && (
        <Popover.Portal>
          <Popover.Positioner
            anchor={triggerRef}
            side="bottom"
            align="end"
            sideOffset={6}
            collisionPadding={8}
          >
            <Popover.Popup
              ref={popupRef}
              role="dialog"
              data-surface="popover"
              aria-label="Open pull requests"
              className={styles["sessions-popover"]}
              initialFocus={resolveInitialFocus}
              finalFocus={resolveFinalFocus}
              onKeyDown={onPopupKeyDown}
            >
              <div role="status" aria-live="polite" className="visually-hidden">
                {announcement}
              </div>
              <ul className={styles["sessions-list"]} ref={listRef} role="list">
                {groups.map((group) => (
                  <Fragment key={group.key}>
                    {group.kind === "custom" && (
                      <li
                        className={styles["tab-group-header"]}
                        tabIndex={0}
                        data-sessions-part="group-header"
                        data-group-header-id={group.id}
                        data-group-header-key={group.key}
                        data-drag-item={group.id ?? group.key}
                        data-drag-kind="header"
                        data-drag-group={group.key}
                        data-drag-group-kind={group.kind}
                        {...(group.id ? { "data-drag-group-id": group.id } : {})}
                        data-testid={`group-header-${group.id}`}
                        onPointerDown={(e) => {
                          if (e.target instanceof Element && e.target.closest("button, a, input"))
                            return;
                          startDrag(e, {
                            draggedKey: group.id ?? group.key,
                            isGroup: true,
                            group,
                          });
                        }}
                        onKeyDown={(e) =>
                          handleGroupHeaderKeyDown(e, group.id ?? group.key, group.collapsed)
                        }
                      >
                        <div className={styles["tab-group-header-left"]}>
                          <button
                            type="button"
                            className={styles["group-collapse-btn"]}
                            aria-label={
                              group.collapsed ? `Expand ${group.name}` : `Collapse ${group.name}`
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              if (group.id) setTabGroupCollapsed(group.id, !group.collapsed);
                            }}
                          >
                            {group.collapsed ? (
                              <ChevronRight size={14} />
                            ) : (
                              <ChevronDown size={14} />
                            )}
                          </button>
                          {group.color && (
                            <span
                              className={styles["group-color-dot"]}
                              style={{
                                backgroundColor: TAB_GROUP_COLOR_CONFIG[group.color].dot,
                              }}
                              aria-hidden="true"
                            />
                          )}
                          <span className={styles["group-title"]}>{group.name}</span>
                          <span className={styles["group-count"]}>({group.tabs.length})</span>
                          {(() => {
                            const unseenTotal = group.tabs.reduce((acc, tab) => {
                              const act = tabActivity(
                                activity?.[prTabKey(tab)],
                                lastSeen[prTabKey(tab)],
                                viewerLogin,
                              );
                              return acc + act.unseenCount;
                            }, 0);
                            return unseenTotal > 0 ? (
                              <span className={styles["group-news"]}>{unseenTotal} new</span>
                            ) : null;
                          })()}
                          {(() => {
                            const counts = computeGroupStatusCounts(
                              group.tabs,
                              identities,
                              checksMap,
                              sessionsMap,
                              activity,
                            );
                            return (
                              <>
                                {counts.approved > 0 && (
                                  <Tooltip
                                    content={
                                      <div className={styles["group-status-popover"]}>
                                        <div className={styles["group-status-title"]}>
                                          Approved PRs
                                        </div>
                                        <ul className={styles["group-status-list"]}>
                                          {counts.approvedItems.map((item) => (
                                            <li key={prTabKey(item.tab)}>
                                              <strong>{item.repo}</strong>
                                              {item.branch ? ` (${item.branch})` : ""}
                                            </li>
                                          ))}
                                        </ul>
                                      </div>
                                    }
                                  >
                                    <span
                                      className={cx(
                                        styles["group-pill"],
                                        styles["group-pill-approved"],
                                      )}
                                    >
                                      {APPROVED_ICON}
                                      {counts.approved}
                                      <span className="visually-hidden"> approved</span>
                                    </span>
                                  </Tooltip>
                                )}
                                {counts.failingItems.length > 0 && (
                                  <Tooltip
                                    content={
                                      <div className={styles["group-status-popover"]}>
                                        <div className={styles["group-status-title"]}>
                                          Failing Checks & Reviews
                                        </div>
                                        <ul className={styles["group-status-list"]}>
                                          {counts.failingItems.map((item) => (
                                            <li key={prTabKey(item.tab)}>
                                              <div>
                                                <strong>{item.repo}</strong>
                                                {item.branch ? ` (${item.branch})` : ""}
                                              </div>
                                              {item.failingChecks.length > 0 && (
                                                <div className={styles["group-status-detail"]}>
                                                  Checks: {item.failingChecks.join(", ")}
                                                </div>
                                              )}
                                              {item.reviewDecision === "changes_requested" && (
                                                <div className={styles["group-status-detail"]}>
                                                  Changes requested
                                                </div>
                                              )}
                                            </li>
                                          ))}
                                        </ul>
                                      </div>
                                    }
                                  >
                                    <span
                                      className={cx(
                                        styles["group-pill"],
                                        styles["group-pill-changes"],
                                      )}
                                    >
                                      {FAILING_ICON}
                                      {counts.failingItems.length}
                                      <span className="visually-hidden"> failing</span>
                                    </span>
                                  </Tooltip>
                                )}
                                {counts.merged > 0 && (
                                  <Tooltip
                                    content={
                                      <div className={styles["group-status-popover"]}>
                                        <div className={styles["group-status-title"]}>
                                          Merged PRs
                                        </div>
                                        <ul className={styles["group-status-list"]}>
                                          {counts.mergedItems.map((item) => (
                                            <li key={prTabKey(item.tab)}>
                                              <strong>{item.repo}</strong>
                                              {item.branch ? ` (${item.branch})` : ""}
                                            </li>
                                          ))}
                                        </ul>
                                      </div>
                                    }
                                  >
                                    <span
                                      className={cx(
                                        styles["group-pill"],
                                        styles["group-pill-merged"],
                                      )}
                                    >
                                      {MERGED_ICON}
                                      {counts.merged}
                                      <span className="visually-hidden"> merged</span>
                                    </span>
                                  </Tooltip>
                                )}
                              </>
                            );
                          })()}
                          {group.branch && (
                            <span className={cx(styles["group-pill"], styles["group-pill-branch"])}>
                              <GitBranch size={11} style={{ flexShrink: 0 }} />
                              <span>{group.branch}</span>
                            </span>
                          )}
                          {group.title && !group.branch && (
                            <span className={cx(styles["group-pill"], styles["group-pill-branch"])}>
                              <span>{group.title}</span>
                            </span>
                          )}
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                          <Menu.Root>
                            <Menu.Trigger
                              type="button"
                              className={styles["group-actions-btn"]}
                              aria-label={`Actions for group ${group.name}`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <MoreHorizontal size={14} />
                            </Menu.Trigger>
                            <Menu.Portal>
                              <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                                <Menu.Popup tone="pop">
                                  <Menu.Item onClick={() => setEditingGroupId(group.id ?? null)}>
                                    Rename & Color…
                                  </Menu.Item>
                                  <Menu.Item
                                    onClick={() => {
                                      const currentActiveInGroup = group.tabs.findIndex((t) =>
                                        samePrRef(t, pr),
                                      );
                                      const nextTab =
                                        group.tabs[(currentActiveInGroup + 1) % group.tabs.length]!;
                                      onActivate(nextTab);
                                    }}
                                  >
                                    Next in group
                                  </Menu.Item>
                                  <Menu.Item onClick={() => group.id && moveGroup(group.id, "up")}>
                                    Move group up
                                  </Menu.Item>
                                  <Menu.Item
                                    onClick={() => group.id && moveGroup(group.id, "down")}
                                  >
                                    Move group down
                                  </Menu.Item>
                                  <Menu.Item
                                    onClick={() => group.id && closeMergedAndClosed(group.id)}
                                  >
                                    Sweep merged & closed
                                  </Menu.Item>
                                  <Menu.Item onClick={() => group.id && closeTabsInGroup(group.id)}>
                                    Close all in group
                                  </Menu.Item>
                                  {group.branch && (
                                    <Menu.Item
                                      onClick={() => group.id && stopFollowingBranch(group.id)}
                                    >
                                      Stop following branch
                                    </Menu.Item>
                                  )}
                                  {group.title && (
                                    <Menu.Item
                                      onClick={() => group.id && stopFollowingTitle(group.id)}
                                    >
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
                      </li>
                    )}
                    {editingGroupId === group.id && (
                      <EditGroupDialog
                        group={group}
                        open={true}
                        onClose={() => setEditingGroupId(null)}
                      />
                    )}
                    {group.stack && (
                      <li
                        className={styles["stack-group-header"]}
                        tabIndex={0}
                        data-sessions-part="group-header"
                        data-stack-group-key={group.key}
                        data-drag-item={group.key}
                        data-drag-kind="header"
                        data-drag-group={group.key}
                        data-drag-group-kind={group.kind}
                        data-testid={`stack-group-header-${group.key}`}
                        onPointerDown={(e) => {
                          if (e.target instanceof Element && e.target.closest("button, a, input"))
                            return;
                          startDrag(e, { draggedKey: group.key, isGroup: true, group });
                        }}
                        onKeyDown={(e) => handleGroupHeaderKeyDown(e, group.key, group.collapsed)}
                      >
                        <div className={styles["stack-group-header-left"]}>
                          <button
                            type="button"
                            className={styles["group-collapse-btn"]}
                            aria-label={
                              group.collapsed
                                ? `Expand Stack #${group.stack.number}`
                                : `Collapse Stack #${group.stack.number}`
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              setStackGroupCollapsed(group.key, !group.collapsed);
                            }}
                          >
                            {group.collapsed ? (
                              <ChevronRight size={14} />
                            ) : (
                              <ChevronDown size={14} />
                            )}
                          </button>
                          <span className={styles["stack-group-title"]}>
                            {group.collapsed && group.tabs[0]
                              ? `${group.tabs[0].owner}/${group.tabs[0].repo} · `
                              : ""}
                            {`Stack #${group.stack.number} · ${group.tabs.length} of ${group.stack.size} open · lands on ${group.stack.baseRefName}`}
                          </span>
                          {(() => {
                            const unseenTotal = group.tabs.reduce((acc, tab) => {
                              const act = tabActivity(
                                activity?.[prTabKey(tab)],
                                lastSeen[prTabKey(tab)],
                                viewerLogin,
                              );
                              return acc + act.unseenCount;
                            }, 0);
                            return unseenTotal > 0 ? (
                              <span className={styles["group-news"]}>{unseenTotal} new</span>
                            ) : null;
                          })()}
                          {(() => {
                            const counts = computeGroupStatusCounts(
                              group.tabs,
                              identities,
                              checksMap,
                              sessionsMap,
                              activity,
                            );
                            return (
                              <>
                                {counts.approved > 0 && (
                                  <Tooltip
                                    content={
                                      <div className={styles["group-status-popover"]}>
                                        <div className={styles["group-status-title"]}>
                                          Approved PRs
                                        </div>
                                        <ul className={styles["group-status-list"]}>
                                          {counts.approvedItems.map((item) => (
                                            <li key={prTabKey(item.tab)}>
                                              <strong>{item.repo}</strong>
                                              {item.branch ? ` (${item.branch})` : ""}
                                            </li>
                                          ))}
                                        </ul>
                                      </div>
                                    }
                                  >
                                    <span
                                      className={cx(
                                        styles["group-pill"],
                                        styles["group-pill-approved"],
                                      )}
                                    >
                                      {APPROVED_ICON}
                                      {counts.approved}
                                      <span className="visually-hidden"> approved</span>
                                    </span>
                                  </Tooltip>
                                )}
                                {counts.failingItems.length > 0 && (
                                  <Tooltip
                                    content={
                                      <div className={styles["group-status-popover"]}>
                                        <div className={styles["group-status-title"]}>
                                          Failing Checks & Reviews
                                        </div>
                                        <ul className={styles["group-status-list"]}>
                                          {counts.failingItems.map((item) => (
                                            <li key={prTabKey(item.tab)}>
                                              <div>
                                                <strong>{item.repo}</strong>
                                                {item.branch ? ` (${item.branch})` : ""}
                                              </div>
                                              {item.failingChecks.length > 0 && (
                                                <div className={styles["group-status-detail"]}>
                                                  Checks: {item.failingChecks.join(", ")}
                                                </div>
                                              )}
                                              {item.reviewDecision === "changes_requested" && (
                                                <div className={styles["group-status-detail"]}>
                                                  Changes requested
                                                </div>
                                              )}
                                            </li>
                                          ))}
                                        </ul>
                                      </div>
                                    }
                                  >
                                    <span
                                      className={cx(
                                        styles["group-pill"],
                                        styles["group-pill-changes"],
                                      )}
                                    >
                                      {FAILING_ICON}
                                      {counts.failingItems.length}
                                      <span className="visually-hidden"> failing</span>
                                    </span>
                                  </Tooltip>
                                )}
                                {counts.merged > 0 && (
                                  <Tooltip
                                    content={
                                      <div className={styles["group-status-popover"]}>
                                        <div className={styles["group-status-title"]}>
                                          Merged PRs
                                        </div>
                                        <ul className={styles["group-status-list"]}>
                                          {counts.mergedItems.map((item) => (
                                            <li key={prTabKey(item.tab)}>
                                              <strong>{item.repo}</strong>
                                              {item.branch ? ` (${item.branch})` : ""}
                                            </li>
                                          ))}
                                        </ul>
                                      </div>
                                    }
                                  >
                                    <span
                                      className={cx(
                                        styles["group-pill"],
                                        styles["group-pill-merged"],
                                      )}
                                    >
                                      {MERGED_ICON}
                                      {counts.merged}
                                      <span className="visually-hidden"> merged</span>
                                    </span>
                                  </Tooltip>
                                )}
                              </>
                            );
                          })()}
                        </div>
                        <Menu.Root>
                          <Menu.Trigger
                            type="button"
                            className={styles["group-actions-btn"]}
                            aria-label={`Actions for Stack #${group.stack.number}`}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <MoreHorizontal size={14} />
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
                      </li>
                    )}
                    {!group.collapsed &&
                      group.tabs.map((tab) => {
                        const key = prTabKey(tab);
                        const index = displayTabs.indexOf(tab);
                        const position = identities[key]?.stack?.position;
                        return (
                          <SessionRowItem
                            key={key}
                            tab={tab}
                            index={index}
                            active={samePrRef(tab, pr)}
                            payload={activity?.[key]}
                            mark={lastSeen[key]}
                            viewerLogin={viewerLogin}
                            identityTitle={identities[key]?.title}
                            positionLabel={
                              (group.kind === "custom" || group.stack) && position !== undefined
                                ? String(position)
                                : undefined
                            }
                            indented={group.kind === "custom" || Boolean(group.stack)}
                            tabGroups={tabGroups}
                            isInCustomGroup={group.kind === "custom"}
                            hoverDelayMs={hoverDelayMs}
                            group={group}
                            onCardOpenChange={onCardOpenChange}
                            onStartDrag={startDrag}
                            onActivate={onActivate}
                            onClose={onClose}
                            popupRef={popupRef}
                          />
                        );
                      })}
                  </Fragment>
                ))}
                {commitTabs.map((c) => {
                  const isActive = activeCommit?.tab === c.tab;
                  return (
                    <li
                      key={c.tab}
                      className={cx(styles["session-row"], isActive && styles["active"])}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        padding: "6px 10px",
                        cursor: "pointer",
                      }}
                      onClick={() => {
                        activateCommitTab(c);
                        setSessionsMenuOpen(false);
                      }}
                      role="button"
                      tabIndex={0}
                    >
                      <span
                        className={styles["session-title"]}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        <GitCommit size={14} style={{ flexShrink: 0 }} />
                        <span style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 12 }}>
                          {c.owner}/{c.repo} @ {c.oid.slice(0, 7)}
                        </span>
                      </span>
                      <button
                        type="button"
                        className={styles["session-close"]}
                        aria-label={`Close commit ${c.oid.slice(0, 7)}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          closeCommitSession(c);
                        }}
                      >
                        {COMMIT_CLOSE_ICON}
                      </button>
                    </li>
                  );
                })}
              </ul>
              <div className={styles["sessions-foot"]}>
                <button
                  type="button"
                  className={styles["sessions-foot-btn"]}
                  data-sessions-part="foot"
                  onClick={handleBrowseAll}
                >
                  Browse all pull requests
                </button>
                <button
                  type="button"
                  className={styles["sessions-foot-btn"]}
                  data-sessions-part="foot"
                  onClick={handleFindPr}
                >
                  <span>Find a pull request…</span>
                  <kbd>⌘K</kbd>
                </button>
                <Menu.Root>
                  <Menu.Trigger
                    type="button"
                    className={styles["sessions-foot-actions-btn"]}
                    data-sessions-part="foot-menu"
                    aria-label="More session actions"
                  >
                    <span>Actions {MENU_CARET}</span>
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Positioner align="end" side="top" sideOffset={6}>
                      <Menu.Popup tone="pop">
                        <Menu.Item onClick={() => autoGroupNow()}>Auto-group now</Menu.Item>
                        <Menu.Separator />
                        <Menu.Group>
                          <Menu.GroupLabel>Sort by</Menu.GroupLabel>
                          <Menu.Item onClick={() => sortTabs("unread")}>Unread</Menu.Item>
                          <Menu.Item onClick={() => sortTabs("repo")}>Repo</Menu.Item>
                          <Menu.Item onClick={() => sortTabs("updated")}>Updated</Menu.Item>
                        </Menu.Group>
                        <Menu.Separator />
                        <Menu.Item onClick={() => closeMergedAndClosed()}>
                          Close merged & closed
                        </Menu.Item>
                      </Menu.Popup>
                    </Menu.Positioner>
                  </Menu.Portal>
                </Menu.Root>
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
};
