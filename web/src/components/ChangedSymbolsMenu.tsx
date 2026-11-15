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

import { jumpToSymbolLine } from "../actions.ts";
import { isSplitClick } from "../lib/clicks.ts";
import { cx } from "../lib/cx.ts";
import { isMarkdownFilename, isSvgFilename } from "../lib/diff.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { isSubsequence } from "../lib/fuzzy.ts";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";
import { fileCoverage, progressLabel, symbolProgress } from "../lib/reviewProgress.ts";
import { scopeRevs } from "../lib/scope.ts";
import { prKey } from "../queries/keys.ts";
import { useMarks } from "../queries/marks.ts";
import { extractSessionContext, SessionContext, useSession } from "../queries/session.ts";
import { useFileSymbols } from "../queries/symbols.ts";
import { shortcutText, withShortcut } from "../lib/shortcuts.ts";
import { useUi } from "../store.ts";
import { Popover } from "../ui/Popover/Popover.tsx";
import { Tooltip } from "./Tooltip.tsx";
import jb from "./JumpBar.module.css";
import searchStyles from "./SearchCrumbMenu.module.css";
import styles from "./ChangedSymbolsMenu.module.css";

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
        <span className="status status-dot status-added A" data-symbol-status-badge="A">
          A
        </span>
      );
    case "removed":
      return (
        <span className="status status-dot status-removed D" data-symbol-status-badge="D">
          D
        </span>
      );
    case "movedAway":
      return (
        <span
          className={cx("status status-dot", styles["sym-status-moved"])}
          data-symbol-status-badge="movedAway"
          aria-label="Moved away"
        >
          ↷
        </span>
      );
    case "movedHere":
      return (
        <span
          className={cx("status status-dot", styles["sym-status-moved"])}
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
        <span className="status status-dot status-modified M" data-symbol-status-badge="M">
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

export interface ChangedSymbolsMenuProps {
  path: string;
  file: (Pick<FileView, "generated" | "oldPath"> & Partial<Pick<FileView, "reviewed">>) | null;
}

export const ChangedSymbolsMenu = ({ path, file }: ChangedSymbolsMenuProps): ReactNode => {
  if (path === "" || Boolean(file?.generated) || isMarkdownFilename(path) || isSvgFilename(path)) {
    return null;
  }
  return <ChangedSymbolsMenuActive path={path} file={file} />;
};

const ChangedSymbolsMenuActive = ({ path, file }: ChangedSymbolsMenuProps): ReactNode => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const symbolsQueryResult = useFileSymbols(path);
  const payload = symbolsQueryResult.data;
  const changed = payload?.changed ?? EMPTY_CHANGED_SYMBOLS;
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
    <span className={cx(jb["jb-crumb"], styles["sym-crumb"])}>
      <span className={cx("sepc", jb["jb-sepc"])}>›</span>
      <Popover.Root open={open} onOpenChange={setOpen} modal={false}>
        <Tooltip
          content={withShortcut("Changed symbols in this file", "pr.changedSymbols")}
          suppressed={open}
        >
          <Popover.Trigger
            ref={triggerRef}
            type="button"
            className={cx(
              "btn btn-quiet jb-seg-btn jb-symbols-btn",
              jb["jb-seg-btn"],
              styles["sym-btn"],
            )}
            aria-label="Changed symbols"
            data-testid="changed-symbols-trigger"
          >
            <span className={styles["sym-icon"]} aria-hidden="true">
              f
            </span>
            <span className={cx("jb-seg-label", jb["jb-seg-label"])}>{`${leafCount} changed`}</span>
            <span className={jb["jb-caret"]} />
          </Popover.Trigger>
        </Tooltip>
        {open && payload && (
          <ChangedSymbolsOpenPopup
            path={path}
            file={file}
            payload={payload}
            triggerRef={triggerRef}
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
  triggerRef,
  onClose,
}: {
  path: string;
  file: (Pick<FileView, "generated" | "oldPath"> & Partial<Pick<FileView, "reviewed">>) | null;
  payload: FileSymbolsPayload;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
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

  const changed = payload.changed;
  const { data: marks } = useMarks(scope, { enabled: true, session });
  const unchanged = useMemo(
    () => unchangedSymbols(payload.oldOutline, payload.newOutline, payload.changed),
    [payload],
  );

  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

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
        side="bottom"
        align="start"
        sideOffset={4}
        className={searchStyles["search-menu-layer"]}
      >
        <Popover.Popup
          role="dialog"
          aria-label={`Changed symbols in ${path}`}
          data-symbols-menu=""
          data-testid="changed-symbols-menu"
          className={cx(jb["jb-menu"], styles["sym-popup"])}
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
          <div className={styles["sym-filter-row"]}>
            <input
              {...NO_AUTOCORRECT}
              ref={filterInputRef}
              type="text"
              role="combobox"
              aria-expanded={true}
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={activeRowId}
              className={styles["sym-filter-input"]}
              placeholder="Filter symbols…"
              aria-label="Filter symbols"
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value);
                setActiveIndex(0);
                setUnchangedExpansion("auto");
              }}
            />
            <kbd className={styles["sym-filter-kbd"]} aria-hidden="true">
              {shortcutText("pr.changedSymbols")}
            </kbd>
          </div>
          <div className={jb["jb-menu-lbl"]}>{`Changed in ${path}`}</div>
          <div
            id={listId}
            ref={listRef}
            className={styles["sym-list"]}
            role="listbox"
            aria-label="Changed symbols"
          >
            {filteredChanged.length === 0 ? (
              <div className={styles["sym-empty"]}>No matching changed symbols</div>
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
                    className={cx(jb["jb-menu-item"], styles["sym-row"])}
                    style={depth > 0 ? { paddingLeft: 8 + depth * 14 } : undefined}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onFocus={() => setActiveIndex(idx)}
                    onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
                      activateChanged(item, isSplitClick(event));
                    }}
                  >
                    <span className={styles["sym-main"]}>
                      {renderStatusBadge(item.status)}
                      <span
                        className={cx(
                          styles["sym-name"],
                          isMovedAway && styles["sym-name-moved-away"],
                        )}
                      >
                        {formatHunkSymbolName(leaf)}
                      </span>
                      <span className={styles["sym-kind"]} data-testid="symbol-kind">
                        {formatSymbolKind(leaf.kind)}
                      </span>
                      {isMovedAway && item.movedTo && (
                        <span
                          className={styles["sym-note"]}
                          title={`${item.movedTo.path}:${item.movedTo.line}`}
                          data-testid="symbol-moved-to"
                        >{`→ ${item.movedTo.path}:${item.movedTo.line}`}</span>
                      )}
                      {item.status === "movedHere" && item.movedFrom && (
                        <span
                          className={styles["sym-note"]}
                          title={`${item.movedFrom.path}:${item.movedFrom.line}`}
                          data-testid="symbol-moved-from"
                        >{`← ${item.movedFrom.path}:${item.movedFrom.line}`}</span>
                      )}
                      {item.status === "formattingOnly" && (
                        <span className={styles["sym-note"]}>formatting only</span>
                      )}
                    </span>
                    <span className={styles["sym-right"]}>
                      {left > 0 && (
                        <span className={styles["sym-left-count"]} data-testid="symbol-left-count">
                          {progressLabel(left)}
                        </span>
                      )}
                      <span className="churn-widget" aria-label={churnLabel}>
                        {item.additions > 0 && <span className="plus">+{item.additions}</span>}
                        {item.additions > 0 && item.deletions > 0 && " "}
                        {item.deletions > 0 && <span className="minus">−{item.deletions}</span>}
                      </span>
                    </span>
                  </button>
                );
              })
            )}
            {filteredUnchanged.length > 0 && (
              <>
                <div className={jb["jb-menu-sep"]} />
                <button
                  id={optionId(toggleIdx)}
                  type="button"
                  role="option"
                  className={cx(jb["jb-menu-item"], styles["sym-unchanged-toggle"])}
                  aria-expanded={showUnchangedRows}
                  aria-selected={toggleIdx === activeIdx}
                  data-highlighted={toggleIdx === activeIdx ? "" : undefined}
                  data-symbol-index={toggleIdx}
                  data-testid="unchanged-symbols-toggle"
                  onMouseEnter={() => setActiveIndex(toggleIdx)}
                  onFocus={() => setActiveIndex(toggleIdx)}
                  onClick={() => {
                    setActiveIndex(toggleIdx);
                    toggleUnchanged();
                  }}
                >
                  <span className={styles["sym-unchanged-caret"]} aria-hidden="true">
                    {showUnchangedRows ? "▾" : "▸"}
                  </span>
                  <span className={styles["sym-unchanged-count"]}>
                    {`${filteredUnchanged.length} unchanged`}
                  </span>
                  <span className={styles["sym-unchanged-names"]}>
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
                        className={cx(jb["jb-menu-item"], styles["sym-row"])}
                        style={depth > 0 ? { paddingLeft: 8 + depth * 14 } : undefined}
                        data-testid="unchanged-symbol-row"
                        onMouseEnter={() => setActiveIndex(rowIndex)}
                        onFocus={() => setActiveIndex(rowIndex)}
                        onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
                          activateUnchanged(symPath, isSplitClick(event));
                        }}
                      >
                        <span className={styles["sym-main"]}>
                          <span className={cx(styles["sym-name"], "muted")}>
                            {formatHunkSymbolName(leaf)}
                          </span>
                          <span className={styles["sym-kind"]} data-testid="symbol-kind">
                            {formatSymbolKind(leaf.kind)}
                          </span>
                        </span>
                        <span className={styles["sym-menu-count"]}>{`:${leaf.startLine}`}</span>
                      </button>
                    );
                  })}
              </>
            )}
          </div>
          <div className={jb["jb-menu-sep"]} />
          <div className={jb["jb-menu-hint"]}>↑↓ move · ↵ jump · esc close</div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  );
};
