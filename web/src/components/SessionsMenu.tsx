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
import { ChevronsUpDown, GitCommit } from "lucide-react";
import type { PrActivityPayload, PrRefPayload } from "@purr/api-types";

import { closeCommitSession, openCommitSession, openPr } from "../actions.ts";
import { tabActivity, type LastSeenMark } from "../lib/activity.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { cx } from "../lib/cx.ts";
import { hasOtherOpenSurface } from "../ui/surface.ts";
import { Popover } from "../ui/Popover/Popover.tsx";
import { samePrRef } from "../lib/hash.ts";
import {
  sessionAriaLabel,
  sessionLabel,
  sessionTitle,
  unseenSessionCount,
} from "../lib/sessionRow.ts";
import { isTrackedActivity } from "../lib/tabCard.ts";
import {
  autoscrollDirection,
  AUTOSCROLL_INTERVAL_MS,
  AUTOSCROLL_STEP_PX,
  dropIndexAt,
  DRAG_THRESHOLD_PX,
  shiftExtents,
  type TabExtent,
} from "../lib/tabReorder.ts";
import { groupTabs } from "../lib/tabGroups.ts";
import { useCachedQuery } from "../lib/useCachedQuery.ts";
import { activityKey, useStripViewerLogin } from "../queries.ts";
import {
  closeTab,
  moveTabs,
  openExclusiveModal,
  prTabKey,
  setSessionsMenuOpen,
  showLanding,
  useUi,
} from "../store.ts";
import { TabCard } from "./TabCard.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./SessionsMenu.module.css";

const DEFAULT_HOVER_DELAY_MS = 400;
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

interface RowDrag {
  /** DISPLAY index (into `displayTabs`), not a `tabs[]` index — see the
   * `displayTabs` note below. */
  from: number;
  pointerId: number;
  startY: number;
  dy: number;
  /** DISPLAY index of the row the pointer is currently over. */
  to: number;
  dragging: boolean;
  clientY: number;
  autoscroll: -1 | 0 | 1;
  /** Every `prTabKey` being dragged as one block — always `[key]` until
   * Task 106 makes a stack group populate every member's key. */
  groupKeys: readonly string[];
}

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
  hoverDelayMs: number;
  suppressed: boolean;
  dragged: boolean;
  dy: number;
  dropSide: "" | " drop-before" | " drop-after";
  onCardOpenChange: (key: string, open: boolean) => void;
  onRowPointerDown: (event: ReactPointerEvent<HTMLElement>, from: number, key: string) => void;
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
    hoverDelayMs,
    suppressed,
    dragged,
    dy,
    dropSide,
    onCardOpenChange,
    onRowPointerDown,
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

    return (
      <li
        className={cx(
          styles["sessions-row"],
          active && styles["active"],
          dragged && styles["dragging"],
          indented && styles["stack-group-member"],
          dropSide === " drop-before" && styles["drop-before"],
          dropSide === " drop-after" && styles["drop-after"],
        )}
        style={dragged ? { transform: `translateY(${dy}px)` } : undefined}
        data-session-key={key}
        onPointerDown={(event) => onRowPointerDown(event, index, key)}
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
          suppressed={suppressed}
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
        <Tooltip
          content={`Close ${sessionTitle(tab)}`}
          layer="popover"
          suppressed={suppressed}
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
            ×
          </button>
        </Tooltip>
      </li>
    );
  },
);
SessionRowItem.displayName = "SessionRowItem";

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

  const activeKey = pr ? prTabKey(pr) : null;
  const viewerLogin = useStripViewerLogin(tabs, activeKey);
  const activityQuery = useCachedQuery<Record<string, PrActivityPayload>>(activityKey(tabs));
  const activity = activityQuery.data;

  const groups = useMemo(() => groupTabs(tabs, identities), [tabs, identities]);

  // The rows the menu actually renders, flattened out of `groups` — stack
  // members sit next to each other here even when `tabs[]` interleaves them
  // with other sessions. Reordering is a DISPLAY-space gesture (that is what
  // the user sees and what `dropIndexAt` measures), so `from`/`to`/drop
  // highlighting/focus-after-close are all indices into THIS array;
  // `commitDisplayMove` is the single place that translates back into a
  // `tabs[]` operation. `tabs[]` itself is never rewritten to display order.
  const displayTabs = useMemo(() => groups.flatMap((group) => group.tabs), [groups]);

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

  /**
   * A pointer drop: `from`/`to` are display indices of the grabbed row and
   * the row under the pointer. `to` means "insert after this row" on a
   * downward drag and "insert before it" on an upward one — the convention
   * `dropIndexAt`'s bottom-edge test already implies.
   */
  const commitRowDrop = useCallback(
    (keys: readonly string[], from: number, to: number): void => {
      if (to === from) return;
      const target = displayTabs[to];
      if (!target) return;
      const targetKey = prTabKey(target);
      const keySet = new Set(keys);
      // Dropped onto one of its own rows (only possible for a group block).
      if (keySet.has(targetKey)) return;
      const targetAt = displayTabs
        .filter((tab) => !keySet.has(prTabKey(tab)))
        .findIndex((tab) => prTabKey(tab) === targetKey);
      if (targetAt === -1) return;
      commitDisplayMove(keys, to > from ? targetAt + 1 : targetAt, displayTabs[from]);
    },
    [commitDisplayMove, displayTabs],
  );

  // Focus restore after move or close
  useEffect(() => {
    if (!open || !popupRef.current) return;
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

  // Drag state
  const dragRef = useRef<RowDrag | null>(null);
  const [drag, setDrag] = useState<RowDrag | null>(null);
  const dragExtentsRef = useRef<readonly TabExtent[]>([]);
  const suppressedClicksRef = useRef<Set<string>>(new Set());

  const setGesture = useCallback((next: RowDrag | null): void => {
    dragRef.current = next;
    setDrag(next);
  }, []);

  const cancelGesture = useCallback((): void => {
    const current = dragRef.current;
    if (!current) return;
    if (current.dragging) {
      const dragged = displayTabs[current.from];
      if (dragged) suppressedClicksRef.current.add(prTabKey(dragged));
    }
    setGesture(null);
  }, [setGesture, displayTabs]);

  const onRowPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>, from: number, rowKey: string): void => {
      if (dragRef.current) {
        suppressedClicksRef.current.add(rowKey);
        return;
      }
      suppressedClicksRef.current.clear();
      if (event.button !== 0) return;
      if (event.target instanceof Element && event.target.closest('[data-sessions-part="close"]'))
        return;

      const list = listRef.current;
      if (!list) return;
      const rowEls = Array.from(list.querySelectorAll<HTMLElement>("[data-session-key]"));
      dragExtentsRef.current = rowEls.map((el) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      });

      const owningGroup = groups.find((group) => group.tabs.some((t) => prTabKey(t) === rowKey));
      const groupKeys =
        owningGroup?.stack !== undefined ? owningGroup.tabs.map((t) => prTabKey(t)) : [rowKey];

      // NOTE: no setPointerCapture here. Capturing on pointerdown retargets
      // the subsequent click to the row, so the inner button's onClick would
      // never fire and row activation would break. Capture starts lazily in
      // onMove once the drag threshold is crossed (see below).
      setGesture({
        from,
        pointerId: event.pointerId,
        startY: event.clientY,
        dy: 0,
        to: from,
        dragging: false,
        clientY: event.clientY,
        autoscroll: 0,
        groupKeys,
      });
    },
    [setGesture, groups],
  );

  const autoscrollFor = useCallback((clientY: number): -1 | 0 | 1 => {
    const list = listRef.current;
    if (!list) return 0;
    const maxScroll = list.scrollHeight - list.clientHeight;
    if (maxScroll <= 0) return 0;
    const rect = list.getBoundingClientRect();
    const direction = autoscrollDirection(clientY, { top: rect.top, bottom: rect.bottom }, "y");
    if (direction === -1 && list.scrollTop <= 0) return 0;
    if (direction === 1 && list.scrollTop >= maxScroll) return 0;
    return direction;
  }, []);

  const scrollBy = useCallback(
    (direction: -1 | 1): void => {
      const list = listRef.current;
      const current = dragRef.current;
      if (!list || !current) return;
      const before = list.scrollTop;
      list.scrollTop = before + direction * AUTOSCROLL_STEP_PX;
      const delta = list.scrollTop - before;
      if (delta === 0) return;
      dragExtentsRef.current = shiftExtents(dragExtentsRef.current, delta, "y");
      const startY = current.startY - delta;
      const target = dropIndexAt(current.clientY, dragExtentsRef.current, "y");
      setGesture({
        ...current,
        startY,
        dy: current.clientY - startY,
        to: target === -1 ? current.from : target,
        autoscroll: autoscrollFor(current.clientY),
      });
    },
    [autoscrollFor, setGesture],
  );

  const dragActive = drag !== null;
  const dragging = drag !== null && drag.dragging;

  useEffect(() => {
    if (!dragActive) return undefined;
    const onMove = (event: PointerEvent): void => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      const dy = event.clientY - current.startY;
      const isDrag = current.dragging || Math.abs(dy) >= DRAG_THRESHOLD_PX;
      if (isDrag && !current.dragging) {
        // Start capture only once a real drag begins, on the list (not the
        // row) so plain clicks keep their natural target and buttons work.
        try {
          listRef.current?.setPointerCapture?.(event.pointerId);
        } catch {
          // Safe fallback in test or constrained environments
        }
      }
      const target = isDrag
        ? dropIndexAt(event.clientY, dragExtentsRef.current, "y")
        : current.from;
      setGesture({
        ...current,
        dy,
        dragging: isDrag,
        to: target === -1 ? current.from : target,
        clientY: event.clientY,
        autoscroll: isDrag ? autoscrollFor(event.clientY) : 0,
      });
    };

    const onUp = (event: PointerEvent): void => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      setGesture(null);
      if (!current.dragging) return;
      const target = dropIndexAt(event.clientY, dragExtentsRef.current, "y");
      const to = target === -1 ? current.from : target;
      if (to !== current.from) {
        for (const draggedKey of current.groupKeys) suppressedClicksRef.current.add(draggedKey);
        if (popupRef.current?.contains(document.activeElement)) {
          const moved = displayTabs[current.from];
          if (moved) refocusKeyRef.current = prTabKey(moved);
        }
      }
      commitRowDrop(current.groupKeys, current.from, to);
    };

    const onCancelEvent = (event: PointerEvent): void => {
      if (dragRef.current?.pointerId !== event.pointerId) return;
      cancelGesture();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancelEvent);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancelEvent);
      cancelGesture();
    };
  }, [dragActive, displayTabs, cancelGesture, commitRowDrop, autoscrollFor, setGesture]);

  useEffect(() => {
    if (!dragging) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        cancelGesture();
      }
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [dragging, cancelGesture]);

  useEffect(() => {
    if (!drag || drag.autoscroll === 0) return undefined;
    const dir = drag.autoscroll;
    const interval = setInterval(() => scrollBy(dir), AUTOSCROLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [drag, scrollBy]);

  // Activation & Close handlers
  const onActivate = useCallback((tab: PrRefPayload): void => {
    if (suppressedClicksRef.current.delete(prTabKey(tab))) return;
    openPr(tab, useUi.getState().identities[prTabKey(tab)]);
    setSessionsMenuOpen(false);
  }, []);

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

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const isAltShift = event.altKey && event.shiftKey;
      if (isAltShift) {
        // ⌥⇧↑ / ⌥⇧↓: Chord reorder
        event.preventDefault();
        event.stopPropagation();
        const focusedEl = document.activeElement;
        const rowEl = focusedEl?.closest<HTMLElement>("[data-session-key]");
        if (!rowEl) return;
        const key = rowEl.dataset.sessionKey;
        if (key === undefined) return;
        const index = displayTabs.findIndex((t) => prTabKey(t) === key);
        if (index === -1) return;
        const delta = event.key === "ArrowDown" ? 1 : -1;

        // A row that belongs to a multi-member stack group never moves on
        // its own — the whole group steps past the whole neighbouring group
        // (design §4.2: a stack is one block in the strip), so the chord
        // reorders GROUPS, not rows, whenever the focus sits inside one.
        const group = groups.find((g) => g.tabs.some((t) => prTabKey(t) === key));
        if (group?.stack !== undefined && group.tabs.length > 1) {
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
          '[data-sessions-part="row-main"], [data-sessions-part="foot"]',
        ),
      );
      if (focusables.length === 0) return;
      const current = document.activeElement;
      const currentEl = current instanceof HTMLElement ? current : null;
      let currentIndex = currentEl ? focusables.indexOf(currentEl) : -1;
      if (currentIndex === -1 && currentEl) {
        const row = currentEl.closest("[data-session-key]");
        if (row) {
          currentIndex = focusables.findIndex((el) => el.closest("[data-session-key]") === row);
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
      const first = popupRef.current.querySelector<HTMLElement>('[data-sessions-part="row-main"]');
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
            <span>Sessions ▾</span>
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
                    {group.stack && (
                      <li className={styles["stack-group-header"]}>
                        <span className={styles["stack-group-title"]}>
                          {`Stack #${group.stack.number} · ${group.tabs.length} of ${group.stack.size} open · lands on ${group.stack.baseRefName}`}
                        </span>
                      </li>
                    )}
                    {group.tabs.map((tab) => {
                      const key = prTabKey(tab);
                      const index = displayTabs.indexOf(tab);
                      const isDragged = dragging && drag.groupKeys.includes(key);
                      const dropSide =
                        dragging && drag.to === index && drag.to !== drag.from
                          ? drag.to > drag.from
                            ? " drop-after"
                            : " drop-before"
                          : "";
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
                            group.stack && position !== undefined ? String(position) : undefined
                          }
                          indented={Boolean(group.stack)}
                          hoverDelayMs={hoverDelayMs}
                          suppressed={dragging}
                          dragged={isDragged}
                          dy={isDragged ? drag.dy : 0}
                          dropSide={dropSide}
                          onCardOpenChange={onCardOpenChange}
                          onRowPointerDown={onRowPointerDown}
                          onActivate={onActivate}
                          onClose={onClose}
                          popupRef={popupRef}
                        />
                      );
                    })}
                  </Fragment>
                ))}
                {commitTabs.map((c) => {
                  const isActive = activeCommit?.oid === c.oid;
                  return (
                    <li
                      key={`commit-${c.oid}`}
                      className={cx(styles["session-row"], isActive && styles["active"])}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        padding: "6px 10px",
                        cursor: "pointer",
                      }}
                      onClick={() => {
                        openCommitSession(c.owner, c.repo, c.oid, c.path);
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
                          closeCommitSession(c.oid);
                        }}
                      >
                        ×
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
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
};
