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
import { css, cva } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";
import { Kbd, Menu, Popover } from "@/ui";

import { activateCommitTab, openPr } from "../actions.ts";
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
import { hasOtherOpenSurface } from "../ui/surface.ts";
import { SessionLedger, type SessionLedgerActions } from "./SessionLedger.tsx";
import { SessionSubmenu } from "./SessionMenuItems.tsx";
import { Tooltip } from "./Tooltip.tsx";

const inlineIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

const btnIconClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
});

const triggerRecipe = cva({
  base: {
    height: "controlMd",
    borderRadius: "md",
    border: "none",
    background: "transparent",
    flex: "none",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
    cursor: "pointer",
    font: "[inherit]",
    userSelect: "none",
    "&:hover, &[data-popup-open]": {
      color: "text",
      background: "control.hover",
    },
  },
  variants: {
    variant: {
      capsule: {
        width: "controlMd",
        minWidth: "controlMd",
        padding: "0",
        color: "text.muted",
      },
      browse: {
        width: "auto",
        minWidth: "auto",
        paddingBlock: "0",
        paddingInline: "4",
        gap: "2",
        fontSize: "body",
        fontWeight: "medium",
        color: "text",
      },
    },
  },
  defaultVariants: {
    variant: "capsule",
  },
});

const triggerPillClass = css({
  position: "absolute",
  // oxlint-disable-next-line @pandacss/prefer-token -- badge corner offset (-4px) has no negative spacing token
  top: "[-4px]",
  // oxlint-disable-next-line @pandacss/prefer-token -- badge corner offset (-4px) has no negative spacing token
  right: "[-4px]",
  display: "inline-block",
  borderRadius: "full",
  fontSize: "xs",
  fontWeight: "semibold",
  height: "[14px]",
  minWidth: "[14px]",
  paddingBlock: "0",
  paddingInline: "2",
  lineHeight: "[14px]",
  background: "accent",
  color: "accent.fg",
  boxShadow: "[0 0 0 1.5px {colors.chrome}]",
  fontVariantNumeric: "tabular-nums",
});

const sessionsPopoverClass = css({
  padding: "0",
  width: "[clamp(480px, 44vw, 720px)]",
  maxWidth: "[calc(100vw - 32px)]",
  maxHeight: "[calc(100vh - {sizes.toolbarH} - 24px)]",
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
  zIndex: "backdrop",
});

const headClass = css({
  flex: "none",
  display: "flex",
  alignItems: "baseline",
  gap: "5",
  paddingBlock: "3",
  paddingInline: "5",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline.soft",
});

const headTitleClass = css({
  display: "inline-flex",
  alignItems: "baseline",
  gap: "3",
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text",
});

const headCountClass = css({
  fontWeight: "normal",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
});

const headSummaryClass = css({
  fontSize: "caption",
  color: "text.muted",
  "& b": {
    color: "accent",
    fontWeight: "semibold",
  },
});

const listSlotClass = css({
  flex: "[1 1 auto]",
  minHeight: "[0]",
  overflowY: "auto",
  scrollbarWidth: "thin",
  scrollbarColor: "[{colors.border} transparent]",
});

const footClass = css({
  flex: "none",
  paddingBlock: "2.5",
  paddingInline: "4",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline.soft",
  background: "[color-mix(in srgb, {colors.bg.sunken} 55%, {colors.bg.raised})]",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "2",
});

const footNavClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "1",
});

const footBtnRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: "[26px]",
    paddingBlock: "0",
    paddingInline: "4",
    gap: "3",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "transparent",
    background: "transparent",
    color: "text.muted",
    font: "[inherit]",
    fontSize: "caption",
    fontWeight: "medium",
    textAlign: "left",
    cursor: "pointer",
    borderRadius: "sm",
    whiteSpace: "nowrap",
    "&:hover, &:focus-visible, &[data-popup-open]": {
      color: "text",
      background: "control.bg",
      borderColor: "hairline",
    },
    "&:focus": {
      outline: "[none]",
    },
    "&:focus-visible": {
      outline: "[2px solid color-mix(in srgb, {colors.accent} 75%, transparent)]",
      // oxlint-disable-next-line @pandacss/prefer-token -- negative focus inset offset (-2px)
      outlineOffset: "[-2px]",
    },
  },
  variants: {
    actions: {
      true: {
        gap: "2",
      },
      false: {},
    },
  },
  defaultVariants: {
    actions: false,
  },
});

const MENU_CARET = <ChevronDown size={12} className={inlineIconClass} aria-hidden="true" />;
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
            className={triggerRecipe({ variant: "capsule" })}
            data-sessions-trigger="capsule"
            data-focus-fallback="sessions-trigger"
            aria-label={triggerAriaLabel}
          >
            <ChevronsUpDown size={14} aria-hidden="true" className={btnIconClass} />
            {unseenCount > 0 && (
              <span className={triggerPillClass} data-sessions-pill="" aria-hidden="true">
                {unseenCount}
              </span>
            )}
          </Popover.Trigger>
        ) : (
          <Popover.Trigger
            ref={triggerRef}
            type="button"
            className={triggerRecipe({ variant: "browse" })}
            data-sessions-trigger="browse"
            data-focus-fallback="sessions-trigger"
            aria-label={triggerAriaLabel}
          >
            <span>Sessions {MENU_CARET}</span>
            {unseenCount > 0 && (
              <span className={triggerPillClass} data-sessions-pill="" aria-hidden="true">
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
              data-sessions-popover=""
              aria-label="Open pull requests"
              className={sessionsPopoverClass}
              initialFocus={resolveInitialFocus}
              finalFocus={resolveFinalFocus}
              onKeyDown={onPopupKeyDown}
            >
              <div role="status" aria-live="polite" className={visuallyHidden()}>
                {announcement}
              </div>
              {totalSessions > 0 && (
                <div className={headClass}>
                  <span className={headTitleClass}>
                    Open sessions <span className={headCountClass}>{totalSessions}</span>
                  </span>
                  {unseenCount > 0 && (
                    <span className={headSummaryClass}>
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
                listClassName={listSlotClass}
                onActivatePr={handleActivatePr}
                onActivateCommit={handleActivateCommit}
                onAnnounceMove={announceMove}
                onAllRowsClosedFocusFallback={handleAllRowsClosedFocus}
              />
              <div className={footClass}>
                <div className={footNavClass}>
                  <button
                    type="button"
                    className={footBtnRecipe({ actions: false })}
                    data-sessions-part="foot"
                    aria-current={variant === "browse" ? "page" : undefined}
                    onClick={handleBrowseAll}
                  >
                    {BROWSE_ICON}
                    <span>Browse all pull requests</span>
                  </button>
                  <button
                    type="button"
                    className={footBtnRecipe({ actions: false })}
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
                  triggerClassName={footBtnRecipe({ actions: true })}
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
