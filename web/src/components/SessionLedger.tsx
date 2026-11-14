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
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CircleX,
  Clock,
  Ellipsis,
  GitBranch,
  GitCommit,
  GitMerge,
  Layers2,
  X,
} from "lucide-react";
import type {
  ChecksOverallState,
  PrActivityPayload,
  PrChecksPayload,
  PrIdentity,
  PrRefPayload,
} from "@purr/api-types";
import { useQuery } from "@tanstack/react-query";

import { closeCommitSession } from "../actions.ts";
import { tabActivity, type DotKind, type LastSeenMark } from "../lib/activity.ts";
import { cx } from "../lib/cx.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { matchesShortcut } from "../lib/shortcuts.ts";
import {
  computeGroupStatusCounts,
  useGroupStatusChecks,
  useGroupStatusSessions,
  type GroupStatusCounts,
} from "../lib/groupStatus.ts";
import { samePrRef } from "../lib/hash.ts";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";
import {
  commitSessionDisplayMove,
  sessionAriaLabel,
  sessionLabel,
  sessionRowState,
  sessionSince,
  sessionTitle,
  type SessionRowState,
  type SessionSince,
} from "../lib/sessionRow.ts";
import type { StatusMark } from "../lib/statusMark.ts";
import { isTrackedActivity } from "../lib/tabCard.ts";
import { TAB_GROUP_COLOR_CONFIG } from "../lib/tabGroupColors.ts";
import {
  groupTabs,
  TAB_GROUP_COLORS,
  type TabGroup,
  type TabGroupColor,
  type TabGroupRecord,
} from "../lib/tabGroups.ts";
import { relativeTime } from "../lib/time.ts";
import { useListDrag } from "../lib/useListDrag.ts";
import { useStripViewerLogin } from "../queries.ts";
import { activityQuery } from "../queries/activity.ts";
import {
  addTabsToGroup,
  closeTab,
  createTabGroup,
  moveGroup,
  prTabKey,
  removeTabFromGroup,
  renameTabGroup,
  setStackGroupCollapsed,
  setTabGroupCollapsed,
  useUi,
  type CommitTab,
} from "../store.ts";
import {
  CustomGroupMenuItems,
  SessionRowMenuItems,
  SessionSubmenu,
  StackGroupMenuItems,
} from "./SessionMenuItems.tsx";
import { STATUS_MARK_ICON, StatusLineView } from "./statusIcons.tsx";
import { TabCard } from "./TabCard.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./SessionLedger.module.css";

const DEFAULT_HOVER_DELAY_MS = 400;
const WARM_WINDOW_MS = 300;

const ROW_MENU_ICON = <Ellipsis size={14} aria-hidden="true" />;
const CLOSE_ICON = <X size={14} aria-hidden="true" />;
const READY_MERGE_ICON = <GitMerge size={10} aria-hidden="true" />;
const STATE_CHANGE_ICON = (
  <GitMerge size={12} className="inline-icon mark-icon" aria-hidden="true" />
);

const shortTime = (iso: string): string => relativeTime(iso).replace(/ ago$/, "");

const groupRailColor = (group: Pick<TabGroup, "kind" | "color">): string =>
  group.kind === "custom"
    ? group.color
      ? TAB_GROUP_COLOR_CONFIG[group.color].dot
      : "var(--text-muted)"
    : "var(--purple)";

const useWarmHoverDelay = (): {
  hoverDelayMs: number;
  onCardOpenChange: (key: string, open: boolean) => void;
} => {
  const [hoverDelayMs, setHoverDelayMs] = useState(DEFAULT_HOVER_DELAY_MS);
  const openCards = useRef<Set<string>>(new Set());
  const cooldown = useRef<ReturnType<typeof setTimeout> | null>(null);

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
    cooldown.current = setTimeout(() => setHoverDelayMs(DEFAULT_HOVER_DELAY_MS), WARM_WINDOW_MS);
  }, []);

  useEffect(
    () => () => {
      if (cooldown.current) clearTimeout(cooldown.current);
    },
    [],
  );

  return { hoverDelayMs, onCardOpenChange };
};

/* ------------------------------------------- shared group & row indicators */

export const GroupStatusPills = ({ counts }: { counts: GroupStatusCounts }): ReactNode => (
  <>
    {counts.ready > 0 && (
      <Tooltip
        content={
          <div className={styles["group-status-popover"]}>
            <div className={styles["group-status-title"]}>Ready to Merge</div>
            <ul className={styles["group-status-list"]}>
              {counts.readyItems.map((item) => (
                <li key={prTabKey(item.tab)}>
                  <strong>{item.repo}</strong>
                  {item.branch ? ` (${item.branch})` : ""}
                </li>
              ))}
            </ul>
          </div>
        }
      >
        <span className={cx(styles["group-pill"], styles["group-pill-approved"])}>
          {READY_MERGE_ICON}
          {counts.ready}
          <span className="visually-hidden"> ready to merge</span>
        </span>
      </Tooltip>
    )}
    {counts.approved > 0 && (
      <Tooltip
        content={
          <div className={styles["group-status-popover"]}>
            <div className={styles["group-status-title"]}>Approved PRs</div>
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
        <span className={cx(styles["group-pill"], styles["group-pill-approved"])}>
          <Check size={11} aria-label="Approved" role="img" />
          {counts.approved}
          <span className="visually-hidden"> approved</span>
        </span>
      </Tooltip>
    )}
    {counts.failingItems.length > 0 && (
      <Tooltip
        content={
          <div className={styles["group-status-popover"]}>
            <div className={styles["group-status-title"]}>Failing Checks & Reviews</div>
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
                    <div className={styles["group-status-detail"]}>Changes requested</div>
                  )}
                  {item.failureDetail &&
                    item.failingChecks.length === 0 &&
                    item.reviewDecision !== "changes_requested" && (
                      <div className={styles["group-status-detail"]}>{item.failureDetail}</div>
                    )}
                </li>
              ))}
            </ul>
          </div>
        }
      >
        <span className={cx(styles["group-pill"], styles["group-pill-changes"])}>
          <CircleX size={11} aria-label="Failing" role="img" />
          {counts.failingItems.length}
          <span className="visually-hidden"> failing</span>
        </span>
      </Tooltip>
    )}
    {counts.merged > 0 && (
      <Tooltip
        content={
          <div className={styles["group-status-popover"]}>
            <div className={styles["group-status-title"]}>Merged PRs</div>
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
        <span className={cx(styles["group-pill"], styles["group-pill-merged"])}>
          <GitMerge size={11} aria-label="Merged" role="img" />
          {counts.merged}
          <span className="visually-hidden"> merged</span>
        </span>
      </Tooltip>
    )}
  </>
);

const GroupRulePills = ({ branch, title }: { branch?: string; title?: string }): ReactNode => (
  <>
    {branch && (
      <span className={cx(styles["group-pill"], styles["group-pill-branch"])}>
        <GitBranch size={10} className={styles["group-pill-icon"]} aria-hidden="true" />
        <span>{branch}</span>
      </span>
    )}
    {title && !branch && (
      <span className={cx(styles["group-pill"], styles["group-pill-rule"])}>
        <span>{title}</span>
      </span>
    )}
  </>
);

export const selectionBtnClass = (ghost = false): string =>
  cx(styles["selection-btn"], ghost && styles["selection-btn-ghost"]);

export const BatchSelectionBar = ({
  count,
  variant = "flush",
  ariaLabel,
  children,
}: {
  count: number;
  variant?: "flush" | "card";
  ariaLabel?: string;
  children: ReactNode;
}): ReactNode => (
  <div
    className={cx(styles["selection-bar"], variant === "card" && styles["selection-bar-card"])}
    {...(ariaLabel ? { role: "region", "aria-label": ariaLabel } : {})}
  >
    <span className={styles["selection-count"]}>{count} selected</span>
    <div className={styles["selection-actions"]}>{children}</div>
  </div>
);

export const SessionStateBadge = ({
  state,
  className,
}: {
  state: SessionRowState | null;
  className?: string;
}): ReactNode => {
  if (!state) return null;
  const cls = cx(styles["row-state"], className);
  if (state === "ready") {
    return (
      <span className={cls} data-state="ready">
        {READY_MERGE_ICON}
        ready to merge
      </span>
    );
  }
  if (state === "queued") {
    return (
      <span className={cls} data-state="queued">
        <Clock size={10} aria-hidden="true" />
        queued
      </span>
    );
  }
  if (state === "auto-merge") {
    return (
      <span className={cls} data-state="auto-merge">
        <GitMerge size={10} aria-hidden="true" />
        auto-merge
      </span>
    );
  }
  if (state === "conflicts") {
    return (
      <span className={cls} data-state="conflicts">
        <AlertTriangle size={10} aria-hidden="true" />
        conflicts
      </span>
    );
  }
  return (
    <span className={cls} data-state={state}>
      {state}
    </span>
  );
};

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

export const SessionSinceView = ({ since }: { since: SessionSince | null }): ReactNode => {
  if (!since) return null;
  return (
    <span className={styles["row-since"]} data-kind={since.kind}>
      <SinceIcon kind={since.kind} />
      <span>{since.text}</span>
      {since.more > 0 && <span className={styles["row-since-more"]}>+{since.more}</span>}
    </span>
  );
};

const CHECKS_LABEL: Record<ChecksOverallState, string> = {
  success: "Checks passing",
  failure: "Checks failing",
  running: "Checks running",
  none: "No checks",
};

const SessionChecksIcon = ({ state }: { state: ChecksOverallState | undefined }): ReactNode => {
  if (state === undefined || state === "none") return null;
  return (
    <span className={styles["row-ci"]} data-ci={state}>
      <span role="img" aria-label={CHECKS_LABEL[state]}>
        {STATUS_MARK_ICON[`checks_${state}`]}
      </span>
    </span>
  );
};

const SessionRowTip = ({
  refText,
  title,
  act,
}: {
  refText: string;
  title: string | undefined;
  act: ReturnType<typeof tabActivity>;
}): ReactNode => (
  <div className={styles["row-tip"]}>
    <strong>{refText}</strong>
    {title && <span>{title}</span>}
    {act.tooltipLines.map((line, index) => (
      // Unseen events, newest first, rebuilt on every render: position is identity.
      // oxlint-disable-next-line no-array-index-key -- see above
      <span key={index}>
        <StatusLineView line={line} />
      </span>
    ))}
    {act.tooltipMore > 0 && <span>+{act.tooltipMore} more</span>}
  </div>
);

/* ----------------------------------------------------- shared group editor */

export interface GroupEditorProps {
  ariaLabel: string;
  initialName: string;
  initialColor: TabGroupColor | undefined;
  saveLabel?: string;
  onCancel: () => void;
  onSave: (name: string, color: TabGroupColor | undefined) => void;
}

/** Inline group name + color editor shared by group rename and selection grouping.
 * Holds its own draft state so background identity polls never clobber typing. */
export const GroupEditor = ({
  ariaLabel,
  initialName,
  initialColor,
  saveLabel = "Save",
  onCancel,
  onSave,
}: GroupEditorProps): ReactNode => {
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState<TabGroupColor | undefined>(initialColor);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useDismissible(true, onCancel);

  const handleSave = (): void => {
    onSave(name, color);
  };

  return (
    <div
      role="dialog"
      aria-label={ariaLabel}
      className={styles["editor"]}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <input
        {...NO_AUTOCORRECT}
        ref={inputRef}
        type="text"
        className={styles["editor-input"]}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            handleSave();
          }
        }}
        placeholder="Group name"
        autoFocus
      />
      <div className={styles["editor-controls"]}>
        <div className={styles["editor-swatches"]}>
          {TAB_GROUP_COLORS.map((c) => {
            const isSelected = color === c;
            return (
              <button
                key={c}
                type="button"
                className={styles["editor-swatch"]}
                style={{ "--swatch": TAB_GROUP_COLOR_CONFIG[c].dot }}
                aria-label={TAB_GROUP_COLOR_CONFIG[c].label}
                aria-pressed={isSelected}
                onClick={() => setColor(c)}
              />
            );
          })}
        </div>
        <div className={styles["editor-actions"]}>
          <button type="button" className={styles["editor-btn"]} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={cx(styles["editor-btn"], styles["editor-btn-primary"])}
            onClick={handleSave}
          >
            {saveLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

/* -------------------------------------------------------------- ledger row */

interface SessionLedgerRowProps {
  variant: "band" | "popover";
  tab: PrRefPayload;
  index: number;
  active: boolean;
  selected: boolean;
  payload: PrActivityPayload | undefined;
  tabChecks: PrChecksPayload | undefined;
  mark: LastSeenMark | undefined;
  viewerLogin: string | null | undefined;
  identity: PrIdentity | undefined;
  position: number | undefined;
  indented: boolean;
  railColor: string | undefined;
  tabGroups: readonly TabGroupRecord[];
  isInCustomGroup: boolean;
  showCheckbox: boolean;
  showUpdatedAge: boolean;
  showCloseButton: boolean;
  hoverDelayMs: number;
  group: TabGroup;
  besideOf?: RefObject<HTMLElement | null>;
  onCardOpenChange: (key: string, open: boolean) => void;
  onToggleSelect?: (key: string, shiftKey: boolean) => void;
  onStartDrag: (
    event: ReactPointerEvent<HTMLElement>,
    options: { draggedKey: string; isGroup: boolean; group: TabGroup },
  ) => void;
  onActivate: (tab: PrRefPayload) => void;
  onClose: (tab: PrRefPayload, keyboard: boolean, index: number) => void;
}

const SessionLedgerRow = memo(
  ({
    variant,
    tab,
    index,
    active,
    selected,
    payload,
    tabChecks,
    mark,
    viewerLogin,
    identity,
    position,
    indented,
    railColor,
    tabGroups,
    isInCustomGroup,
    showCheckbox,
    showUpdatedAge,
    showCloseButton,
    hoverDelayMs,
    group,
    besideOf,
    onCardOpenChange,
    onToggleSelect,
    onStartDrag,
    onActivate,
    onClose,
  }: SessionLedgerRowProps): ReactNode => {
    const key = prTabKey(tab);
    const act = tabActivity(payload, mark, viewerLogin);
    const { kind } = act;
    const since = sessionSince(payload, mark, viewerLogin);
    const checks = isTrackedActivity(payload) ? payload?.checksOverall : undefined;
    const tabTitle = (isTrackedActivity(payload) ? payload?.title : undefined) ?? identity?.title;
    const state = sessionRowState(identity, payload, tabChecks);
    const fullRef = sessionTitle(tab);
    const ariaLabel = sessionAriaLabel(tab, tabTitle, act, state);

    const mainButton = (
      <button
        type="button"
        className={cx(styles["sessions-row-main"], "session-list-row")}
        data-sessions-part="row-main"
        data-session-list-row="true"
        aria-current={active ? "true" : undefined}
        aria-label={ariaLabel}
        onDragStart={(event) => event.preventDefault()}
        onClick={() => onActivate(tab)}
      >
        <span className={styles["sessions-row-dot"]} aria-hidden="true">
          {kind ? (
            <span className={`pr-tab-dot pr-tab-dot-${kind}`} />
          ) : active ? (
            <span className={styles["sessions-row-active-dot"]} />
          ) : null}
        </span>
        <span
          className={cx(
            styles["row-ref"],
            "pr-tab-ref",
            variant === "band" ? "session-list-row-ref" : "sessions-row-ref",
          )}
        >
          {sessionLabel(tab)}
        </span>
        <span className={styles["sessions-row-title-wrap"]}>
          {position !== undefined && (
            <span className={styles["layer"]} aria-label={`Layer ${position}`}>
              {position}
            </span>
          )}
          <span className={styles["sessions-row-title"]}>{tabTitle ?? fullRef}</span>
          <SessionStateBadge state={state} />
        </span>
        <SessionSinceView since={since} />
        <SessionChecksIcon state={checks} />
        {showUpdatedAge && (
          <span className={styles["updated"]}>
            {identity?.updatedAt ? shortTime(identity.updatedAt) : ""}
          </span>
        )}
      </button>
    );

    return (
      <li
        className={cx(
          styles["sessions-row"],
          active && styles["active"],
          indented && styles["stack-group-member"],
        )}
        style={railColor ? { "--rail": railColor } : undefined}
        {...(selected ? { "data-selected": "" } : {})}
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
            event.target.closest(
              'button:not([data-sessions-part="row-main"]), input[type="checkbox"]',
            )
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
        {showCheckbox && (
          <input
            type="checkbox"
            className={styles["row-checkbox"]}
            aria-label={`Select ${fullRef}`}
            checked={selected}
            onChange={(e) => {
              const shiftKey = "shiftKey" in e.nativeEvent && Boolean(e.nativeEvent.shiftKey);
              onToggleSelect?.(key, shiftKey);
            }}
          />
        )}
        {variant === "popover" ? (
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
            besideOf={besideOf}
            onOpenChange={(open) => onCardOpenChange(key, open)}
          >
            {mainButton}
          </Tooltip>
        ) : (
          <Tooltip content={<SessionRowTip refText={fullRef} title={tabTitle} act={act} />}>
            {mainButton}
          </Tooltip>
        )}
        <SessionSubmenu
          triggerClassName={styles["sessions-row-menu-btn"]}
          triggerAriaLabel={`Actions for ${fullRef}`}
          triggerChildren={ROW_MENU_ICON}
        >
          <SessionRowMenuItems
            tab={tab}
            tabTitle={tabTitle}
            headRefName={identity?.headRefName}
            tabGroups={tabGroups}
            isInCustomGroup={isInCustomGroup}
            onClose={() => onClose(tab, false, index)}
          />
        </SessionSubmenu>
        {showCloseButton && (
          <Tooltip
            content={`Close ${fullRef}`}
            layer="popover"
            placement="beside"
            besideOf={besideOf}
          >
            <button
              type="button"
              className={styles["sessions-row-close"]}
              data-sessions-part="close"
              aria-label={`Close ${fullRef}`}
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab, event.detail === 0, index);
              }}
            >
              {CLOSE_ICON}
            </button>
          </Tooltip>
        )}
      </li>
    );
  },
);
SessionLedgerRow.displayName = "SessionLedgerRow";

/* ----------------------------------------------------------- SessionLedger */

export interface SessionLedgerSelection {
  selectedKeys: ReadonlySet<string>;
  onToggleSelect: (key: string, shiftKey: boolean) => void;
}

export interface SessionLedgerActions {
  handleKeyDown: (event: KeyboardEvent<HTMLElement>) => boolean;
}

export interface SessionLedgerProps {
  variant: "band" | "popover";
  activePr: PrRefPayload | null;
  commitTabs?: readonly CommitTab[];
  activeCommit?: CommitTab | null;
  selection?: SessionLedgerSelection;
  showUpdatedAge?: boolean;
  showCloseButton?: boolean;
  besideOf?: RefObject<HTMLElement | null>;
  actionsRef?: RefObject<SessionLedgerActions | null>;
  emptyMessage?: ReactNode;
  listClassName?: string;
  onActivatePr: (tab: PrRefPayload, identity: PrIdentity | undefined) => void;
  onActivateCommit?: (commit: CommitTab) => void;
  onAnnounceMove?: (tab: PrRefPayload, toDisplayIndex: number, total: number) => void;
  onAllRowsClosedFocusFallback?: () => void;
}

/**
 * The single grouped session ledger shared by the Browse dashboard (`SessionList`)
 * and the toolbar session popper (`SessionsMenu`). Owns group headers, rails,
 * inline group rename, PR rows, standalone commit rows, drag-and-drop reorder,
 * and display-space keyboard chord reordering (`⌥⇧↑/↓/←/→`).
 */
export const SessionLedger = ({
  variant,
  activePr,
  commitTabs = [],
  activeCommit = null,
  selection,
  showUpdatedAge = false,
  showCloseButton = false,
  besideOf,
  actionsRef,
  emptyMessage,
  listClassName,
  onActivatePr,
  onActivateCommit,
  onAnnounceMove,
  onAllRowsClosedFocusFallback,
}: SessionLedgerProps): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const pr = useUi((state) => state.pr);
  const identities = useUi((state) => state.identities);
  const tabGroups = useUi((state) => state.tabGroups);
  const collapsedStackKeys = useUi((state) => state.collapsedStackKeys);
  const lastSeen = useUi((state) => state.lastSeen);
  const viewerLogin = useStripViewerLogin(tabs, pr ? prTabKey(pr) : null);
  // Read-only view of the activity poll the window already runs for every open tab.
  const activityQueryOpts = useMemo(() => ({ ...activityQuery(tabs), enabled: false }), [tabs]);
  const activity = useQuery(activityQueryOpts).data;
  const checksMap = useGroupStatusChecks(tabs);
  const sessionsMap = useGroupStatusSessions(tabs);

  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const refocusHeaderKeyRef = useRef<string | null>(null);
  const refocusKeyRef = useRef<string | null>(null);
  const focusIndexAfterCloseRef = useRef<number | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  const closeEditGroup = useCallback(() => {
    setEditingGroupId((prev) => {
      if (prev !== null) refocusHeaderKeyRef.current = prev;
      return null;
    });
  }, []);

  const groups = useMemo(
    () => groupTabs(tabs, identities, tabGroups, collapsedStackKeys),
    [tabs, identities, tabGroups, collapsedStackKeys],
  );
  const displayTabs = useMemo(
    () => groups.flatMap((group) => (group.collapsed ? [] : group.tabs)),
    [groups],
  );

  const { hoverDelayMs, onCardOpenChange } = useWarmHoverDelay();

  // Restore focus after drag/keyboard reorder, close, or inline group-editor dismissal
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (refocusHeaderKeyRef.current) {
      const headerKey = refocusHeaderKeyRef.current;
      refocusHeaderKeyRef.current = null;
      const headerEl = list.querySelector<HTMLElement>(
        `[data-group-header-key="${headerKey}"], [data-group-header-id="${headerKey}"], [data-stack-group-key="${headerKey}"]`,
      );
      headerEl?.focus();
      return;
    }
    if (refocusKeyRef.current) {
      const key = refocusKeyRef.current;
      refocusKeyRef.current = null;
      const row = list.querySelector<HTMLElement>(`[data-session-key="${key}"]`);
      row?.querySelector<HTMLElement>('[data-sessions-part="row-main"]')?.focus();
      return;
    }
    if (focusIndexAfterCloseRef.current !== null) {
      const index = focusIndexAfterCloseRef.current;
      focusIndexAfterCloseRef.current = null;
      const mains = Array.from(
        list.querySelectorAll<HTMLElement>('[data-sessions-part="row-main"]'),
      );
      if (mains.length === 0) {
        onAllRowsClosedFocusFallback?.();
        return;
      }
      mains[Math.min(index, mains.length - 1)]?.focus();
    }
  }, [tabs, commitTabs, editingGroupId, onAllRowsClosedFocusFallback]);

  const { startDrag, isClickSuppressed } = useListDrag({
    containerRef: listRef,
    groups,
    tabs,
    dropBeforeClass: styles["drop-before"] ?? "drop-before",
    dropAfterClass: styles["drop-after"] ?? "drop-after",
    draggingClass: styles["dragging"] ?? "dragging",
    onAnnounceMove: (draggedKey, toDisplayIndex, total) => {
      if (!onAnnounceMove) return;
      const moved = tabs.find((t) => prTabKey(t) === draggedKey);
      if (moved) onAnnounceMove(moved, toDisplayIndex, total);
    },
    onRestoreFocus: (key, isGroup) => {
      if (isGroup) refocusHeaderKeyRef.current = key;
      else refocusKeyRef.current = key;
    },
  });

  const handleActivate = useCallback(
    (tab: PrRefPayload): void => {
      const key = prTabKey(tab);
      if (isClickSuppressed(key)) return;
      onActivatePr(tab, useUi.getState().identities[key]);
    },
    [isClickSuppressed, onActivatePr],
  );

  const handleClose = useCallback((tab: PrRefPayload, keyboard: boolean, index: number): void => {
    if (keyboard) {
      focusIndexAfterCloseRef.current = index;
    }
    closeTab(tab);
  }, []);

  const handleGroupHeaderKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>, groupKey: string, isCollapsed?: boolean): void => {
      if (
        matchesShortcut(event, "sessions.moveUp") ||
        matchesShortcut(event, "sessions.moveDown")
      ) {
        event.preventDefault();
        event.stopPropagation();
        refocusHeaderKeyRef.current = groupKey;
        moveGroup(groupKey, matchesShortcut(event, "sessions.moveDown") ? "down" : "up");
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        const customGroup = tabGroups.find((g) => g.id === groupKey || g.name === groupKey);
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
          const customGroup = tabGroups.find((g) => g.id === groupKey || g.name === groupKey);
          if (customGroup) {
            setTabGroupCollapsed(customGroup.id, false);
          } else {
            setStackGroupCollapsed(groupKey, false);
          }
        } else {
          const group = groups.find((g) => g.key === groupKey || (g.id && g.id === groupKey));
          const firstTab = group?.tabs[0];
          if (firstTab && listRef.current) {
            const row = listRef.current.querySelector<HTMLElement>(
              `[data-session-key="${prTabKey(firstTab)}"]`,
            );
            row?.querySelector<HTMLElement>('[data-sessions-part="row-main"]')?.focus();
          }
        }
        return;
      }
      if (event.key === "ArrowLeft" && !isCollapsed) {
        event.preventDefault();
        event.stopPropagation();
        const customGroup = tabGroups.find((g) => g.id === groupKey || g.name === groupKey);
        if (customGroup) {
          setTabGroupCollapsed(customGroup.id, true);
        } else {
          setStackGroupCollapsed(groupKey, true);
        }
      }
    },
    [groups, tabGroups],
  );

  const handleLedgerKeyDown = (event: KeyboardEvent<HTMLElement>): boolean => {
    if (
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      document.querySelector('[data-surface="menu"]') !== null
    ) {
      return false;
    }

    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (
      matchesShortcut(event, "sessions.removeFromGroup") ||
      matchesShortcut(event, "sessions.joinGroupAbove")
    ) {
      event.preventDefault();
      event.stopPropagation();
      const rowEl = activeEl?.closest<HTMLElement>("[data-session-key]");
      const key = rowEl?.dataset.sessionKey;
      if (!key) return true;

      if (matchesShortcut(event, "sessions.removeFromGroup")) {
        removeTabFromGroup(key);
        refocusKeyRef.current = key;
        return true;
      }
      const groupIdx = groups.findIndex((g) => g.tabs.some((t) => prTabKey(t) === key));
      if (groupIdx > 0) {
        const aboveGroup = groups[groupIdx - 1];
        if (aboveGroup?.kind === "custom" && aboveGroup.id) {
          addTabsToGroup(aboveGroup.id, [key]);
          refocusKeyRef.current = key;
        } else if (aboveGroup) {
          createTabGroup([...aboveGroup.tabs.map(prTabKey), key], "New group");
          refocusKeyRef.current = key;
        }
      }
      return true;
    }

    if (
      event.key === "ArrowLeft" &&
      !event.altKey &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      const rowEl = activeEl?.closest<HTMLElement>("[data-session-key]");
      const key = rowEl?.dataset.sessionKey;
      if (key) {
        const group = groups.find((g) => g.tabs.some((t) => prTabKey(t) === key));
        if (group && (group.kind === "custom" || group.stack !== undefined)) {
          event.preventDefault();
          event.stopPropagation();
          const headerEl = listRef.current?.querySelector<HTMLElement>(
            `[data-group-header-key="${group.key}"], [data-group-header-id="${group.id ?? group.key}"], [data-stack-group-key="${group.key}"]`,
          );
          headerEl?.focus();
          return true;
        }
      }
      return false;
    }

    if (matchesShortcut(event, "sessions.moveDown") || matchesShortcut(event, "sessions.moveUp")) {
      event.preventDefault();
      event.stopPropagation();
      const delta = matchesShortcut(event, "sessions.moveDown") ? 1 : -1;
      const groupHeaderEl = activeEl?.closest<HTMLElement>(
        "[data-group-header-id], [data-group-header-key], [data-stack-group-key]",
      );
      if (groupHeaderEl) {
        const targetKey =
          groupHeaderEl.dataset.groupHeaderKey ??
          groupHeaderEl.dataset.groupHeaderId ??
          groupHeaderEl.dataset.stackGroupKey;
        if (targetKey) {
          refocusHeaderKeyRef.current = targetKey;
          moveGroup(targetKey, delta === 1 ? "down" : "up");
        }
        return true;
      }

      const rowEl = activeEl?.closest<HTMLElement>("[data-session-key]");
      const key = rowEl?.dataset.sessionKey;
      if (!key) return true;
      const index = displayTabs.findIndex((t) => prTabKey(t) === key);
      if (index === -1) return true;
      const movedTab = displayTabs[index];

      const group = groups.find((g) => g.tabs.some((t) => prTabKey(t) === key));
      if ((group?.kind === "custom" || group?.stack !== undefined) && group.tabs.length > 1) {
        const neighbour = groups[groups.indexOf(group) + delta];
        if (!neighbour) return true;
        const keys = group.tabs.map(prTabKey);
        const keySet = new Set(keys);
        const anchor = delta === 1 ? neighbour.tabs[neighbour.tabs.length - 1] : neighbour.tabs[0];
        if (!anchor) return true;
        const anchorAt = displayTabs
          .filter((t) => !keySet.has(prTabKey(t)))
          .findIndex((t) => prTabKey(t) === prTabKey(anchor));
        if (anchorAt === -1) return true;
        refocusKeyRef.current = key;
        const landed = commitSessionDisplayMove({
          keys,
          at: delta === 1 ? anchorAt + 1 : anchorAt,
          moved: movedTab,
          displayTabs,
          tabs,
        });
        if (landed !== null && movedTab) {
          onAnnounceMove?.(movedTab, landed, displayTabs.length);
        }
        return true;
      }

      const target = index + delta;
      if (target < 0 || target >= displayTabs.length) return true;
      const targetKey = prTabKey(displayTabs[target]!);
      const targetAt = displayTabs
        .filter((t) => prTabKey(t) !== key)
        .findIndex((t) => prTabKey(t) === targetKey);
      if (targetAt === -1) return true;
      refocusKeyRef.current = key;
      const landed = commitSessionDisplayMove({
        keys: [key],
        at: delta === 1 ? targetAt + 1 : targetAt,
        moved: movedTab,
        displayTabs,
        tabs,
      });
      if (landed !== null && movedTab) {
        onAnnounceMove?.(movedTab, landed, displayTabs.length);
      }
      return true;
    }

    if (
      variant === "band" &&
      (matchesShortcut(event, "sessions.nextRow") || matchesShortcut(event, "sessions.prevRow"))
    ) {
      const list = listRef.current;
      if (!list) return false;
      const focusables = Array.from(
        list.querySelectorAll<HTMLElement>(
          '[data-sessions-part="group-header"], [data-sessions-part="row-main"]',
        ),
      );
      if (focusables.length === 0) return false;
      event.preventDefault();
      event.stopPropagation();
      const currentIdx = activeEl ? focusables.indexOf(activeEl) : -1;
      const base = currentIdx === -1 ? 0 : currentIdx;
      const next = matchesShortcut(event, "sessions.nextRow")
        ? (base + 1) % focusables.length
        : (base - 1 + focusables.length) % focusables.length;
      focusables[next]?.focus();
      return true;
    }

    return false;
  };

  if (actionsRef) {
    actionsRef.current = { handleKeyDown: handleLedgerKeyDown };
  }

  const isEmpty = groups.length === 0 && commitTabs.length === 0;
  const showCheckbox = selection !== undefined;

  return (
    <ul
      className={cx(
        styles["ledger-list"],
        "session-list-items",
        showCheckbox && styles["with-checkbox"],
        selection && selection.selectedKeys.size > 0 && styles["selecting"],
        listClassName,
      )}
      ref={listRef}
      role="list"
      data-session-ledger=""
      onKeyDown={handleLedgerKeyDown}
    >
      {isEmpty && emptyMessage !== undefined && (
        <li className={styles["ledger-empty"]}>{emptyMessage}</li>
      )}
      {groups.map((group) => {
        const inGroup = group.kind === "custom" || Boolean(group.stack);
        const railColor = groupRailColor(group);
        const counts = inGroup
          ? computeGroupStatusCounts(group.tabs, identities, checksMap, sessionsMap, activity)
          : null;
        const groupUnseen = inGroup
          ? group.tabs.reduce(
              (acc, tab) =>
                acc +
                tabActivity(activity?.[prTabKey(tab)], lastSeen[prTabKey(tab)], viewerLogin)
                  .unseenCount,
              0,
            )
          : 0;

        return (
          <Fragment key={group.key}>
            {group.kind === "custom" && counts && (
              <li
                className={cx(styles["group-header"], styles["tab-group-header"])}
                style={{ "--rail": railColor }}
                tabIndex={0}
                data-sessions-part="group-header"
                data-group-header-id={group.id}
                data-group-header-key={group.key}
                data-drag-item={group.id ?? group.key}
                data-drag-kind="header"
                data-drag-group={group.key}
                data-drag-group-kind="custom"
                {...(group.id ? { "data-drag-group-id": group.id } : {})}
                {...(group.collapsed ? { "data-drag-collapsed": "" } : {})}
                data-testid={`group-header-${group.id}`}
                onPointerDown={(e) => {
                  if (e.target instanceof Element && e.target.closest("button, a, input")) return;
                  startDrag(e, { draggedKey: group.id ?? group.key, isGroup: true, group });
                }}
                onKeyDown={(e) =>
                  handleGroupHeaderKeyDown(e, group.id ?? group.key, group.collapsed)
                }
              >
                <div className={styles["group-header-left"]}>
                  <button
                    type="button"
                    className={styles["group-collapse-btn"]}
                    aria-label={group.collapsed ? `Expand ${group.name}` : `Collapse ${group.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (group.id) setTabGroupCollapsed(group.id, !group.collapsed);
                    }}
                  >
                    {group.collapsed ? (
                      <ChevronRight size={14} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={14} aria-hidden="true" />
                    )}
                  </button>
                  <span className={styles["group-mark"]} aria-hidden="true">
                    <span className={styles["group-color-dot"]} />
                  </span>
                  <span className={styles["group-title"]}>{group.name}</span>
                  <span className={styles["group-meta"]}>
                    {group.tabs.length === 1 ? "1 session" : `${group.tabs.length} sessions`}
                  </span>
                  {groupUnseen > 0 && (
                    <span className={styles["group-news"]}>{groupUnseen} new</span>
                  )}
                  <GroupStatusPills counts={counts} />
                  <GroupRulePills branch={group.branch} title={group.title} />
                </div>
                <SessionSubmenu
                  triggerClassName={styles["group-menu-btn"]}
                  triggerAriaLabel={`Actions for group ${group.name}`}
                  triggerChildren={ROW_MENU_ICON}
                >
                  <CustomGroupMenuItems
                    group={group}
                    activePr={pr}
                    onEdit={() => setEditingGroupId(group.id ?? null)}
                    onActivateTab={handleActivate}
                  />
                </SessionSubmenu>
              </li>
            )}

            {editingGroupId !== null && editingGroupId === group.id && (
              <li className={styles["group-editor-item"]} style={{ "--rail": railColor }}>
                <GroupEditor
                  key={group.id}
                  ariaLabel="Edit group"
                  initialName={group.name ?? ""}
                  initialColor={group.color}
                  saveLabel="Save"
                  onCancel={closeEditGroup}
                  onSave={(name, color) => {
                    if (group.id) renameTabGroup(group.id, name, color);
                    closeEditGroup();
                  }}
                />
              </li>
            )}

            {group.stack && counts && (
              <li
                className={cx(styles["group-header"], styles["stack-group-header"])}
                style={{ "--rail": railColor }}
                tabIndex={0}
                data-sessions-part="group-header"
                data-stack-group-key={group.key}
                data-drag-item={group.key}
                data-drag-kind="header"
                data-drag-group={group.key}
                data-drag-group-kind="stack"
                {...(group.collapsed ? { "data-drag-collapsed": "" } : {})}
                data-testid={`stack-group-header-${group.key}`}
                onPointerDown={(e) => {
                  if (e.target instanceof Element && e.target.closest("button, a, input")) return;
                  startDrag(e, { draggedKey: group.key, isGroup: true, group });
                }}
                onKeyDown={(e) => handleGroupHeaderKeyDown(e, group.key, group.collapsed)}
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
                    onClick={(e) => {
                      e.stopPropagation();
                      setStackGroupCollapsed(group.key, !group.collapsed);
                    }}
                  >
                    {group.collapsed ? (
                      <ChevronRight size={14} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={14} aria-hidden="true" />
                    )}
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
                  {groupUnseen > 0 && (
                    <span className={styles["group-news"]}>{groupUnseen} new</span>
                  )}
                  <GroupStatusPills counts={counts} />
                </div>
                <SessionSubmenu
                  triggerClassName={styles["group-menu-btn"]}
                  triggerAriaLabel={`Actions for Stack #${group.stack.number}`}
                  triggerChildren={ROW_MENU_ICON}
                >
                  <StackGroupMenuItems groupKey={group.key} />
                </SessionSubmenu>
              </li>
            )}

            {!group.collapsed &&
              group.tabs.map((tab) => {
                const key = prTabKey(tab);
                const index = displayTabs.indexOf(tab);
                const position = inGroup ? identities[key]?.stack?.position : undefined;
                return (
                  <SessionLedgerRow
                    key={key}
                    variant={variant}
                    tab={tab}
                    index={index}
                    active={samePrRef(tab, activePr)}
                    selected={Boolean(selection?.selectedKeys.has(key))}
                    payload={activity?.[key]}
                    tabChecks={checksMap[key]}
                    mark={lastSeen[key]}
                    viewerLogin={viewerLogin}
                    identity={identities[key]}
                    position={position}
                    indented={inGroup}
                    railColor={inGroup ? railColor : undefined}
                    tabGroups={tabGroups}
                    isInCustomGroup={group.kind === "custom"}
                    showCheckbox={showCheckbox}
                    showUpdatedAge={showUpdatedAge}
                    showCloseButton={showCloseButton}
                    hoverDelayMs={hoverDelayMs}
                    group={group}
                    besideOf={besideOf}
                    onCardOpenChange={onCardOpenChange}
                    onToggleSelect={selection?.onToggleSelect}
                    onStartDrag={startDrag}
                    onActivate={handleActivate}
                    onClose={handleClose}
                  />
                );
              })}
          </Fragment>
        );
      })}
      {commitTabs.map((c, commitIdx) => {
        const isActive = activeCommit?.tab === c.tab;
        const shortOid = c.oid.slice(0, 7);
        const commitLabel = `${c.owner}/${c.repo} @ ${shortOid}`;
        return (
          <li
            key={c.tab}
            className={cx(styles["commit-row"], isActive && styles["active"])}
            data-commit-tab={c.tab}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                closeCommitSession(c);
              }
            }}
          >
            <button
              type="button"
              className={styles["sessions-row-main"]}
              data-sessions-part="row-main"
              aria-current={isActive ? "true" : undefined}
              aria-label={`Commit ${commitLabel}`}
              onClick={() => onActivateCommit?.(c)}
            >
              <span className={styles["sessions-row-dot"]} aria-hidden="true">
                <GitCommit size={13} className={styles["commit-row-icon"]} />
              </span>
              <span className={styles["commit-row-ref"]}>{commitLabel}</span>
              <span className={styles["commit-row-badge"]}>commit</span>
            </button>
            <Tooltip
              content={`Close commit ${shortOid}`}
              layer="popover"
              placement="beside"
              besideOf={besideOf}
            >
              <button
                type="button"
                className={styles["sessions-row-close"]}
                data-sessions-part="close"
                aria-label={`Close commit ${shortOid}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (e.detail === 0) {
                    focusIndexAfterCloseRef.current = displayTabs.length + commitIdx;
                  }
                  closeCommitSession(c);
                }}
              >
                {CLOSE_ICON}
              </button>
            </Tooltip>
          </li>
        );
      })}
    </ul>
  );
};
