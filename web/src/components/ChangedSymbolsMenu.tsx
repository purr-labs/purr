import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type {
  ChangedSymbol,
  ChangedSymbolStatus,
  FileSymbolsPayload,
  FileView,
  SymbolPath,
} from "@purr/api-types";
import {
  changedLeafCount,
  firstChangedLine,
  formatHunkSymbolName,
  formatSymbolKind,
  unchangedSymbols,
} from "@purr/symbols";
import { css, cva } from "styled-system/css";
import { Popover } from "@/ui";

import { jumpToSymbolLine } from "../actions.ts";
import { isSplitClick } from "../lib/clicks.ts";
import { isMarkdownFilename, isMermaidFilename, isSvgFilename } from "../lib/diff.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { isSubsequence } from "../lib/fuzzy.ts";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";
import { pointerMoved } from "../lib/pointerMoved.ts";
import { fileCoverage, progressLabel, symbolProgress } from "../lib/reviewProgress.ts";
import { scopeRevs } from "../lib/scope.ts";
import { prKey } from "../queries/keys.ts";
import { useMarks } from "../queries/marks.ts";
import { extractSessionContext, SessionContext, useSession } from "../queries/session.ts";
import { useFileSymbols } from "../queries/symbols.ts";
import { shortcutText, withShortcut } from "../lib/shortcuts.ts";
import { symbolsIn, type StopView } from "../lib/walkPart.ts";
import { useDocumentStop } from "../shownStop.ts";
import { useUi } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";

const symCrumbClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  flexShrink: "[1000000000]",
  minWidth: "[58px]",
  overflow: "clip",
  overflowClipMargin: "[4px]",
  "@container jumpbar (max-width: 760px)": {
    display: "none",
  },
});

const sepcClass = css({
  color: "text.muted",
  userSelect: "none",
  fontSize: "caption",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  flex: "none",
});

const symBtnClass = css({
  position: "relative",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "4",
  paddingBlock: "0",
  paddingInline: "1",
  borderRadius: "sm",
  height: "[20px]",
  whiteSpace: "nowrap",
  maxWidth: "[180px]",
  flexShrink: "[1]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  border: "none",
  background: "transparent",
  color: "text",
  font: "[inherit]",
  fontSize: "caption",
  cursor: "pointer",
  "&:hover, &[data-state='open']": {
    background: "control.bg",
    color: "text",
  },
});

const symIconClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: "[14px]",
  height: "[14px]",
  borderRadius: "sm",
  background: "control.bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  color: "text.muted",
  fontFamily: "mono",
  fontSize: "small",
  fontStyle: "italic",
  fontWeight: "semibold",
  lineHeight: "[1]",
  flex: "none",
});

const symSegLabelClass = css({
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const caretClass = css({
  display: "inline-block",
  width: "[0]",
  height: "[0]",
  borderLeftWidth: "[3px]",
  borderLeftStyle: "solid",
  borderLeftColor: "transparent",
  borderRightWidth: "[3px]",
  borderRightStyle: "solid",
  borderRightColor: "transparent",
  borderTopWidth: "[4px]",
  borderTopStyle: "solid",
  borderTopColor: "text.muted",
  flex: "none",
});

const popoverLayerClass = css({
  zIndex: "popoverLayer",
});

const symPopupClass = css({
  minWidth: "[340px]",
  maxWidth: "[480px]",
  maxHeight: "[420px]",
  display: "flex",
  flexDirection: "column",
  padding: "3",
  borderRadius: "md",
  zIndex: "hovercard",
  fontSize: "caption",
  color: "text",
  outline: "[none]",
});

const symFilterRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  paddingBlock: "2",
  paddingInline: "4",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  borderRadius: "sm",
  background: "bg",
  flex: "none",
  "&:focus-within": {
    borderColor: "accent",
  },
});

const symFilterInputClass = css({
  flex: "[1]",
  minWidth: "[0]",
  border: "none",
  background: "transparent",
  color: "text",
  font: "[inherit]",
  fontSize: "caption",
  outline: "[none]",
  padding: "0",
  "&::placeholder": {
    color: "text.muted",
  },
});

const symFilterKbdClass = css({
  flex: "none",
  fontFamily: "sans",
  fontSize: "small",
  color: "text.muted",
  userSelect: "none",
});

const menuLabelClass = css({
  paddingBlockStart: "4",
  paddingBlockEnd: "2",
  paddingInline: "4",
  fontSize: "small",
  fontWeight: "semibold",
  color: "text.muted",
});

const symListClass = css({
  overflowY: "auto",
  minHeight: "[0]",
  flex: "[1 1 auto]",
});

const symRowRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "3",
    paddingBlock: "2",
    paddingInline: "4",
    borderRadius: "sm",
    cursor: "pointer",
    userSelect: "none",
    outline: "[none]",
    width: "full",
    border: "none",
    background: "transparent",
    font: "[inherit]",
    color: "text",
    textAlign: "left",
    boxSizing: "border-box",
    transition: "[none]",
    "&[data-highlighted]": {
      background: "selection.quiet",
    },
    "&:focus, &:focus-visible": {
      background: "selection.quiet",
      outline: "[2px solid {colors.accent}]",
      // oxlint-disable-next-line @pandacss/prefer-token -- -2px inset outline offset preserves ChangedSymbolsMenu.module.css geometry
      outlineOffset: "[-2px]",
    },
  },
  variants: {
    muted: {
      true: {
        color: "text.muted",
      },
      false: {},
    },
  },
  defaultVariants: {
    muted: false,
  },
});

const symbolStatusBadgeRecipe = cva({
  base: {
    width: "[14px]",
    textAlign: "center",
    fontFamily: "mono",
    fontSize: "small",
    fontWeight: "semibold",
    display: "inline-block",
    flex: "none",
  },
  variants: {
    status: {
      added: { color: "green" },
      removed: { color: "red" },
      moved: { color: "text.muted" },
      modified: { color: "accent" },
    },
  },
});

const symMainClass = css({
  display: "flex",
  alignItems: "baseline",
  gap: "3",
  flex: "[1 1 auto]",
  minWidth: "[0]",
  overflow: "hidden",
});

const symNameRecipe = cva({
  base: {
    fontFamily: "mono",
    fontSize: "caption",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  variants: {
    movedAway: {
      true: {
        color: "text.muted",
        textDecoration: "line-through",
      },
      false: {},
    },
    muted: {
      true: {
        color: "text.muted",
      },
      false: {},
    },
  },
  defaultVariants: {
    movedAway: false,
    muted: false,
  },
});

const symNoteClass = css({
  color: "text.muted",
  fontSize: "small",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

/* The kind label never truncates: the symbol name shrinks first. */
const symKindClass = css({
  flex: "[0 0 auto]",
  color: "text.muted",
  fontSize: "small",
  whiteSpace: "nowrap",
});

const symRightClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "4.5",
  paddingInlineStart: "4",
  flex: "none",
});

const symLeftCountClass = css({
  fontSize: "small",
  fontVariantNumeric: "tabular-nums",
  color: "text.muted",
  whiteSpace: "nowrap",
});

const churnWidgetClass = css({
  position: "relative",
  flex: "none",
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  cursor: "default",
  whiteSpace: "nowrap",
});

const churnPlusClass = css({
  color: "green",
});

const churnMinusClass = css({
  color: "red",
});

const symEmptyClass = css({
  padding: "4",
  fontSize: "small",
  color: "text.muted",
  textAlign: "center",
});

const symUnchangedCaretClass = css({
  width: "[10px]",
  flex: "none",
  textAlign: "center",
  color: "text.muted",
});

const symUnchangedCountClass = css({
  flex: "none",
  fontSize: "small",
  fontWeight: "medium",
  color: "text.muted",
  whiteSpace: "nowrap",
});

const symUnchangedNamesClass = css({
  flex: "[1 1 auto]",
  minWidth: "[0]",
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const symMenuCountClass = css({
  flex: "none",
  fontSize: "small",
  color: "text.muted",
});

const menuSepWrapClass = css({
  paddingBlock: "2",
});

const menuSepClass = css({
  height: "[1px]",
  background: "hairline.soft",
});

const menuHintClass = css({
  paddingBlock: "2",
  paddingInline: "4",
  fontSize: "small",
  color: "text.muted",
});

let registeredToggle: (() => boolean) | null = null;

/** Toggles the changed-symbols menu when mounted and available (`⇧⌘O`). */
export const toggleChangedSymbolsMenu = (): boolean =>
  registeredToggle ? registeredToggle() : false;

const matchesSymbolFilter = (symPath: SymbolPath, query: string): boolean => {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const leaf = symPath[symPath.length - 1];
  if (
    leaf &&
    (isSubsequence(trimmed, leaf.name.toLowerCase()) ||
      isSubsequence(trimmed, formatSymbolKind(leaf.kind).toLowerCase()))
  )
    return true;
  const full = symPath.map((s) => s.name.toLowerCase()).join(" ");
  return isSubsequence(trimmed, full);
};

const renderStatusBadge = (status: ChangedSymbolStatus): ReactNode => {
  switch (status) {
    case "added":
      return (
        <span className={symbolStatusBadgeRecipe({ status: "added" })} data-symbol-status-badge="A">
          A
        </span>
      );
    case "removed":
      return (
        <span
          className={symbolStatusBadgeRecipe({ status: "removed" })}
          data-symbol-status-badge="D"
        >
          D
        </span>
      );
    case "movedAway":
      return (
        <span
          className={symbolStatusBadgeRecipe({ status: "moved" })}
          data-symbol-status-badge="movedAway"
          aria-label="Moved away"
        >
          ↷
        </span>
      );
    case "movedHere":
      return (
        <span
          className={symbolStatusBadgeRecipe({ status: "moved" })}
          data-symbol-status-badge="movedHere"
          aria-label="Moved here"
        >
          ↷
        </span>
      );
    case "modified":
    case "formattingOnly":
    default:
      return (
        <span
          className={symbolStatusBadgeRecipe({ status: "modified" })}
          data-symbol-status-badge="M"
        >
          M
        </span>
      );
  }
};

type MenuRow =
  | { kind: "changed"; item: ChangedSymbol }
  | { kind: "toggle" }
  | { kind: "unchanged"; symPath: SymbolPath };

type UnchangedExpansion = "auto" | "expanded" | "collapsed";

const EMPTY_CHANGED_SYMBOLS: readonly ChangedSymbol[] = [];

/**
 * True when `el` is connected and actually participates in layout (i.e. not
 * hidden by `display: none`, such as `@container jumpbar (max-width: 760px)`).
 */
const hasLayoutBox = (el: HTMLElement | null): boolean => {
  if (!el || !el.isConnected) return false;
  if (el.getClientRects().length === 0) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
};

/**
 * Resolves the popover anchor when opening via keyboard (`⇧⌘O`). When the
 * `x changed` trigger button is visible, returns `undefined` so Base UI anchors
 * to `<Popover.Trigger>` as usual. When the trigger is hidden by the narrow
 * jumpbar container query, falls back to `fallback` (the file breadcrumb) or
 * the nearest visible ancestor so the popover never opens anchorless at (0, 0).
 */
const resolvePopoverAnchor = (
  trigger: HTMLElement | null,
  fallback: HTMLElement | null,
): HTMLElement | undefined => {
  if (hasLayoutBox(trigger)) return undefined;
  if (fallback && hasLayoutBox(fallback)) return fallback;
  let cur = trigger?.parentElement ?? null;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (hasLayoutBox(cur)) return cur;
    cur = cur.parentElement;
  }
  return undefined;
};

export interface ChangedSymbolsMenuProps {
  path: string;
  file: (Pick<FileView, "generated" | "oldPath"> & Partial<Pick<FileView, "reviewed">>) | null;
  /** Visible element to anchor the popover to when the `x changed` trigger is hidden in narrow viewports. */
  fallbackAnchorRef?: React.RefObject<HTMLElement | null>;
  /** The stop of a walkthrough the file is shown in: only its lines are counted and gone to. */
  stop?: string;
}

export const ChangedSymbolsMenu = ({ stop, ...props }: ChangedSymbolsMenuProps): ReactNode => {
  const { path, file } = props;
  if (
    path === "" ||
    Boolean(file?.generated) ||
    isMarkdownFilename(path) ||
    isSvgFilename(path) ||
    isMermaidFilename(path)
  ) {
    return null;
  }
  return stop === undefined ? (
    <ChangedSymbolsMenuActive {...props} at={null} />
  ) : (
    <ChangedSymbolsMenuInStop {...props} stop={stop} />
  );
};

const ChangedSymbolsMenuInStop = ({
  stop,
  ...props
}: Omit<ChangedSymbolsMenuProps, "stop"> & { stop: string }): ReactNode => {
  const { at } = useDocumentStop(stop);
  return at?.isCurrent === true ? <ChangedSymbolsMenuActive {...props} at={at} /> : null;
};

const ChangedSymbolsMenuActive = ({
  path,
  file,
  fallbackAnchorRef,
  at,
}: Omit<ChangedSymbolsMenuProps, "stop"> & { at: StopView | null }): ReactNode => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const symbolsQueryResult = useFileSymbols(path);
  const payload = symbolsQueryResult.data;
  const changed = useMemo(() => {
    const all = payload?.changed ?? EMPTY_CHANGED_SYMBOLS;
    return at === null ? all : symbolsIn(at, path, all);
  }, [payload, at, path]);
  const hasChanged = changed.length > 0;
  const leafCount = useMemo(() => (changed.length > 0 ? changedLeafCount(changed) : 0), [changed]);

  useEffect(() => {
    setOpen((prev) => (prev ? false : prev));
  }, [path]);

  useEffect(() => {
    const unsubscribe = useUi.subscribe((state, prev) => {
      if (state.scope !== prev.scope || state.activeCommit?.oid !== prev.activeCommit?.oid) {
        setOpen((cur) => (cur ? false : cur));
      }
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!hasChanged) return undefined;
    const toggle = (): boolean => {
      setOpen((prev) => {
        const next = !prev;
        if (!next) {
          triggerRef.current?.focus();
        }
        return next;
      });
      return true;
    };
    registeredToggle = toggle;
    return () => {
      if (registeredToggle === toggle) {
        registeredToggle = null;
      }
    };
  }, [hasChanged]);

  if (!hasChanged) return null;

  return (
    <span className={symCrumbClass}>
      <span className={sepcClass}>›</span>
      <Popover.Root open={open} onOpenChange={setOpen} modal={false}>
        <Tooltip
          content={withShortcut("Changed symbols in this file", "pr.changedSymbols")}
          suppressed={open}
        >
          <Popover.Trigger
            ref={triggerRef}
            type="button"
            className={symBtnClass}
            aria-label="Changed symbols"
            data-testid="changed-symbols-trigger"
          >
            <span className={symIconClass} aria-hidden="true">
              f
            </span>
            <span className={symSegLabelClass}>{`${leafCount} changed`}</span>
            <span className={caretClass} />
          </Popover.Trigger>
        </Tooltip>
        {open && payload && (
          <ChangedSymbolsOpenPopup
            path={path}
            file={file}
            payload={payload}
            changed={changed}
            triggerRef={triggerRef}
            fallbackAnchorRef={fallbackAnchorRef}
            onClose={() => setOpen(false)}
          />
        )}
      </Popover.Root>
    </span>
  );
};

const ChangedSymbolsOpenPopup = ({
  path,
  file,
  payload,
  changed,
  triggerRef,
  fallbackAnchorRef,
  onClose,
}: {
  path: string;
  file: (Pick<FileView, "generated" | "oldPath"> & Partial<Pick<FileView, "reviewed">>) | null;
  payload: FileSymbolsPayload;
  /** Those of `payload` to list, with the lines of them that are shown as changed. */
  changed: readonly ChangedSymbol[];
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  fallbackAnchorRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const querySession = useSession().data;
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const targetPrKey = pr ? prKey(pr) : null;
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === targetPrKey && ctxSession);
  const session = querySession ?? (isMatch ? ctxSession : undefined);

  const [filter, setFilter] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [unchangedExpansion, setUnchangedExpansion] = useState<UnchangedExpansion>("auto");
  const [anchor, setAnchor] = useState<HTMLElement | undefined>(undefined);

  useLayoutEffect(() => {
    setAnchor(resolvePopoverAnchor(triggerRef.current, fallbackAnchorRef?.current ?? null));
  }, [triggerRef, fallbackAnchorRef]);

  const { data: marks } = useMarks(scope, { enabled: true, session });
  const unchanged = useMemo(
    () => unchangedSymbols(payload.oldOutline, payload.newOutline, payload.changed),
    [payload],
  );

  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // A new filter selects its top row, so the list starts at the top with it.
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [filter]);

  useEffect(() => {
    return pushDismissible(() => {
      onClose();
      triggerRef.current?.focus();
    });
  }, [onClose, triggerRef]);

  useLayoutEffect(() => {
    filterInputRef.current?.focus();
  }, []);

  const revs = session ? scopeRevs(session, scope) : null;
  const marksMatch =
    marks !== undefined && revs !== null && marks.base === revs.base && marks.head === revs.head;

  const coverage = useMemo(
    () =>
      fileCoverage(
        marksMatch ? marks : undefined,
        [path, ...(file?.oldPath ? [file.oldPath] : [])],
        file?.reviewed ?? false,
      ),
    [marksMatch, marks, path, file?.oldPath, file?.reviewed],
  );

  const filteredChanged = useMemo(
    () => changed.filter((item) => matchesSymbolFilter(item.path, filter)),
    [changed, filter],
  );

  const filteredUnchanged = useMemo(
    () => unchanged.filter((symPath) => matchesSymbolFilter(symPath, filter)),
    [unchanged, filter],
  );

  const hasFilter = filter.trim() !== "";
  const showUnchangedRows =
    unchangedExpansion === "expanded"
      ? true
      : unchangedExpansion === "collapsed"
        ? false
        : hasFilter;

  const baseId = useId();
  const listId = `${baseId}-list`;
  const optionId = (idx: number): string => `${baseId}-opt-${idx}`;

  const rows = useMemo<readonly MenuRow[]>(() => {
    const result: MenuRow[] = filteredChanged.map((item) => ({ kind: "changed", item }));
    if (filteredUnchanged.length > 0) {
      result.push({ kind: "toggle" });
      if (showUnchangedRows) {
        for (const symPath of filteredUnchanged) {
          result.push({ kind: "unchanged", symPath });
        }
      }
    }
    return result;
  }, [filteredChanged, filteredUnchanged, showUnchangedRows]);

  const activeIdx = rows.length > 0 ? Math.min(Math.max(0, activeIndex), rows.length - 1) : -1;
  const activeRow = activeIdx >= 0 ? rows[activeIdx] : undefined;
  const activeRowId = activeIdx >= 0 && rows.length > 0 ? optionId(activeIdx) : undefined;
  const toggleIdx = filteredChanged.length;

  const toggleUnchanged = useCallback((): void => {
    setUnchangedExpansion((prev) => {
      const isExpanded = prev === "expanded" ? true : prev === "collapsed" ? false : hasFilter;
      return isExpanded ? "collapsed" : "expanded";
    });
  }, [hasFilter]);

  const activateChanged = useCallback(
    (item: ChangedSymbol, split = false): void => {
      const target = firstChangedLine(item, payload.oldOutline, payload.newOutline);
      onClose();
      if (target) {
        jumpToSymbolLine(path, target.side, target.line, { split });
      } else {
        const leaf = item.path[item.path.length - 1];
        if (leaf) {
          jumpToSymbolLine(path, leaf.side, leaf.startLine, { split });
        }
      }
    },
    [path, payload.oldOutline, payload.newOutline, onClose],
  );

  const activateUnchanged = useCallback(
    (symPath: SymbolPath, split = false): void => {
      const leaf = symPath[symPath.length - 1];
      if (!leaf) return;
      onClose();
      jumpToSymbolLine(path, leaf.side, leaf.startLine, { split, widenContext: true });
    },
    [path, onClose],
  );

  const revealRow = (index: number): void => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-symbol-index="${index}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  };

  const selectOnPointerMove = (event: ReactMouseEvent, index: number): void => {
    if (pointerMoved(event)) setActiveIndex(index);
  };

  const onPopupKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      triggerRef.current?.focus();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (rows.length === 0) return;
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = (Math.max(0, activeIdx) + delta + rows.length) % rows.length;
      setActiveIndex(next);
      revealRow(next);
      if (event.target !== filterInputRef.current) {
        listRef.current?.querySelector<HTMLElement>(`[data-symbol-index="${next}"]`)?.focus();
      }
      return;
    }
    if (
      (event.key === "ArrowRight" || event.key === "ArrowLeft") &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      const fromFilterInput = event.target === filterInputRef.current;
      const targetEl =
        !fromFilterInput && event.target instanceof HTMLElement ? event.target : null;
      const isTargetToggle = targetEl?.getAttribute?.("data-testid") === "unchanged-symbols-toggle";
      const isTargetUnchanged = targetEl?.getAttribute?.("data-testid") === "unchanged-symbol-row";
      const isToggle = isTargetToggle || (!isTargetUnchanged && activeRow?.kind === "toggle");
      const isUnchanged = isTargetUnchanged || (!isTargetToggle && activeRow?.kind === "unchanged");

      if (event.key === "ArrowRight") {
        if (isToggle || isUnchanged) {
          event.preventDefault();
          setUnchangedExpansion("expanded");
          return;
        }
      }
      if (event.key === "ArrowLeft") {
        if (isToggle) {
          event.preventDefault();
          setUnchangedExpansion("collapsed");
          return;
        }
        if (isUnchanged) {
          event.preventDefault();
          setUnchangedExpansion("collapsed");
          setActiveIndex(toggleIdx);
          revealRow(toggleIdx);
          if (!fromFilterInput) {
            listRef.current
              ?.querySelector<HTMLElement>(`[data-symbol-index="${toggleIdx}"]`)
              ?.focus();
          }
          return;
        }
      }
    }
    if (event.key === "Enter") {
      if (event.target !== filterInputRef.current) return;
      if (!activeRow) return;
      if (activeRow.kind === "changed") {
        event.preventDefault();
        activateChanged(activeRow.item, event.metaKey || event.ctrlKey);
      } else if (activeRow.kind === "toggle") {
        event.preventDefault();
        toggleUnchanged();
      } else if (activeRow.kind === "unchanged") {
        event.preventDefault();
        activateUnchanged(activeRow.symPath, event.metaKey || event.ctrlKey);
      }
    }
  };

  return (
    <Popover.Portal>
      <Popover.Positioner
        anchor={anchor}
        side="bottom"
        align="start"
        sideOffset={4}
        className={popoverLayerClass}
      >
        <Popover.Popup
          role="dialog"
          aria-label={`Changed symbols in ${path}`}
          data-symbols-menu=""
          data-testid="changed-symbols-menu"
          className={symPopupClass}
          initialFocus={() => {
            if (
              filterInputRef.current?.isConnected &&
              document.activeElement !== filterInputRef.current
            ) {
              filterInputRef.current.focus();
            }
            return false;
          }}
          finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : false)}
          onKeyDown={onPopupKeyDown}
        >
          <div className={symFilterRowClass}>
            <input
              {...NO_AUTOCORRECT}
              ref={filterInputRef}
              type="text"
              role="combobox"
              aria-expanded={true}
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={activeRowId}
              className={symFilterInputClass}
              placeholder="Filter symbols…"
              aria-label="Filter symbols"
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value);
                setActiveIndex(0);
                setUnchangedExpansion("auto");
              }}
            />
            <kbd className={symFilterKbdClass} aria-hidden="true">
              {shortcutText("pr.changedSymbols")}
            </kbd>
          </div>
          <div className={menuLabelClass}>{`Changed in ${path}`}</div>
          <div
            id={listId}
            ref={listRef}
            className={symListClass}
            role="listbox"
            aria-label="Changed symbols"
          >
            {filteredChanged.length === 0 ? (
              <div className={symEmptyClass}>No matching changed symbols</div>
            ) : (
              filteredChanged.map((item, idx) => {
                const leaf = item.path[item.path.length - 1];
                if (!leaf) return null;
                const depth = Math.max(0, item.path.length - 1);
                const { left } = symbolProgress(item, coverage);
                const isHighlighted = idx === activeIdx;
                const isMovedAway = item.status === "movedAway";
                const churnLabel = `${item.additions} addition${item.additions === 1 ? "" : "s"}, ${item.deletions} deletion${item.deletions === 1 ? "" : "s"}`;
                return (
                  <button
                    key={item.path
                      .map((s) => `${s.side}:${s.startLine}:${s.kind}:${s.name}`)
                      .join("\0")}
                    id={optionId(idx)}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-highlighted={isHighlighted ? "" : undefined}
                    data-symbol-index={idx}
                    data-symbol-depth={depth}
                    data-symbol-status={item.status}
                    data-symbol-name={leaf.name}
                    className={symRowRecipe()}
                    style={depth > 0 ? { paddingLeft: 8 + depth * 14 } : undefined}
                    onMouseMove={(event) => selectOnPointerMove(event, idx)}
                    onFocus={() => setActiveIndex(idx)}
                    onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
                      activateChanged(item, isSplitClick(event));
                    }}
                  >
                    <span className={symMainClass}>
                      {renderStatusBadge(item.status)}
                      <span className={symNameRecipe({ movedAway: isMovedAway })}>
                        {formatHunkSymbolName(leaf)}
                      </span>
                      <span className={symKindClass} data-testid="symbol-kind">
                        {formatSymbolKind(leaf.kind)}
                      </span>
                      {isMovedAway && item.movedTo && (
                        <span
                          className={symNoteClass}
                          title={`${item.movedTo.path}:${item.movedTo.line}`}
                          data-testid="symbol-moved-to"
                        >{`→ ${item.movedTo.path}:${item.movedTo.line}`}</span>
                      )}
                      {item.status === "movedHere" && item.movedFrom && (
                        <span
                          className={symNoteClass}
                          title={`${item.movedFrom.path}:${item.movedFrom.line}`}
                          data-testid="symbol-moved-from"
                        >{`← ${item.movedFrom.path}:${item.movedFrom.line}`}</span>
                      )}
                      {item.status === "formattingOnly" && (
                        <span className={symNoteClass}>formatting only</span>
                      )}
                    </span>
                    <span className={symRightClass}>
                      {left > 0 && (
                        <span className={symLeftCountClass} data-testid="symbol-left-count">
                          {progressLabel(left)}
                        </span>
                      )}
                      <span className={churnWidgetClass} aria-label={churnLabel}>
                        {item.additions > 0 && (
                          <span className={churnPlusClass}>+{item.additions}</span>
                        )}
                        {item.additions > 0 && item.deletions > 0 && " "}
                        {item.deletions > 0 && (
                          <span className={churnMinusClass}>−{item.deletions}</span>
                        )}
                      </span>
                    </span>
                  </button>
                );
              })
            )}
            {filteredUnchanged.length > 0 && (
              <>
                <div className={menuSepWrapClass}>
                  <div className={menuSepClass} />
                </div>
                <button
                  id={optionId(toggleIdx)}
                  type="button"
                  role="option"
                  className={symRowRecipe({ muted: true })}
                  aria-expanded={showUnchangedRows}
                  aria-selected={toggleIdx === activeIdx}
                  data-highlighted={toggleIdx === activeIdx ? "" : undefined}
                  data-symbol-index={toggleIdx}
                  data-testid="unchanged-symbols-toggle"
                  onMouseMove={(event) => selectOnPointerMove(event, toggleIdx)}
                  onFocus={() => setActiveIndex(toggleIdx)}
                  onClick={() => {
                    setActiveIndex(toggleIdx);
                    toggleUnchanged();
                  }}
                >
                  <span className={symUnchangedCaretClass} aria-hidden="true">
                    {showUnchangedRows ? "▾" : "▸"}
                  </span>
                  <span className={symUnchangedCountClass}>
                    {`${filteredUnchanged.length} unchanged`}
                  </span>
                  <span className={symUnchangedNamesClass}>
                    {filteredUnchanged
                      .map((p) => {
                        const l = p[p.length - 1];
                        return l ? formatHunkSymbolName(l) : "";
                      })
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                </button>
                {showUnchangedRows &&
                  filteredUnchanged.map((symPath, idx) => {
                    const leaf = symPath[symPath.length - 1];
                    if (!leaf) return null;
                    const depth = Math.max(0, symPath.length - 1);
                    const rowIndex = toggleIdx + 1 + idx;
                    const isHighlighted = rowIndex === activeIdx;
                    return (
                      <button
                        key={`unchanged:${symPath
                          .map((s) => `${s.side}:${s.startLine}:${s.kind}:${s.name}`)
                          .join("\0")}`}
                        id={optionId(rowIndex)}
                        type="button"
                        role="option"
                        aria-selected={isHighlighted}
                        data-highlighted={isHighlighted ? "" : undefined}
                        data-symbol-index={rowIndex}
                        data-symbol-depth={depth}
                        data-symbol-name={leaf.name}
                        className={symRowRecipe()}
                        style={depth > 0 ? { paddingLeft: 8 + depth * 14 } : undefined}
                        data-testid="unchanged-symbol-row"
                        onMouseMove={(event) => selectOnPointerMove(event, rowIndex)}
                        onFocus={() => setActiveIndex(rowIndex)}
                        onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
                          activateUnchanged(symPath, isSplitClick(event));
                        }}
                      >
                        <span className={symMainClass}>
                          <span className={symNameRecipe({ muted: true })}>
                            {formatHunkSymbolName(leaf)}
                          </span>
                          <span className={symKindClass} data-testid="symbol-kind">
                            {formatSymbolKind(leaf.kind)}
                          </span>
                        </span>
                        <span className={symMenuCountClass}>{`:${leaf.startLine}`}</span>
                      </button>
                    );
                  })}
              </>
            )}
          </div>
          <div className={menuSepWrapClass}>
            <div className={menuSepClass} />
          </div>
          <div className={menuHintClass}>↑↓ move · ↵ jump · esc close</div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  );
};
