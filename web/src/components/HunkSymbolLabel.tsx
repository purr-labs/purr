import {
  createContext,
  Fragment,
  useContext,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type {
  BlobOutline,
  DiffFile,
  DiffHunk,
  LineRun,
  OutlineSymbol,
  SessionPayload,
  SymbolPath,
  SymbolPathSegment,
} from "@purr/api-types";
import {
  correspond,
  findOutlineSymbol,
  formatHunkSymbolName,
  hunkHiddenLeaves,
  hunkLabel,
  hunkLabelSegments,
  isFormattingOnlyHunk,
  symbolSegmentId,
  type SymbolCorrespondence,
} from "@purr/symbols";
import { escapeHtml } from "@purr/highlight";

import { retryThreadPlacement } from "../actions.ts";
import { isMarkdownFilename, isMermaidFilename, isSvgFilename } from "../lib/diff.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { fileInScope } from "../lib/files.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { shortcutText } from "../lib/shortcuts.ts";
import {
  activeExpandedSymbols,
  formatExpandedSymbolName,
  formatSymbolHoverAction,
  getSymbolCoverageIndex,
  hunkExpandedSymbols,
  type SymbolCoverageIndex,
} from "../lib/symbolExpand.ts";
import { queryClient } from "../queryClient.ts";
import { prKey } from "../queries/keys.ts";
import { extractSessionContext, SessionContext, sessionQuery } from "../queries/session.ts";
import { useFileSymbols } from "../queries/symbols.ts";
import { toggleExpandedSymbol, useUi } from "../store.ts";
import { css, cva } from "styled-system/css";
import {
  Kbd,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRoot,
  MenuTrigger,
  Text,
} from "@/ui";
import { HOVER_CLOSE_GRACE_MS, HOVER_OPEN_DELAY_MS, HoverSurface } from "./Hovercard.tsx";

const popoverLayerClass = css({
  zIndex: "popoverLayer",
});

const symbolMenuPopupClass = css({
  minWidth: "[220px]",
  maxHeight: "[360px]",
  overflowY: "auto",
  fontSize: "caption",
  color: "text",
  outline: "[none]",
});

const foldBtnRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: "[18px]",
    lineHeight: "[16px]",
    paddingBlock: "0",
    paddingInline: "1",
    borderStyle: "none",
    borderRadius: "sm",
    background: "transparent",
    color: "text",
    font: "[inherit]",
    cursor: "pointer",
    verticalAlign: "baseline",
    "&:hover, &[data-state='open']": {
      background: "control.bg",
    },
  },
  variants: {
    more: {
      true: {
        color: "text.muted",
      },
      false: {},
    },
  },
  defaultVariants: {
    more: false,
  },
});

const symbolLabelClass = css({
  display: "inline",
});

const symbolMutedPunctClass = css({
  color: "text.muted",
});

const symbolSegRecipe = cva({
  base: {
    color: "text",
  },
  variants: {
    clickable: {
      true: {
        display: "inline-flex",
        alignItems: "center",
        height: "[18px]",
        lineHeight: "[16px]",
        paddingBlock: "0",
        paddingInline: "1",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "transparent",
        borderRadius: "sm",
        background: "transparent",
        color: "text",
        font: "[inherit]",
        cursor: "pointer",
        verticalAlign: "baseline",
        "&:hover, &:focus-visible": {
          background: "control.bg",
        },
      },
      false: {},
    },
    expanded: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 16%, transparent)]",
        borderColor: "[color-mix(in srgb, {colors.accent} 45%, transparent)]",
        color: "accent",
        "&:hover, &:focus-visible": {
          background: "[color-mix(in srgb, {colors.accent} 24%, transparent)]",
        },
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
    clickable: false,
    expanded: false,
    muted: false,
  },
});

const symbolHovercardSigClass = css({
  padding: "0",
  borderStyle: "none",
  background: "transparent",
  color: "text",
  fontFamily: "mono",
  fontSize: "code",
  lineHeight: "[18px]",
  overflowX: "auto",
  whiteSpace: "pre",
});

const symbolHovercardActionClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "flex-start",
  gap: "2",
  padding: "0",
  borderStyle: "none",
  background: "transparent",
  color: "text.muted",
  fontFamily: "sans",
  fontSize: "small",
  lineHeight: "[16px]",
  textAlign: "left",
  cursor: "pointer",
  "&:hover": {
    color: "text",
  },
});

/** Below this table width (px), ancestor segments fold into a `…` crumb menu (§1.4). */
export const NARROW_HUNK_LABEL_WIDTH_PX = 560;

export const isNarrowHunkWidth = (widthPx: number | null | undefined): boolean =>
  widthPx !== null && widthPx !== undefined && widthPx > 0 && widthPx < NARROW_HUNK_LABEL_WIDTH_PX;

const EMPTY_SYMBOL_PATHS: readonly SymbolPath[] = [];
const EMPTY_STRING_ARRAY: readonly string[] = [];
const EMPTY_OUTLINE_SYMBOLS: readonly OutlineSymbol[] = [];
const EMPTY_FORMATTING_RUNS: readonly LineRun[] = [];

export interface FileSymbolsContextValue {
  oldOutline: BlobOutline | null;
  newOutline: BlobOutline | null;
  correspondence?: SymbolCorrespondence | null;
  loaded: boolean;
  narrow: boolean;
  path?: string;
  baseHunks?: readonly DiffHunk[];
  highlightedRightLines?: readonly string[] | null;
  /** Symbols whose full RIGHT range was actually spliced into the diff (B3, B4). */
  splicedSymbols?: readonly OutlineSymbol[];
  /** Symbols whose `/lines` request failed with an error (B4). */
  failedSymbols?: readonly OutlineSymbol[];
  pinnedLineKeys?: ReadonlySet<string>;
  coverageIndex?: SymbolCoverageIndex;
  formattingOnlyRuns?: readonly LineRun[];
}

export const DEFAULT_FILE_SYMBOLS_CONTEXT: FileSymbolsContextValue = {
  oldOutline: null,
  newOutline: null,
  correspondence: null,
  loaded: false,
  narrow: false,
  formattingOnlyRuns: EMPTY_FORMATTING_RUNS,
};

export const FileSymbolsContext = createContext<FileSymbolsContextValue>(
  DEFAULT_FILE_SYMBOLS_CONTEXT,
);

const matchesSideBlob = (
  outline: BlobOutline | null | undefined,
  expectedBlob: string | null | undefined,
): BlobOutline | null => {
  if (!outline) return null;
  if (expectedBlob && outline.blob && outline.blob !== expectedBlob) return null;
  return outline;
};

/**
 * Strips common leading space/tab indentation across HTML lines while keeping
 * syntax-highlighting `<span>` tags intact.
 */
const stripLeadingHtmlIndent = (htmlLines: readonly string[]): string[] => {
  if (htmlLines.length === 0) return [];
  const plainLines = htmlLines.map((html) => html.replace(/<[^>]*>/g, ""));
  let minIndent = Infinity;
  for (const plain of plainLines) {
    if (plain.trim().length === 0) continue;
    const match = /^[ \t]*/.exec(plain);
    const indent = match ? match[0].length : 0;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) return [...htmlLines];

  return htmlLines.map((html) => {
    let remaining = minIndent;
    let i = 0;
    let out = "";
    while (i < html.length && remaining > 0) {
      if (html[i] === "<") {
        const close = html.indexOf(">", i);
        if (close === -1) break;
        out += html.slice(i, close + 1);
        i = close + 1;
      } else if (html[i] === " " || html[i] === "\t") {
        remaining--;
        i++;
      } else {
        break;
      }
    }
    return out + html.slice(i);
  });
};

const signatureHtmlLines = (
  sym: OutlineSymbol,
  highlightedRightLines: readonly string[] | null | undefined,
  hunk: DiffHunk,
): string[] => {
  const start = Math.max(1, sym.startLine);
  const end = Math.max(start, sym.headerEndLine);
  const raw: string[] = [];

  for (let lineNum = start; lineNum <= end; lineNum++) {
    const highlighted = highlightedRightLines?.[lineNum - 1];
    if (highlighted !== undefined) {
      raw.push(highlighted);
      continue;
    }
    const hunkLine = hunk.lines.find((l) => l.type !== "del" && l.newNumber === lineNum);
    if (hunkLine) {
      raw.push(escapeHtml(hunkLine.text));
    }
  }

  if (raw.length === 0) {
    return [escapeHtml(formatExpandedSymbolName(sym))];
  }
  return stripLeadingHtmlIndent(raw);
};

export const useDiffFileSymbols = (
  file:
    | Partial<Pick<DiffFile, "displayPath" | "path" | "oldPath" | "oldBlob" | "newBlob">>
    | null
    | undefined,
  placeholder: boolean,
  narrow: boolean,
  sessionProp?: SessionPayload,
  highlightedRightLines?: readonly string[] | null,
  baseHunks?: readonly DiffHunk[],
  splicedSymbols?: readonly OutlineSymbol[],
  failedSymbols?: readonly OutlineSymbol[],
  pinnedLineKeys?: ReadonlySet<string>,
): FileSymbolsContextValue => {
  const surface = useContext(DiffSurfaceContext);
  const { pr, scope } = useUi.getState();
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const targetPrKey = pr ? prKey(pr) : null;
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === targetPrKey && ctxSession);
  const session =
    surface.kind === "commit"
      ? undefined
      : (sessionProp ??
        (isMatch
          ? ctxSession
          : pr
            ? queryClient.getQueryData(sessionQuery(pr).queryKey)
            : undefined));

  const path = file?.displayPath ?? file?.path ?? file?.oldPath ?? "";
  const unsupportedFile =
    path !== "" && (isMarkdownFilename(path) || isSvgFilename(path) || isMermaidFilename(path));
  const generated =
    surface.kind === "commit"
      ? Boolean(surface.generated)
      : session && path !== ""
        ? Boolean(fileInScope(session, scope, path)?.generated)
        : false;

  const query = useFileSymbols(path !== "" && !unsupportedFile ? path : null, {
    enabled: Boolean(file && path !== "" && !unsupportedFile && !generated && !placeholder),
    snapshotId: session ? (session.snapshotId ?? "unbound") : undefined,
  });

  const data = query.data;
  const oldOutline = !placeholder ? matchesSideBlob(data?.oldOutline, file?.oldBlob) : null;
  const newOutline = !placeholder ? matchesSideBlob(data?.newOutline, file?.newBlob) : null;
  const loaded = !placeholder && data !== undefined && (oldOutline !== null || newOutline !== null);
  const payloadOldBlob = data?.oldBlob ?? data?.oldOutline?.blob ?? null;
  const payloadNewBlob = data?.newBlob ?? data?.newOutline?.blob ?? null;
  const blobsMatch =
    (!file?.oldBlob || payloadOldBlob === file.oldBlob) &&
    (!file?.newBlob || payloadNewBlob === file.newBlob);
  const formattingOnlyRuns =
    !placeholder && data !== undefined && blobsMatch
      ? data.formattingOnlyRuns
      : EMPTY_FORMATTING_RUNS;

  const correspondence = useMemo(
    () => (loaded ? correspond(oldOutline, newOutline) : null),
    [loaded, oldOutline, newOutline],
  );

  const coverageIndex = useMemo(
    () =>
      baseHunks && newOutline
        ? getSymbolCoverageIndex({
            hunks: baseHunks,
            newOutline,
            correspondence,
            pinnedLineKeys,
          })
        : undefined,
    [baseHunks, newOutline, correspondence, pinnedLineKeys],
  );

  const highlightedRightLinesRef = useRef(highlightedRightLines);
  highlightedRightLinesRef.current = highlightedRightLines;

  return useMemo(
    () => ({
      oldOutline,
      newOutline,
      correspondence,
      loaded,
      narrow,
      path: path || undefined,
      baseHunks,
      get highlightedRightLines() {
        return highlightedRightLinesRef.current;
      },
      splicedSymbols,
      failedSymbols,
      pinnedLineKeys,
      coverageIndex,
      formattingOnlyRuns,
    }),
    [
      oldOutline,
      newOutline,
      correspondence,
      loaded,
      narrow,
      path,
      baseHunks,
      splicedSymbols,
      failedSymbols,
      pinnedLineKeys,
      coverageIndex,
      formattingOnlyRuns,
    ],
  );
};

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const encodeDomIdPart = (raw: string): string =>
  raw.replace(/[^A-Za-z0-9-]/g, (ch) => `_${ch.codePointAt(0)!.toString(16)}_`);

const buildHoverId = (path: string, newStart: number, symId: string): string =>
  `sym-hover-${encodeDomIdPart(path)}-${newStart}-${encodeDomIdPart(symId)}`;

const HunkAncestorsMenuContent = ({
  ancestors,
  path,
  newOutline,
  expandedIdSet,
  coverageIndex,
  triggerRef,
  onClose,
}: {
  ancestors: readonly SymbolPathSegment[];
  path: string;
  newOutline: BlobOutline | null;
  expandedIdSet: ReadonlySet<string>;
  coverageIndex?: SymbolCoverageIndex;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}): ReactNode => {
  useDismissible(true, () => {
    onClose();
    triggerRef.current?.focus();
  });

  return (
    <MenuPortal>
      <MenuPositioner side="bottom" align="start" sideOffset={4} className={popoverLayerClass}>
        <MenuPopup
          className={symbolMenuPopupClass}
          onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
            if (event.key === "Tab") {
              event.preventDefault();
              onClose();
              triggerRef.current?.focus();
            }
          }}
        >
          <MenuGroup>
            <MenuGroupLabel>Inside</MenuGroupLabel>
            {ancestors.map((anc, index) => {
              const sym = anc.side === "RIGHT" ? findOutlineSymbol(newOutline, anc) : null;
              const isExpanded = sym ? expandedIdSet.has(sym.id) : false;
              const canExpand = sym && coverageIndex ? coverageIndex.canExpand(sym) : false;
              const isInteractive = isExpanded || canExpand;
              return (
                <MenuItem
                  key={`${anc.side}:${anc.startLine}:${anc.kind}:${anc.name}:${index}`}
                  data-checked={isExpanded ? "" : undefined}
                  data-expanded={isExpanded ? "true" : undefined}
                  aria-label={isExpanded && sym ? formatSymbolHoverAction(sym, true, 0) : undefined}
                  disabled={!sym || !isInteractive}
                  label={
                    <Text mono size="caption" truncate>
                      {formatHunkSymbolName(anc)}
                    </Text>
                  }
                  shortcut={isExpanded ? `Collapse · :${anc.startLine}` : `:${anc.startLine}`}
                  onClick={() => {
                    onClose();
                    if (sym && path) {
                      toggleExpandedSymbol(path, sym.id, newOutline, expandedIdSet);
                    }
                  }}
                />
              );
            })}
          </MenuGroup>
        </MenuPopup>
      </MenuPositioner>
    </MenuPortal>
  );
};

const HunkAncestorsCrumbMenu = ({
  ancestors,
  path,
  newOutline,
  expandedIdSet,
  coverageIndex,
}: {
  ancestors: readonly SymbolPathSegment[];
  path: string;
  newOutline: BlobOutline | null;
  expandedIdSet: ReadonlySet<string>;
  coverageIndex?: SymbolCoverageIndex;
}): ReactNode => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <MenuRoot open={open} onOpenChange={setOpen}>
      <MenuTrigger
        ref={triggerRef}
        className={foldBtnRecipe()}
        aria-label="Enclosing symbols"
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        …
      </MenuTrigger>
      {open && (
        <HunkAncestorsMenuContent
          ancestors={ancestors}
          path={path}
          newOutline={newOutline}
          expandedIdSet={expandedIdSet}
          coverageIndex={coverageIndex}
          triggerRef={triggerRef}
          onClose={() => setOpen(false)}
        />
      )}
    </MenuRoot>
  );
};

const HunkMoreLeavesMenuContent = ({
  labelPaths,
  path,
  newOutline,
  expandedIdSet,
  coverageIndex,
  triggerRef,
  onClose,
}: {
  labelPaths: readonly SymbolPath[];
  path: string;
  newOutline: BlobOutline | null;
  expandedIdSet: ReadonlySet<string>;
  coverageIndex?: SymbolCoverageIndex;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}): ReactNode => {
  const hiddenLeaves = useMemo((): readonly SymbolPathSegment[] => {
    const leaves = hunkHiddenLeaves(labelPaths);
    if (expandedIdSet.size === 0 || !newOutline) return leaves;
    const { ancestors: sharedAncestors, leaves: visibleLeaves } = hunkLabelSegments(labelPaths);
    const representedIds = new Set<string>();
    for (const seg of [...sharedAncestors, ...visibleLeaves, ...leaves]) {
      if (seg.side !== "RIGHT") continue;
      const s = findOutlineSymbol(newOutline, seg);
      if (s) representedIds.add(s.id);
    }
    const extraExpanded: SymbolPathSegment[] = [];
    for (const p of labelPaths) {
      for (let i = sharedAncestors.length; i < p.length - 1; i++) {
        const seg = p[i]!;
        if (seg.side !== "RIGHT") continue;
        const s = findOutlineSymbol(newOutline, seg);
        if (s && expandedIdSet.has(s.id) && !representedIds.has(s.id)) {
          representedIds.add(s.id);
          extraExpanded.push(seg);
        }
      }
    }
    return extraExpanded.length > 0 ? [...extraExpanded, ...leaves] : leaves;
  }, [labelPaths, expandedIdSet, newOutline]);

  useDismissible(true, () => {
    onClose();
    triggerRef.current?.focus();
  });

  return (
    <MenuPortal>
      <MenuPositioner side="bottom" align="start" sideOffset={4} className={popoverLayerClass}>
        <MenuPopup
          className={symbolMenuPopupClass}
          onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
            if (event.key === "Tab") {
              event.preventDefault();
              onClose();
              triggerRef.current?.focus();
            }
          }}
        >
          <MenuGroup>
            <MenuGroupLabel>More symbols</MenuGroupLabel>
            {hiddenLeaves.map((leaf, index) => {
              const sym = leaf.side === "RIGHT" ? findOutlineSymbol(newOutline, leaf) : null;
              const isExpanded = sym ? expandedIdSet.has(sym.id) : false;
              const canExpand = sym && coverageIndex ? coverageIndex.canExpand(sym) : false;
              const isInteractive = isExpanded || canExpand;
              return (
                <MenuItem
                  key={`${leaf.side}:${leaf.startLine}:${leaf.kind}:${leaf.name}:${index}`}
                  data-checked={isExpanded ? "" : undefined}
                  data-expanded={isExpanded ? "true" : undefined}
                  aria-label={isExpanded && sym ? formatSymbolHoverAction(sym, true, 0) : undefined}
                  disabled={!sym || !isInteractive}
                  label={
                    <Text mono size="caption" truncate>
                      {formatHunkSymbolName(leaf)}
                    </Text>
                  }
                  shortcut={isExpanded ? `Collapse · :${leaf.startLine}` : `:${leaf.startLine}`}
                  onClick={() => {
                    onClose();
                    if (sym && path) {
                      toggleExpandedSymbol(path, sym.id, newOutline, expandedIdSet);
                    }
                  }}
                />
              );
            })}
          </MenuGroup>
        </MenuPopup>
      </MenuPositioner>
    </MenuPortal>
  );
};

const HunkMoreLeavesMenu = ({
  labelPaths,
  hiddenCount,
  path,
  newOutline,
  expandedIdSet,
  coverageIndex,
}: {
  labelPaths: readonly SymbolPath[];
  hiddenCount: number;
  path: string;
  newOutline: BlobOutline | null;
  expandedIdSet: ReadonlySet<string>;
  coverageIndex?: SymbolCoverageIndex;
}): ReactNode => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <>
      <span className={symbolMutedPunctClass}>{", "}</span>
      <MenuRoot open={open} onOpenChange={setOpen}>
        <MenuTrigger
          ref={triggerRef}
          className={foldBtnRecipe({ more: true })}
          aria-label={`${hiddenCount} more symbols`}
          onClick={(event) => {
            event.stopPropagation();
          }}
        >
          {`+${hiddenCount} more`}
        </MenuTrigger>
        {open && (
          <HunkMoreLeavesMenuContent
            labelPaths={labelPaths}
            path={path}
            newOutline={newOutline}
            expandedIdSet={expandedIdSet}
            coverageIndex={coverageIndex}
            triggerRef={triggerRef}
            onClose={() => setOpen(false)}
          />
        )}
      </MenuRoot>
    </>
  );
};

const HunkSymbolOpenHovercard = ({
  hoverId,
  trigger,
  sigHtml,
  isInteractive,
  sym,
  isExpanded,
  moreLines,
  onToggle,
  onCancelClose,
  onScheduleClose,
  onCloseNow,
}: {
  hoverId: string;
  trigger: HTMLElement;
  sigHtml: readonly string[];
  isInteractive: boolean;
  sym: OutlineSymbol;
  isExpanded: boolean;
  moreLines: number;
  onToggle: () => void;
  onCancelClose: () => void;
  onScheduleClose: () => void;
  onCloseNow: () => void;
}): ReactNode => {
  useDismissible(true, onCloseNow);
  return (
    <HoverSurface
      id={hoverId}
      trigger={trigger}
      variant="symbol"
      onPointerEnter={onCancelClose}
      onPointerLeave={onScheduleClose}
    >
      <pre className={symbolHovercardSigClass} data-testid="hunk-symbol-hovercard-sig">
        {sigHtml.map((lineHtml, idx) => (
          <Fragment key={idx}>
            {idx > 0 && "\n"}
            <code dangerouslySetInnerHTML={{ __html: lineHtml }} />
          </Fragment>
        ))}
      </pre>
      {isInteractive ? (
        <button
          type="button"
          className={symbolHovercardActionClass}
          data-testid="hunk-symbol-hovercard-action"
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        >
          <span>{formatSymbolHoverAction(sym, isExpanded, moreLines)}</span>
          <Kbd variant="subtle">{shortcutText("pr.toggleHunkSymbol")}</Kbd>
        </button>
      ) : (
        <Text size="small" tone="muted" data-testid="hunk-symbol-hovercard-status">
          Shown in full
        </Text>
      )}
    </HoverSurface>
  );
};

const HunkRightSymbolSegment = ({
  seg,
  sym,
  path,
  newOutline,
  isExpanded,
  expandedIdSet,
  coverageIndex,
  highlightedRightLines,
  hunk,
  label,
  ariaLabel,
  hoverScope,
}: {
  seg: SymbolPathSegment;
  sym: OutlineSymbol;
  path: string;
  newOutline: BlobOutline | null;
  isExpanded: boolean;
  expandedIdSet: ReadonlySet<string>;
  coverageIndex?: SymbolCoverageIndex;
  highlightedRightLines: readonly string[] | null | undefined;
  hunk: DiffHunk;
  label?: string;
  ariaLabel?: string;
  hoverScope?: string;
}): ReactNode => {
  const triggerRef = useRef<HTMLElement | null>(null);
  const timersRef = useRef<{
    open: ReturnType<typeof setTimeout> | null;
    close: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const [hoverTrigger, setHoverTrigger] = useState<HTMLElement | null>(null);

  const canExpand = coverageIndex ? coverageIndex.canExpand(sym) : false;
  const isInteractive = isExpanded || canExpand;

  const clearTimers = (): void => {
    const t = timersRef.current;
    if (!t) return;
    if (t.open !== null) {
      clearTimeout(t.open);
      t.open = null;
    }
    if (t.close !== null) {
      clearTimeout(t.close);
      t.close = null;
    }
  };

  const closeNow = (): void => {
    clearTimers();
    setHoverTrigger(null);
  };

  const openHover = (immediate: boolean): void => {
    const node = triggerRef.current;
    if (!node) return;
    clearTimers();
    if (immediate) {
      setHoverTrigger(node);
      return;
    }
    const t = (timersRef.current ??= { open: null, close: null });
    t.open = setTimeout(() => {
      t.open = null;
      if (!node.isConnected) return;
      setHoverTrigger(node);
    }, HOVER_OPEN_DELAY_MS);
  };

  const scheduleClose = (): void => {
    const t = (timersRef.current ??= { open: null, close: null });
    if (t.open !== null) {
      clearTimeout(t.open);
      t.open = null;
    }
    if (t.close !== null) {
      clearTimeout(t.close);
    }
    t.close = setTimeout(() => {
      t.close = null;
      setHoverTrigger(null);
    }, HOVER_CLOSE_GRACE_MS);
  };

  const cancelClose = (): void => {
    const t = timersRef.current;
    if (t && t.close !== null) {
      clearTimeout(t.close);
      t.close = null;
    }
  };

  const handleToggle = (): void => {
    closeNow();
    if (path) {
      toggleExpandedSymbol(path, sym.id, newOutline, expandedIdSet);
    }
  };

  const handleMouseEnter = (): void => {
    openHover(false);
  };

  const handleFocus = (): void => {
    openHover(true);
  };

  const hoverId = hoverTrigger
    ? buildHoverId(path, hunk.newStart, hoverScope ? `${hoverScope}-${sym.id}` : sym.id)
    : undefined;
  const sigHtml = hoverTrigger ? signatureHtmlLines(sym, highlightedRightLines, hunk) : null;
  const moreLines = hoverTrigger && coverageIndex ? coverageIndex.countMissingLines(sym) : 0;
  const displayLabel = label ?? formatHunkSymbolName(seg);

  return (
    <>
      {isInteractive ? (
        <button
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          ref={triggerRef as React.RefObject<HTMLButtonElement | null>}
          type="button"
          className={symbolSegRecipe({ clickable: true, expanded: isExpanded })}
          aria-pressed={isExpanded}
          aria-label={ariaLabel}
          aria-describedby={hoverId}
          data-symbol-seg=""
          data-symbol-clickable="true"
          data-symbol-side={seg.side}
          data-symbol-kind={seg.kind}
          data-symbol-line={seg.startLine}
          data-expanded={isExpanded ? "true" : undefined}
          onClick={(event) => {
            event.stopPropagation();
            handleToggle();
          }}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={scheduleClose}
          onFocus={handleFocus}
          onBlur={scheduleClose}
        >
          {displayLabel}
        </button>
      ) : (
        <span
          ref={triggerRef}
          className={symbolSegRecipe()}
          aria-describedby={hoverId}
          data-symbol-seg=""
          data-symbol-side={seg.side}
          data-symbol-kind={seg.kind}
          data-symbol-line={seg.startLine}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={scheduleClose}
        >
          {displayLabel}
        </span>
      )}
      {hoverTrigger && hoverId && sigHtml && (
        <HunkSymbolOpenHovercard
          hoverId={hoverId}
          trigger={hoverTrigger}
          sigHtml={sigHtml}
          isInteractive={isInteractive}
          sym={sym}
          isExpanded={isExpanded}
          moreLines={moreLines}
          onToggle={handleToggle}
          onCancelClose={cancelClose}
          onScheduleClose={scheduleClose}
          onCloseNow={closeNow}
        />
      )}
    </>
  );
};

const HunkSymbolSegment = ({
  seg,
  path,
  newOutline,
  isExpanded,
  expandedIdSet,
  coverageIndex,
  highlightedRightLines,
  hunk,
}: {
  seg: SymbolPathSegment;
  path: string;
  newOutline: BlobOutline | null;
  isExpanded: boolean;
  expandedIdSet: ReadonlySet<string>;
  coverageIndex?: SymbolCoverageIndex;
  highlightedRightLines: readonly string[] | null | undefined;
  hunk: DiffHunk;
}): ReactNode => {
  const sym = useMemo(
    () => (seg.side === "RIGHT" ? findOutlineSymbol(newOutline, seg) : null),
    [seg, newOutline],
  );

  if (seg.side === "LEFT" || !sym) {
    return (
      <span
        className={symbolSegRecipe({ muted: seg.side === "LEFT" })}
        data-symbol-seg=""
        data-symbol-muted={seg.side === "LEFT" ? "true" : undefined}
        data-symbol-side={seg.side}
        data-symbol-kind={seg.kind}
        data-symbol-line={seg.startLine}
      >
        {formatHunkSymbolName(seg)}
      </span>
    );
  }

  return (
    <HunkRightSymbolSegment
      seg={seg}
      sym={sym}
      path={path}
      newOutline={newOutline}
      isExpanded={isExpanded}
      expandedIdSet={expandedIdSet}
      coverageIndex={coverageIndex}
      highlightedRightLines={highlightedRightLines}
      hunk={hunk}
    />
  );
};

/** Why a hunk has lines that the server's diff hasn't; empty when it has none. */
const addedLinesNote = ({ expanded, opener }: DiffHunk): string =>
  [
    expanded && "context expanded around a comment",
    opener && "Added to show where this block starts",
  ]
    .filter(Boolean)
    .join(" · ");

export const AddedLinesNote = ({ hunk }: { hunk: DiffHunk }): ReactNode => {
  const note = addedLinesNote(hunk);
  return note && <span className="hunk-head-note">{note}</span>;
};

export const HunkHeaderContent = ({
  hunk,
  hideHeaderText,
  path,
}: {
  hunk: DiffHunk;
  hideHeaderText?: boolean;
  path?: string;
}): ReactNode => {
  const ctx = useContext(FileSymbolsContext);
  if (hideHeaderText) {
    return <AddedLinesNote hunk={hunk} />;
  }
  if (
    !ctx.loaded &&
    (ctx.splicedSymbols === undefined || ctx.splicedSymbols.length === 0) &&
    (!ctx.failedSymbols || ctx.failedSymbols.length === 0) &&
    (!ctx.formattingOnlyRuns || ctx.formattingOnlyRuns.length === 0)
  ) {
    return (
      <span className="hunk-head-text">
        {`@@ -${hunk.oldStart} +${hunk.newStart} @@ ${hunk.header}`}
        <AddedLinesNote hunk={hunk} />
      </span>
    );
  }
  if (ctx.splicedSymbols === undefined) {
    return <HunkHeaderStandaloneContent hunk={hunk} path={path} />;
  }
  return (
    <HunkHeaderVisibleContent
      hunk={hunk}
      effectivePath={path ?? ctx.path ?? ""}
      activeSymbols={ctx.splicedSymbols}
    />
  );
};

const HunkHeaderStandaloneContent = ({
  hunk,
  path: pathProp,
}: {
  hunk: DiffHunk;
  path?: string;
}): ReactNode => {
  const { newOutline, path: ctxPath } = useContext(FileSymbolsContext);
  const hasExplicitPath = Boolean(pathProp || ctxPath);
  const storePath = useUi((state) => (hasExplicitPath ? null : state.path));
  const effectivePath = pathProp ?? ctxPath ?? storePath ?? "";
  const symbolView = useUi((state) =>
    !effectivePath ? undefined : state.symbolView[effectivePath],
  );
  const rawExpandedIds =
    symbolView && (!symbolView.blob || !newOutline?.blob || symbolView.blob === newOutline.blob)
      ? symbolView.expanded
      : EMPTY_STRING_ARRAY;
  const activeSymbols = useMemo((): readonly OutlineSymbol[] => {
    if (!newOutline || rawExpandedIds.length === 0) return EMPTY_OUTLINE_SYMBOLS;
    const result: OutlineSymbol[] = [];
    for (const id of rawExpandedIds) {
      const sym = findOutlineSymbol(newOutline, id);
      if (sym) result.push(sym);
    }
    return activeExpandedSymbols(result);
  }, [newOutline, rawExpandedIds]);

  return (
    <HunkHeaderVisibleContent
      hunk={hunk}
      effectivePath={effectivePath}
      activeSymbols={activeSymbols}
    />
  );
};

const HunkHeaderVisibleContent = ({
  hunk,
  effectivePath,
  activeSymbols,
}: {
  hunk: DiffHunk;
  effectivePath: string;
  activeSymbols: readonly OutlineSymbol[];
}): ReactNode => {
  const {
    oldOutline,
    newOutline,
    loaded,
    narrow,
    baseHunks,
    highlightedRightLines,
    failedSymbols,
    correspondence,
    pinnedLineKeys,
    coverageIndex: ctxCoverageIndex,
    formattingOnlyRuns = EMPTY_FORMATTING_RUNS,
  } = useContext(FileSymbolsContext);

  const coverageIndex = useMemo(
    () =>
      ctxCoverageIndex ??
      (loaded && newOutline
        ? getSymbolCoverageIndex({
            hunks: baseHunks ?? [hunk],
            newOutline,
            correspondence,
            pinnedLineKeys,
          })
        : undefined),
    [ctxCoverageIndex, loaded, baseHunks, hunk, newOutline, correspondence, pinnedLineKeys],
  );

  const expandedIdSet = useMemo(
    () =>
      activeSymbols.length > 0 ? new Set(activeSymbols.map((sym) => sym.id)) : EMPTY_STRING_SET,
    [activeSymbols],
  );

  const expandedInHunk = useMemo(
    () =>
      activeSymbols.length > 0 ? hunkExpandedSymbols(hunk, activeSymbols) : EMPTY_OUTLINE_SYMBOLS,
    [hunk, activeSymbols],
  );

  const failedInHunk = useMemo(
    () =>
      failedSymbols && failedSymbols.length > 0
        ? hunkExpandedSymbols(hunk, failedSymbols)
        : EMPTY_OUTLINE_SYMBOLS,
    [hunk, failedSymbols],
  );

  const labelPaths = useMemo(
    () => (loaded ? hunkLabel(oldOutline, newOutline, hunk.lines) : EMPTY_SYMBOL_PATHS),
    [loaded, oldOutline, newOutline, hunk],
  );

  const segments = useMemo(() => hunkLabelSegments(labelPaths), [labelPaths]);

  const formattingOnly = useMemo(
    () => isFormattingOnlyHunk(hunk.lines, formattingOnlyRuns),
    [hunk.lines, formattingOnlyRuns],
  );

  const added = addedLinesNote(hunk);
  const hasNote = formattingOnly || expandedInHunk.length > 0 || added !== "";
  const note = hasNote ? (
    <span
      className="hunk-head-note"
      data-testid={expandedInHunk.length > 0 ? "hunk-expanded-symbol-note" : undefined}
    >
      {formattingOnly && "formatting only"}
      {formattingOnly && expandedInHunk.length > 0 && " · "}
      {expandedInHunk.length > 0 && (
        <>
          {"context expanded to "}
          {expandedInHunk.map((sym, index) => (
            <Fragment key={sym.id}>
              {index > 0 && ", "}
              <HunkRightSymbolSegment
                seg={{
                  side: "RIGHT",
                  kind: sym.kind,
                  name: sym.name,
                  startLine: sym.startLine,
                }}
                sym={sym}
                path={effectivePath}
                newOutline={newOutline}
                isExpanded={true}
                expandedIdSet={expandedIdSet}
                coverageIndex={coverageIndex}
                highlightedRightLines={highlightedRightLines}
                hunk={hunk}
                label={formatExpandedSymbolName(sym)}
                ariaLabel={formatSymbolHoverAction(sym, true, 0)}
                hoverScope="note"
              />
            </Fragment>
          ))}
        </>
      )}
      {(formattingOnly || expandedInHunk.length > 0) && added && " · "}
      {added}
    </span>
  ) : null;

  if (!loaded || segments.leaves.length === 0) {
    return (
      <span className="hunk-head-text">
        {`@@ -${hunk.oldStart} +${hunk.newStart} @@ ${hunk.header}`}
        {note}
      </span>
    );
  }

  return (
    <span className={failedInHunk.length > 0 ? "hunk-head-text has-failure" : "hunk-head-text"}>
      <span className="hunk-head-main">
        {`@@ -${hunk.oldStart} +${hunk.newStart} @@ `}
        <span className={symbolLabelClass} data-testid="hunk-symbol-label">
          {segments.ancestors.length > 0 &&
            (narrow ? (
              <>
                <HunkAncestorsCrumbMenu
                  ancestors={segments.ancestors}
                  path={effectivePath}
                  newOutline={newOutline}
                  expandedIdSet={expandedIdSet}
                  coverageIndex={coverageIndex}
                />
                <span className={symbolMutedPunctClass} aria-hidden="true">
                  {" › "}
                </span>
              </>
            ) : (
              segments.ancestors.map((anc, index) => (
                <Fragment key={`${anc.side}:${anc.startLine}:${anc.kind}:${anc.name}:${index}`}>
                  <HunkSymbolSegment
                    seg={anc}
                    path={effectivePath}
                    newOutline={newOutline}
                    isExpanded={anc.side === "RIGHT" && expandedIdSet.has(symbolSegmentId(anc))}
                    expandedIdSet={expandedIdSet}
                    coverageIndex={coverageIndex}
                    highlightedRightLines={highlightedRightLines}
                    hunk={hunk}
                  />
                  <span className={symbolMutedPunctClass} aria-hidden="true">
                    {" › "}
                  </span>
                </Fragment>
              ))
            ))}
          {segments.leaves.map((leaf, index) => {
            const leafSym = leaf.side === "RIGHT" ? findOutlineSymbol(newOutline, leaf) : null;
            const leafId = leafSym ? leafSym.id : symbolSegmentId(leaf);
            return (
              <Fragment key={`${leaf.side}:${leaf.startLine}:${leaf.kind}:${leaf.name}:${index}`}>
                {index > 0 && <span className={symbolMutedPunctClass}>{", "}</span>}
                <HunkSymbolSegment
                  seg={leaf}
                  path={effectivePath}
                  newOutline={newOutline}
                  isExpanded={leaf.side === "RIGHT" && expandedIdSet.has(leafId)}
                  expandedIdSet={expandedIdSet}
                  coverageIndex={coverageIndex}
                  highlightedRightLines={highlightedRightLines}
                  hunk={hunk}
                />
              </Fragment>
            );
          })}
          {segments.hiddenCount > 0 && (
            <HunkMoreLeavesMenu
              labelPaths={labelPaths}
              hiddenCount={segments.hiddenCount}
              path={effectivePath}
              newOutline={newOutline}
              expandedIdSet={expandedIdSet}
              coverageIndex={coverageIndex}
            />
          )}
        </span>
        {note}
      </span>
      {failedInHunk.length > 0 && (
        <span
          className="hunk-head-note hunk-head-note-failed"
          data-testid="hunk-expanded-symbol-failed"
          role="status"
          aria-live="polite"
        >
          {"couldn't load · "}
          <button
            type="button"
            className="hunk-retry-btn"
            onClick={(event) => {
              event.stopPropagation();
              void retryThreadPlacement();
            }}
          >
            Retry
          </button>
        </span>
      )}
    </span>
  );
};
