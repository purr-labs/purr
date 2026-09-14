import {
  memo,
  useCallback,
  useEffect,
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
import { useCachedQuery } from "../lib/useCachedQuery.ts";
import { activityKey, useStripViewerLogin } from "../queries.ts";
import {
  closeTab,
  moveTab,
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
  from: number;
  pointerId: number;
  startY: number;
  dy: number;
  to: number;
  dragging: boolean;
  clientY: number;
  autoscroll: -1 | 0 | 1;
}

interface SessionRowItemProps {
  tab: PrRefPayload;
  index: number;
  active: boolean;
  payload: PrActivityPayload | undefined;
  mark: LastSeenMark | undefined;
  viewerLogin: string | null | undefined;
  identityTitle: string | undefined;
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

    return (
      <li
        className={cx(
          styles["sessions-row"],
          active && styles["active"],
          dragged && styles["dragging"],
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
            <span className={cx(styles["sessions-row-ref"], "pr-tab-ref")}>
              {sessionLabel(tab)}
            </span>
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

  const announceMove = (ref: PrRefPayload, to: number, total: number): void => {
    pendingAnnouncementRef.current = `${sessionTitle(ref)} moved to position ${to + 1} of ${total}`;
    setAnnouncement("");
    setAnnounceTick((tick) => tick + 1);
  };

  useEffect(() => {
    const text = pendingAnnouncementRef.current;
    if (text === null) return;
    pendingAnnouncementRef.current = null;
    setAnnouncement(text);
  }, [announceTick]);

  const commitMove = useCallback(
    (from: number, to: number): void => {
      if (from === to) return;
      if (to < 0 || to >= tabs.length) return;
      const moved = tabs[from];
      if (!moved) return;
      moveTab(from, to);
      announceMove(moved, to, tabs.length);
    },
    [tabs],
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
      const dragged = tabs[current.from];
      if (dragged) suppressedClicksRef.current.add(prTabKey(dragged));
    }
    setGesture(null);
  }, [setGesture, tabs]);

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
      });
    },
    [setGesture],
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
        const moved = tabs[current.from];
        if (moved) suppressedClicksRef.current.add(prTabKey(moved));
        if (moved && popupRef.current?.contains(document.activeElement)) {
          refocusKeyRef.current = prTabKey(moved);
        }
      }
      commitMove(current.from, to);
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
  }, [dragActive, tabs, cancelGesture, commitMove, autoscrollFor, setGesture]);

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
        const index = tabs.findIndex((t) => prTabKey(t) === key);
        if (index === -1) return;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const target = index + delta;
        if (target >= 0 && target < tabs.length) {
          refocusKeyRef.current = key ?? null;
          commitMove(index, target);
        }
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
                {tabs.map((tab, index) => {
                  const key = prTabKey(tab);
                  const isDragged = dragging && drag.from === index;
                  const dropSide =
                    dragging && drag.to === index && drag.to !== drag.from
                      ? drag.to > drag.from
                        ? " drop-after"
                        : " drop-before"
                      : "";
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
