import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { ArchiveX, ChevronDown, ChevronsUpDown, Layers, LayoutList, Search } from "lucide-react";
import type { PrIdentity, PrRefPayload } from "@purr/api-types";
import { useQuery } from "@tanstack/react-query";

import { activateCommitTab, openPr } from "../actions.ts";
import { cx } from "../lib/cx.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { matchesShortcut, shortcutText, withShortcut } from "../lib/shortcuts.ts";
import { sessionTitle, unseenSessionCount } from "../lib/sessionRow.ts";
import { useStripViewerLogin } from "../queries.ts";
import { activityQuery } from "../queries/activity.ts";
import {
  autoGroupNow,
  closeMergedAndClosed,
  openExclusiveModal,
  prTabKey,
  setSessionsMenuOpen,
  showLanding,
  sortTabs,
  useUi,
  type CommitTab,
} from "../store.ts";
import { Kbd } from "../ui/Kbd/Kbd.tsx";
import { Menu } from "../ui/Menu/Menu.tsx";
import { Popover } from "../ui/Popover/Popover.tsx";
import { hasOtherOpenSurface } from "../ui/surface.ts";
import { SessionLedger, type SessionLedgerActions } from "./SessionLedger.tsx";
import { SessionSubmenu } from "./SessionMenuItems.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./SessionsMenu.module.css";

const MENU_CARET = <ChevronDown size={12} className="inline-icon" aria-hidden="true" />;
const BROWSE_ICON = <LayoutList size={13} aria-hidden="true" />;
const SEARCH_ICON = <Search size={13} aria-hidden="true" />;
const AUTO_GROUP_ICON = <Layers size={13} aria-hidden="true" />;
const SWEEP_ICON = <ArchiveX size={13} aria-hidden="true" />;

export interface SessionsMenuActions {
  close: () => void;
}

export interface SessionsMenuProps {
  variant: "capsule" | "browse";
  onOpen?: () => void;
  actionsRef?: RefObject<SessionsMenuActions | null>;
}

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

  const activeKey = pr ? prTabKey(pr) : null;
  const viewerLogin = useStripViewerLogin(tabs, activeKey);
  const activityQueryOpts = useMemo(() => ({ ...activityQuery(tabs), enabled: false }), [tabs]);
  const activity = useQuery(activityQueryOpts).data;

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const ledgerActionsRef = useRef<SessionLedgerActions | null>(null);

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

  // Live-region move announcements (display position 1..total)
  const [announcement, setAnnouncement] = useState("");
  const [announceTick, setAnnounceTick] = useState(0);
  const pendingAnnouncementRef = useRef<string | null>(null);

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

  const handleActivatePr = useCallback((tab: PrRefPayload, identity: PrIdentity | undefined) => {
    openPr(tab, identity);
    setSessionsMenuOpen(false);
  }, []);

  const handleActivateCommit = useCallback((commit: CommitTab) => {
    activateCommitTab(commit);
    setSessionsMenuOpen(false);
  }, []);

  const handleAllRowsClosedFocus = useCallback(() => {
    popupRef.current?.querySelector<HTMLElement>('[data-sessions-part="foot"]')?.focus();
  }, []);

  const handleFindPr = (): void => {
    triggerRef.current?.focus();
    setSessionsMenuOpen(false);
    openExclusiveModal("selector");
  };

  // Popup-wide Escape dismissal and ArrowUp/ArrowDown focus walk across ledger + footer
  const onPopupKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (
      (popupRef.current &&
        event.target instanceof Node &&
        !popupRef.current.contains(event.target)) ||
      document.querySelector('[data-surface="menu"]') !== null
    ) {
      return;
    }

    if (event.key === "Escape") {
      if (hasOtherOpenSurface(popupRef.current)) return;
      if (popupRef.current?.querySelector('[role="dialog"][aria-label="Edit group"]') !== null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setSessionsMenuOpen(false);
      return;
    }

    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
      return;
    }

    if (ledgerActionsRef.current?.handleKeyDown(event)) {
      return;
    }

    if (matchesShortcut(event, "sessions.nextRow") || matchesShortcut(event, "sessions.prevRow")) {
      event.preventDefault();
      const popup = popupRef.current;
      if (!popup) return;
      const focusables = Array.from(
        popup.querySelectorAll<HTMLElement>(
          '[data-sessions-part="group-header"], [data-sessions-part="row-main"], [data-sessions-part="foot"], [data-sessions-part="foot-menu"]',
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
          const row = currentEl.closest("[data-session-key], [data-commit-tab]");
          if (row) {
            currentIndex = focusables.findIndex(
              (el) => el.closest("[data-session-key], [data-commit-tab]") === row,
            );
          }
        }
      }
      if (currentIndex === -1) currentIndex = 0;
      const nextIndex = matchesShortcut(event, "sessions.nextRow")
        ? (currentIndex + 1) % focusables.length
        : (currentIndex - 1 + focusables.length) % focusables.length;
      focusables[nextIndex]?.focus();
      focusables[nextIndex]?.scrollIntoView?.({ block: "nearest" });
    }
  };

  useDismissible(open, () => setSessionsMenuOpen(false));

  const onPopoverOpenChange = (nextOpen: boolean): void => {
    if (nextOpen) onOpen?.();
    setSessionsMenuOpen(nextOpen);
  };

  const resolveInitialFocus = useCallback((): HTMLElement | null => {
    if (!popupRef.current) return null;
    const active = popupRef.current.querySelector<HTMLElement>(
      '[data-sessions-part="row-main"][aria-current="true"]',
    );
    if (active) return active;
    const first = popupRef.current.querySelector<HTMLElement>(
      '[data-sessions-part="row-main"], [data-sessions-part="group-header"]',
    );
    if (first) return first;
    return variant === "browse"
      ? (popupRef.current.querySelector<HTMLElement>('[data-sessions-foot="find"]') ??
          popupRef.current.querySelector<HTMLElement>(
            '[data-sessions-part="foot"], [data-sessions-part="foot-menu"]',
          ))
      : popupRef.current.querySelector<HTMLElement>(
          '[data-sessions-part="foot"], [data-sessions-part="foot-menu"]',
        );
  }, [variant]);

  const totalSessions = tabs.length + commitTabs.length;

  return (
    <Popover.Root open={open} onOpenChange={onPopoverOpenChange} guardNested modal={false}>
      <Tooltip content={withShortcut("Open pull requests", "global.sessions")} suppressed={open}>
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
              {totalSessions > 0 && (
                <div className={styles["sessions-head"]}>
                  <span className={styles["sessions-head-title"]}>
                    Open sessions{" "}
                    <span className={styles["sessions-head-count"]}>{totalSessions}</span>
                  </span>
                  {unseenCount > 0 && (
                    <span className={styles["sessions-head-summary"]}>
                      <b>{unseenCount}</b> with new activity
                    </span>
                  )}
                </div>
              )}
              <SessionLedger
                variant="popover"
                activePr={activeCommit === null ? pr : null}
                commitTabs={commitTabs}
                activeCommit={activeCommit}
                showCloseButton
                besideOf={popupRef}
                actionsRef={ledgerActionsRef}
                emptyMessage="No open pull requests"
                listClassName={styles["sessions-list"]}
                onActivatePr={handleActivatePr}
                onActivateCommit={handleActivateCommit}
                onAnnounceMove={announceMove}
                onAllRowsClosedFocusFallback={handleAllRowsClosedFocus}
              />
              <div className={styles["sessions-foot"]}>
                <div className={styles["sessions-foot-nav"]}>
                  <button
                    type="button"
                    className={styles["sessions-foot-btn"]}
                    data-sessions-part="foot"
                    aria-current={variant === "browse" ? "page" : undefined}
                    onClick={handleBrowseAll}
                  >
                    {BROWSE_ICON}
                    <span>Browse all pull requests</span>
                  </button>
                  <button
                    type="button"
                    className={styles["sessions-foot-btn"]}
                    data-sessions-part="foot"
                    data-sessions-foot="find"
                    onClick={handleFindPr}
                  >
                    {SEARCH_ICON}
                    <span>Find a pull request…</span>
                    <Kbd variant="subtle">{shortcutText("global.finder")}</Kbd>
                  </button>
                </div>
                <SessionSubmenu
                  triggerClassName={styles["sessions-foot-actions-btn"]}
                  triggerAriaLabel="More session actions"
                  triggerPart="foot-menu"
                  triggerChildren={
                    <>
                      <span>Actions</span>
                      {MENU_CARET}
                    </>
                  }
                  side="top"
                  sideOffset={6}
                >
                  <Menu.Item icon={AUTO_GROUP_ICON} onClick={() => autoGroupNow()}>
                    Auto-group now
                  </Menu.Item>
                  <Menu.Separator />
                  <Menu.Group>
                    <Menu.GroupLabel>Sort by</Menu.GroupLabel>
                    <Menu.Item onClick={() => sortTabs("unread")}>Unread</Menu.Item>
                    <Menu.Item onClick={() => sortTabs("repo")}>Repo</Menu.Item>
                    <Menu.Item onClick={() => sortTabs("updated")}>Updated</Menu.Item>
                  </Menu.Group>
                  <Menu.Separator />
                  <Menu.Item icon={SWEEP_ICON} onClick={() => closeMergedAndClosed()}>
                    Close merged & closed
                  </Menu.Item>
                </SessionSubmenu>
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
};
