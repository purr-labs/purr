import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { BlameLine } from "@purr/api-types";
import { ArrowLeft, ArrowRight, FileCode, GitCommit, History, Pin, Undo2, X } from "lucide-react";
import { css, cva, sva } from "styled-system/css";
import { Badge, Button, EmptyState, HStack, Notice, Popover, Segmented, Text, Tooltip } from "@/ui";

import { isMermaidFilename } from "../lib/diff.ts";
import { findController } from "../lib/findController.ts";
import { LINE_BEFORE_NONE_TEXT, retryText } from "../lib/lineHistory.ts";
import { cellMarksKey, renderMarkedCellHtml, hasOccurrenceMark } from "../lib/findMarks.ts";
import { useRegisteredFindSurface } from "../lib/findSources.ts";
import { firstVisibleCellKey, useSurfaceFindReveal } from "../lib/findGeometry.ts";
import { RestoreSelection } from "../lib/selectionOccurrences.ts";
import { withShortcut } from "../lib/shortcuts.ts";
import { blameAgeBucket, relativeTime } from "../lib/time.ts";
import { lineHtml, useBlobHighlight } from "../lib/useBlobHighlight.ts";
import {
  fetchLineBefore,
  type LineBeforeAsk,
  useBlob,
  useCachedLineBefore,
  useCommitDiff,
  useRepoFileBlame,
  useRepoHistory,
  useSession,
} from "../queries.ts";
import { isSnapshotChangedError } from "../api.ts";
import { useReadScope } from "../lib/readScope.tsx";
import { isRepoMismatchError, REPO_MISMATCH_MESSAGE } from "../queries/repoRead.ts";
import { SnapshotNoticeContent, SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import {
  closePanelById,
  pushBlobVisit,
  registerBlobBlame,
  setActivePanel,
  setCommitActiveSurface,
  setHoveredBlameOid,
  stepBlobVisit,
  useUi,
  type RenderedDiffViewMode,
} from "../store.ts";
import { registerPane } from "../navRegistry.ts";
import { activateBlamedCommit, openOrFocusCommit } from "../actions.ts";
import { blamePopoverClass, HistoryPopoverContent } from "./BlamePanel.tsx";
import { useDefinitionPeek } from "./DefinitionPeek.tsx";
import { RENDERED_VIEW_OPTIONS } from "./ImageDiffView.tsx";
import { MermaidDiagram } from "./MermaidDiagram.tsx";
import { HistoryIcon } from "./icons.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { useWebUrl } from "../queries/auth.ts";
import { formatBytes } from "../lib/storageFormat.ts";
import { openInBrowser } from "../lib/openInBrowser.ts";

const blobPaneRecipe = sva({
  slots: [
    "container",
    "header",
    "pinIcon",
    "visitStepper",
    "stepBtn",
    "stepCount",
    "scrollArea",
    "table",
    "lineno",
    "code",
    "blameBlock",
    "blameAuthor",
    "blameDate",
    "blameShaBtn",
    "blameActions",
    "blameActionBtn",
  ],
  base: {
    container: {
      display: "flex",
      flexDirection: "column",
      height: "full",
      width: "full",
      overflow: "hidden",
      background: "bg",
      boxSizing: "border-box",
    },
    /* Matches `.jumpbar` (28px height, hairline seam) so side-by-side splits form one continuous horizon. */
    header: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "3",
      paddingBlock: "0",
      paddingInline: "4.5",
      height: "controlMd",
      minHeight: "controlMd",
      background: "chrome",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
      fontSize: "caption",
      boxSizing: "border-box",
      flexShrink: "0",
    },
    pinIcon: {
      color: "accent",
      display: "inline-flex",
      alignItems: "center",
      flexShrink: "0",
    },
    visitStepper: {
      display: "inline-flex",
      alignItems: "center",
      height: "[20px]",
      paddingBlock: "0",
      paddingInline: "1",
      borderRadius: "sm",
      background: "control.bg",
      gap: "1",
    },
    stepBtn: {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      width: "[18px]",
      height: "[18px]",
      paddingBlock: "0",
      paddingInline: "0",
      border: "none",
      borderRadius: "sm",
      background: "transparent",
      color: "text.muted",
      cursor: "pointer",
      "&:hover:not(:disabled)": {
        background: "control.hover",
        color: "text",
      },
      "&:disabled": {
        opacity: "[0.38]",
        cursor: "default",
      },
    },
    stepCount: {
      fontSize: "small",
      fontVariantNumeric: "tabular-nums",
      color: "text.muted",
      paddingBlock: "0",
      paddingInline: "1",
      userSelect: "none",
    },
    scrollArea: {
      flex: "[1]",
      overflow: "auto",
      position: "relative",
      background: "bg",
      "& > [data-find-document]": {
        paddingBottom: "[var(--find-tail, 0px)]",
      },
      "&[data-find-open] > [data-find-document]": {
        // oxlint-disable-next-line @pandacss/prefer-token -- runtime find-bar CSS variable expression
        paddingBottom:
          "[max(var(--find-bar-h, 64px), calc(var(--find-pane-h, 0px) / 2), var(--find-tail, 0px))]",
      },
    },
    table: {
      width: "full",
      borderCollapse: "collapse",
      fontFamily: "mono",
      fontSize: "code",
      lineHeight: "[20px]",
      tabSize: "[4]",
    },
    lineno: {
      width: "[48px]",
      minWidth: "[48px]",
      maxWidth: "[48px]",
      textAlign: "right",
      paddingBlock: "0",
      paddingInline: "4",
      userSelect: "none",
      fontVariantNumeric: "tabular-nums",
      color: "[color-mix(in srgb, {colors.text.muted} 78%, transparent)]",
      borderRightWidth: "1px",
      borderRightStyle: "solid",
      borderRightColor: "hairline.soft",
      verticalAlign: "top",
      fontSize: "small",
    },
    code: {
      paddingBlock: "0",
      paddingInline: "5",
      whiteSpace: "pre",
      overflowWrap: "normal",
      verticalAlign: "top",
      color: "text",
    },
    blameBlock: {
      display: "flex",
      alignItems: "center",
      gap: "2",
      height: "[20px]",
      lineHeight: "[20px]",
      minWidth: "[0]",
    },
    blameAuthor: {
      flex: "[1 1 0]",
      minWidth: "[0]",
      overflow: "hidden",
      textOverflow: "ellipsis",
      color: "text",
      fontWeight: "medium",
    },
    blameDate: {
      fontSize: "small",
      fontVariantNumeric: "tabular-nums",
      color: "text.muted",
      flexShrink: "0",
    },
    blameShaBtn: {
      fontFamily: "mono",
      fontSize: "small",
      fontVariantNumeric: "tabular-nums",
      color: "accent",
      fontWeight: "medium",
      background: "transparent",
      border: "none",
      paddingBlock: "0",
      paddingInline: "0",
      lineHeight: "[20px]",
      cursor: "pointer",
      flexShrink: "0",
      "&:hover": {
        textDecoration: "underline",
      },
    },
    blameActions: {
      display: "inline-flex",
      alignItems: "center",
      gap: "1",
      flexShrink: "0",
    },
    blameActionBtn: {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      width: "[16px]",
      height: "[16px]",
      paddingBlock: "0",
      paddingInline: "0",
      border: "none",
      borderRadius: "sm",
      background: "transparent",
      color: "text.muted",
      cursor: "pointer",
      "&:hover:not(:disabled)": {
        background: "control.hover",
        color: "text",
      },
      "&:disabled": {
        opacity: "[0.35]",
        cursor: "not-allowed",
      },
    },
  },
});

const blobClasses = blobPaneRecipe();

const blameCellRecipe = cva({
  base: {
    width: "[210px]",
    minWidth: "[210px]",
    maxWidth: "[210px]",
    whiteSpace: "nowrap",
    paddingBlock: "0",
    paddingStart: "4",
    paddingEnd: "3",
    fontFamily: "sans",
    fontSize: "small",
    lineHeight: "[20px]",
    color: "text.muted",
    borderRightWidth: "1px",
    borderRightStyle: "solid",
    borderRightColor: "hairline",
    verticalAlign: "top",
    position: "relative",
    overflow: "hidden",
    userSelect: "none",
    "&:hover [data-blame-date], &:focus-within [data-blame-date]": {
      display: "none",
    },
  },
  variants: {
    hovered: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 12%, {colors.bg})]",
      },
      false: {
        background: "bg",
      },
    },
  },
  defaultVariants: {
    hovered: false,
  },
});

const blobRowRecipe = cva({
  base: {},
  variants: {
    target: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 14%, {colors.bg})]",
        "& td[data-lineno]": {
          color: "accent",
          fontWeight: "semibold",
          boxShadow: "[inset 2px 0 0 {colors.accent}]",
        },
      },
      false: {},
    },
    added: {
      true: {
        background: "add.bg",
        "& td[data-lineno]": {
          background: "add.gutter",
          color: "green",
          fontWeight: "semibold",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    target: false,
    added: false,
  },
});

const headerActionBtnRecipe = cva({
  base: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2",
    height: "[20px]",
    font: "[inherit]",
    fontSize: "small",
    paddingBlock: "0",
    paddingInline: "3.5",
    borderRadius: "sm",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "transparent",
    background: "transparent",
    color: "text.muted",
    cursor: "pointer",
    whiteSpace: "nowrap",
    "&:hover:not(:disabled)": {
      background: "control.bg",
      color: "text",
    },
    "&[aria-pressed='true'], &[aria-pressed='true']:hover": {
      background: "control.bg",
      borderColor: "hairline",
      color: "text",
      fontWeight: "medium",
    },
    "&:disabled": {
      opacity: "[0.55]",
      cursor: "default",
    },
  },
  variants: {
    icon: {
      true: {
        flex: "none",
        minWidth: "[20px]",
        paddingInline: "2",
      },
      false: {},
    },
  },
  defaultVariants: {
    icon: false,
  },
});

const emptyWrapperClass = css({
  height: "full",
});

const headerLeftClass = css({
  minWidth: "[0]",
  overflow: "hidden",
});

const headerActionsClass = css({
  flexShrink: "0",
});

const popoverLayerClass = css({
  zIndex: "popoverLayer",
});

export interface BlobPaneProps {
  panelId: string;
}

const continues = (previous: BlameLine | undefined, line: BlameLine): boolean =>
  previous !== undefined &&
  previous.oid === line.oid &&
  previous.pathAtCommit === line.pathAtCommit &&
  (previous.originalLine ?? previous.line) + 1 === (line.originalLine ?? line.line);

interface BlobRowProps {
  panelId: string;
  path: string;
  rev: string;
  resolvedOid: string;
  lineText: string;
  lineHtml: string;
  lineNum: number;
  isTarget: boolean;
  targetLineRef?: RefObject<HTMLTableRowElement | null>;
  isAdded: boolean;
  blameOn: boolean;
  blamed?: BlameLine;
  blockStart: boolean;
  askFor: (line: BlameLine) => LineBeforeAsk;
  openBlamedCommit: (line: BlameLine, event: ReactMouseEvent<HTMLButtonElement>) => void;
  blameAtCommit: (line: BlameLine) => void;
  blameBefore: (line: BlameLine) => Promise<void>;
}

const BlobRow = memo(function BlobRow({
  panelId,
  path,
  rev,
  resolvedOid,
  lineText,
  lineHtml: rowHtml,
  lineNum,
  isTarget,
  targetLineRef,
  isAdded,
  blameOn,
  blamed,
  blockStart,
  askFor,
  openBlamedCommit,
  blameAtCommit,
  blameBefore,
}: BlobRowProps) {
  const marksKey = useUi((s) => {
    if (s.occurrence === null && !s.find[panelId]?.open) return "";
    return cellMarksKey(
      s,
      { kind: "blob", panelId, path, rev, line: lineNum },
      panelId,
      path,
      "RIGHT",
      lineNum,
      lineText,
    );
  });
  const hoveredBlameOid = useUi((s) => (blameOn ? s.hoveredBlameOid : null));
  const isHovered = Boolean(blamed && hoveredBlameOid && blamed.oid === hoveredBlameOid);
  const bucket = blamed ? blameAgeBucket(blamed.authorTime) : 4;
  const relDate = blamed ? relativeTime(blamed.authorTime) : "";
  const html = renderMarkedCellHtml(rowHtml, lineText, marksKey);
  const innerHtml = useMemo(() => ({ __html: html }), [html]);
  const ask = blamed && blockStart ? askFor(blamed) : null;
  const kept = useCachedLineBefore(ask);
  const why =
    kept?.kind === "none"
      ? LINE_BEFORE_NONE_TEXT[kept.reason]
      : blamed?.noEarlier
        ? LINE_BEFORE_NONE_TEXT[blamed.noEarlier]
        : null;
  const canViewAtCommit = Boolean(blamed && blamed.oid !== resolvedOid);
  const rowClass = isTarget || isAdded ? blobRowRecipe({ target: isTarget, added: isAdded }) : "";

  return (
    <tr key={lineNum} ref={isTarget ? targetLineRef : undefined} className={rowClass || undefined}>
      {blameOn && (
        <td
          data-blame-cell=""
          data-blame-hovered={isHovered ? "true" : undefined}
          data-blame-oid={blamed?.oid}
          className={blameCellRecipe({ hovered: isHovered })}
          onMouseEnter={
            blamed
              ? () => {
                  if (useUi.getState().hoveredBlameOid !== blamed.oid) {
                    setHoveredBlameOid(blamed.oid);
                  }
                }
              : () => {
                  if (useUi.getState().hoveredBlameOid !== null) {
                    setHoveredBlameOid(null);
                  }
                }
          }
          onMouseLeave={
            blamed
              ? (event) => {
                  const related =
                    event.relatedTarget instanceof HTMLElement
                      ? event.relatedTarget.closest<HTMLElement>("[data-blame-oid]")
                      : null;
                  if (related?.dataset.blameOid !== blamed.oid) {
                    setHoveredBlameOid(null);
                  }
                }
              : undefined
          }
        >
          {blamed && (
            <span
              className={`blame-gutter-stripe blame-age-${bucket}${isHovered ? " blame-highlight" : ""}`}
            />
          )}
          {blockStart && blamed && (
            <span className={blobClasses.blameBlock}>
              <span className={blobClasses.blameAuthor} title={blamed.author}>
                {blamed.author}
              </span>
              {relDate && (
                <span data-blame-date="" className={blobClasses.blameDate}>
                  {relDate}
                </span>
              )}
              <Tooltip content={`Open commit ${blamed.short}: ${blamed.summary}`}>
                <button
                  type="button"
                  className={blobClasses.blameShaBtn}
                  onClick={(event) => openBlamedCommit(blamed, event)}
                >
                  {blamed.shallow ? `≤ ${blamed.short}` : blamed.short}
                </button>
              </Tooltip>
              <span className={blobClasses.blameActions}>
                {canViewAtCommit && (
                  <Tooltip
                    content={`View file at ${blamed.short} (version that introduced this line)`}
                  >
                    <button
                      type="button"
                      className={blobClasses.blameActionBtn}
                      aria-label="View file at this commit"
                      onClick={() => blameAtCommit(blamed)}
                    >
                      <FileCode size={11} />
                    </button>
                  </Tooltip>
                )}
                <Tooltip content={why ?? "Blame before this change"}>
                  <button
                    type="button"
                    className={blobClasses.blameActionBtn}
                    aria-label="Blame before this change"
                    disabled={why !== null}
                    onClick={() => void blameBefore(blamed)}
                  >
                    <Undo2 size={11} />
                  </button>
                </Tooltip>
              </span>
            </span>
          )}
        </td>
      )}
      <td data-lineno="" className={blobClasses.lineno}>
        {lineNum}
      </td>
      <td
        data-code-cell
        data-side="RIGHT"
        data-line={lineNum}
        className={blobClasses.code}
        dangerouslySetInnerHTML={innerHtml}
      />
      {hasOccurrenceMark(marksKey) && (
        <RestoreSelection cell={{ kind: "blob", panelId, path, rev, line: lineNum }} html={html} />
      )}
    </tr>
  );
});

const mermaidBlobWrapClass = css({
  padding: "5",
});

export const BlobPane = ({ panelId }: BlobPaneProps): ReactNode => {
  const panel = useUi((state) =>
    state.activeCommit !== null
      ? state.activeCommit.blob?.id === panelId
        ? state.activeCommit.blob
        : state.panels.panels.find((p) => p.id === panelId)
      : state.panels.panels.find((p) => p.id === panelId),
  );
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const session = useSession().data;
  const targetLineRef = useRef<HTMLTableRowElement | null>(null);
  const historyBtnRef = useRef<HTMLButtonElement | null>(null);
  const [blameOn, setBlameOn] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);

  useEffect(() => registerBlobBlame(panelId, () => setBlameOn((v) => !v)), [panelId]);

  const repoPath = activeCommit ? activeCommit.repoPath : (pr?.repoPath ?? session?.repo ?? "");

  const blobHistory = useMemo(() => {
    const activeVisit = panel?.blobHistory?.stack[panel.blobHistory.at];
    if (panel?.blobHistory && activeVisit?.path === panel.path && activeVisit?.rev === panel.rev) {
      return panel.blobHistory;
    }
    return panel?.path && panel.rev
      ? { stack: [{ path: panel.path, rev: panel.rev, line: panel.line ?? null }], at: 0 }
      : { stack: [], at: 0 };
  }, [panel?.blobHistory, panel?.path, panel?.rev, panel?.line]);

  const place =
    blobHistory.stack[blobHistory.at] ??
    (panel?.path && panel.rev
      ? { path: panel.path, rev: panel.rev, line: panel.line ?? null }
      : null);
  const visitKey = place
    ? `${place.path}\u0000${place.rev}\u0000${place.line ?? ""}\u0000${panel?.jumpSeq ?? 0}`
    : "";

  // Tracks the active async `line-before` lookup for this exact visit (`visitKey`):
  // any navigation (Back, Forward, History popover jump, external jump) changes
  // `visitKey`, automatically dropping stale in-flight lookups and clearing notes.
  const askedRef = useRef<{ visitKey: string; token: object } | null>(null);
  const [noteState, setNoteState] = useState<{ visitKey: string; text: string } | null>(null);
  if (askedRef.current && askedRef.current.visitKey !== visitKey) {
    askedRef.current = null;
  }
  const note = noteState?.visitKey === visitKey ? noteState.text : null;

  const path = place?.path ?? null;
  const rev = place?.rev ?? null;
  const targetLine = place?.line ?? null;
  const liveBlobRef = useRef<{
    key: string;
    path: string;
    rev: string;
    line: number | null;
  } | null>(null);
  liveBlobRef.current = path && rev ? { key: visitKey, path, rev, line: targetLine } : null;
  const memoryKey = pr && activeCommit === null ? `${pr.locator}|${panelId}` : null;
  useEffect(() => {
    if (!memoryKey) return undefined;
    return registerPane(memoryKey, {
      captureBlob: () => {
        const current = liveBlobRef.current;
        if (!current) return null;
        const p = useUi.getState().panels.panels.find((entry) => entry.id === panelId);
        const storeKey =
          p?.path && p.rev
            ? `${p.path}\u0000${p.rev}\u0000${p.line ?? ""}\u0000${p.jumpSeq ?? 0}`
            : "";
        if (current.key !== storeKey) return null;
        let line = current.line;
        const scrollEl = scroller.current;
        if (scrollEl && scrollEl.scrollTop > 0) {
          const scrollRect = scrollEl.getBoundingClientRect();
          const targetEl = targetLineRef.current;
          const targetRect = targetEl?.getBoundingClientRect();
          const targetVisible =
            line !== null &&
            targetRect !== undefined &&
            (scrollRect.height <= 0 ||
              (targetRect.bottom > scrollRect.top && targetRect.top < scrollRect.bottom));
          if (!targetVisible) {
            const visible = firstVisibleCellKey(scrollEl);
            const parsed = visible ? Number(visible.key.split(":")[1]) : Number.NaN;
            if (Number.isFinite(parsed) && parsed > 0) line = parsed;
          }
        }
        return { path: current.path, rev: current.rev, line };
      },
    });
  }, [memoryKey, panelId]);

  const readScope = useReadScope();
  const query = useBlob(repoPath, path, rev, Boolean(path && rev && repoPath));
  // The text the pane shows: the blob within the server's size limit. Past it
  // (`tooLarge`) the pane only says so. Blame and highlighting still start in
  // parallel with the blob (no extra round-trip on the common path); their
  // answers render only through `shown`, so a too-large file shows neither, and
  // once the blob is known to be too large (a revisit) neither is asked again.
  const shown = query.data && !query.data.tooLarge ? query.data : null;
  const tooLarge = query.data?.tooLarge === true;
  const blame = useRepoFileBlame(repoPath, path, rev, blameOn && !tooLarge, !showIgnored);
  const blameByLine = useMemo(
    () => new Map((blame.data?.lines ?? []).map((line) => [line.line, line])),
    [blame.data],
  );

  const step = (by: -1 | 1): void => {
    askedRef.current = null;
    stepBlobVisit(panelId, by);
  };
  const history = blame.data?.history ?? "full";
  const askFor = useCallback(
    (line: BlameLine): LineBeforeAsk => ({
      scope: readScope,
      repoPath,
      rev: line.oid,
      path: line.pathAtCommit ?? path ?? "",
      line: line.originalLine ?? line.line,
      history,
    }),
    [readScope, repoPath, path, history],
  );
  const openBlamedCommit = useCallback(
    (line: BlameLine, event: ReactMouseEvent<HTMLButtonElement>): void => {
      if (!repoPath) return;
      const atPath = line.pathAtCommit ?? path ?? "";
      const atLine = line.originalLine ?? line.line;
      activateBlamedCommit(repoPath, line.oid, atPath, {
        ...(line.previous ? { parent: line.previous.oid } : {}),
        focus: { path: atPath, line: atLine },
        standalone: event.metaKey || event.ctrlKey || event.altKey,
        fromBlob: true,
      });
    },
    [repoPath, path],
  );
  const blameAtCommit = useCallback(
    (line: BlameLine): void => {
      askedRef.current = null;
      pushBlobVisit(panelId, {
        path: line.pathAtCommit ?? path ?? "",
        rev: line.oid,
        line: line.originalLine ?? line.line,
      });
    },
    [panelId, path],
  );
  const blameBefore = useCallback(
    async (line: BlameLine): Promise<void> => {
      const token = {};
      const startKey = visitKey;
      askedRef.current = { visitKey: startKey, token };
      const isCurrentAsk = (): boolean =>
        askedRef.current?.token === token && askedRef.current.visitKey === startKey;
      try {
        const before = await fetchLineBefore(askFor(line));
        if (!isCurrentAsk()) return;
        askedRef.current = null;
        if (before.kind === "none") {
          setNoteState({ visitKey: startKey, text: LINE_BEFORE_NONE_TEXT[before.reason] });
          return;
        }
        if (before.kind === "retry") {
          setNoteState({ visitKey: startKey, text: `${retryText(before.reason)} — try again` });
          return;
        }
        pushBlobVisit(panelId, {
          path: before.path,
          rev: before.parent,
          line: before.line,
          ...(before.kind === "likely" ? { notice: "Likely previous version" } : {}),
          ...(before.kind === "nearest"
            ? { notice: "This line was rewritten here — showing the nearest line" }
            : {}),
        });
      } catch (error) {
        if (!isCurrentAsk()) return;
        askedRef.current = null;
        setNoteState({
          visitKey: startKey,
          text: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [askFor, panelId, visitKey],
  );

  const paneRef = useRef<HTMLDivElement | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const active = useUi((s) =>
    s.activeCommit !== null
      ? s.commitActiveSurface === "blob" && s.activeCommit.blob?.id === panelId
      : s.panels.active === panelId || (panelId === "main" && s.panels.panels.length === 0),
  );
  const definitionPeek = useDefinitionPeek(paneRef, active);
  const findOpen = useUi((s) => !!s.find[panelId]?.open);
  const findDoc = path && rev ? `blob:${repoPath}@${rev}:${path}` : null;
  const surface = useMemo(
    () => ({
      docId: () => findDoc,
      activePath: () => path,
      anchorKey: () => firstVisibleCellKey(scroller.current),
      canSearchWholeFile: () => false,
      readSources: () => ({
        view: "unified" as const,
        files:
          !path || query.data?.tooLarge || shown?.binary || (query.isError && !query.data)
            ? []
            : [
                {
                  path,
                  eligibility: query.data ? ("loaded" as const) : ("missing" as const),
                  blob: query.data,
                  response: null,
                  file: null,
                  hunks: null,
                  whitespace: undefined,
                },
              ],
      }),
    }),
    [findDoc, path, query.data, query.isError],
  );
  useRegisteredFindSurface(panelId, surface);
  useSurfaceFindReveal(panelId, scroller, findDoc, Boolean(panel && path && rev && place));
  const repoRef = useMemo(() => (repoPath ? { repoPath } : null), [repoPath]);
  const highlightSide = useMemo(
    () => (path && rev && repoPath && !shown?.binary && !tooLarge ? { blob: "", rev, path } : null),
    [path, rev, repoPath, shown?.binary, tooLarge],
  );
  const highlightedLines = useBlobHighlight(highlightSide, repoRef);
  const resolvedOid = query.data?.oid ?? rev ?? "";
  const webUrl = useWebUrl();
  const gitHubUrl =
    webUrl && repoPath && path && resolvedOid
      ? webUrl(
          `/${repoPath.split("/").map(encodeURIComponent).join("/")}/blob/${encodeURIComponent(resolvedOid)}/${path.split("/").map(encodeURIComponent).join("/")}`,
        )
      : null;
  const revMatchesActiveCommit = Boolean(
    activeCommit &&
    activeCommit.repoPath === repoPath &&
    (activeCommit.oid === resolvedOid || activeCommit.oid === rev),
  );
  const diffParent = revMatchesActiveCommit ? activeCommit?.parent : undefined;
  const diffQuery = useCommitDiff(repoPath, rev, {
    path: path ?? undefined,
    parent: diffParent,
    enabled: Boolean(path && rev && repoPath),
  });
  const diffFiles = Array.isArray(diffQuery.data?.files) ? diffQuery.data.files : null;
  const needHistory =
    historyOpen || revMatchesActiveCommit || (diffFiles !== null && diffFiles.length === 0);
  const historyQuery = useRepoHistory(
    repoPath,
    path,
    rev,
    Boolean(path && rev && repoPath && needHistory),
  );

  const commitAddedLines = useMemo(() => {
    const set = new Set<number>();
    const file = diffQuery.data?.files?.find((f) => f.path === path) ?? diffQuery.data?.files?.[0];
    // For a newly added file, every line is "added" — tinting the entire snapshot
    // green drowns syntax and blame colors without adding signal.
    if (file && file.status !== "added") {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.type === "add" && line.newNumber !== null) {
            set.add(line.newNumber);
          }
        }
      }
    }
    return set;
  }, [diffQuery.data, path]);

  const isMermaidFile = isMermaidFilename(path);
  const [mermaidMode, setMermaidMode] = useState<RenderedDiffViewMode>(() =>
    targetLine !== null ? "raw" : "rendered",
  );
  const mermaidText = useMemo(
    () => (isMermaidFile && shown && !shown.binary ? shown.lines.join("\n") : null),
    [isMermaidFile, shown],
  );
  // Reveal Raw automatically when source-line interactions (blame, Find) are active.
  const showRenderedMermaid =
    isMermaidFile && mermaidMode === "rendered" && mermaidText !== null && !blameOn && !findOpen;

  // When a jump explicitly targets a line on a Mermaid blob, switch to Raw so
  // the target row mounts and scrolls into view.
  useEffect(() => {
    if (isMermaidFile && targetLine !== null) {
      setMermaidMode("raw");
    }
  }, [isMermaidFile, targetLine, panel?.jumpSeq]);

  useEffect(() => {
    if (!showRenderedMermaid && targetLineRef.current) {
      targetLineRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [query.data, targetLine, panel?.jumpSeq, showRenderedMermaid]);

  if (!panel || !path || !rev || !place) {
    return (
      <div className={blobClasses.container}>
        <EmptyState>No file or revision specified.</EmptyState>
      </div>
    );
  }

  const shortRev = rev.slice(0, 7);
  const historyCommits = Array.isArray(historyQuery.data?.commits)
    ? historyQuery.data.commits
    : null;
  const revTouchedFile =
    diffFiles !== null
      ? diffFiles.length > 0
      : historyCommits !== null
        ? historyCommits[0] !== undefined &&
          (historyCommits[0].oid === resolvedOid || historyCommits[0].oid === rev)
        : !revMatchesActiveCommit;
  const lastTouchingCommit =
    !revTouchedFile || revMatchesActiveCommit
      ? (historyCommits?.find(
          (c) =>
            !(activeCommit && activeCommit.repoPath === repoPath && c.oid === activeCommit.oid),
        ) ?? null)
      : null;
  const isPreviousChange = revTouchedFile && revMatchesActiveCommit;
  const shallowWithoutCommit =
    (!revTouchedFile || revMatchesActiveCommit) &&
    lastTouchingCommit === null &&
    historyCommits !== null &&
    historyCommits.length === 0 &&
    historyQuery.data?.history === "shallow";

  const handleOpenCommit = (): void => {
    if (repoPath && rev) {
      openOrFocusCommit(
        repoPath,
        resolvedOid || rev,
        path,
        targetLine !== null ? { focus: { path, line: targetLine } } : {},
      );
    }
  };

  const handleOpenLastCommit = (): void => {
    if (repoPath && lastTouchingCommit) {
      openOrFocusCommit(
        repoPath,
        lastTouchingCommit.oid,
        lastTouchingCommit.path,
        lastTouchingCommit.parent ? { parent: lastTouchingCommit.parent } : {},
      );
    }
  };

  return (
    <div
      ref={paneRef}
      data-panel-id={panelId}
      className={blobClasses.container}
      role="region"
      aria-label={`${path} at ${shortRev}`}
      onPointerDownCapture={() => {
        const state = useUi.getState();
        if (state.activeCommit !== null) {
          setCommitActiveSurface("blob");
        } else if (panelId && state.panels.active !== panelId) {
          setActivePanel(panelId);
        }
      }}
    >
      <header className={blobClasses.header}>
        <HStack gap="3" className={headerLeftClass}>
          <Tooltip content="Pinned snapshot (immune to PR scope changes)">
            <span className={blobClasses.pinIcon} aria-label="Pinned snapshot">
              <Pin size={12} />
            </span>
          </Tooltip>
          <Text size="caption" weight="semibold" truncate title={path}>
            {path}
          </Text>
          <Badge tone="neutral" mono size="sm">
            @{shortRev}
          </Badge>
          {commitAddedLines.size > 0 && (
            <Badge tone="success" mono size="sm">
              +{commitAddedLines.size} in this commit
            </Badge>
          )}
        </HStack>
        <HStack gap="2" className={headerActionsClass}>
          {isMermaidFile && shown && !shown.binary && (
            <Segmented<RenderedDiffViewMode>
              value={showRenderedMermaid ? "rendered" : "raw"}
              onValueChange={(next) => {
                setMermaidMode(next);
                if (next === "rendered" && blameOn) {
                  setBlameOn(false);
                }
                if (next === "rendered" && findOpen) {
                  findController(panelId).close();
                }
              }}
              options={RENDERED_VIEW_OPTIONS}
              size="mini"
              aria-label="Mermaid blob view"
            />
          )}
          {blobHistory.stack.length > 1 && (
            <span
              className={blobClasses.visitStepper}
              role="group"
              aria-label="Snapshot navigation"
            >
              <Tooltip content="Back to the previous place you opened">
                <button
                  type="button"
                  className={blobClasses.stepBtn}
                  aria-label="Back"
                  disabled={blobHistory.at === 0}
                  onClick={() => step(-1)}
                >
                  <ArrowLeft size={12} />
                </button>
              </Tooltip>
              <span className={blobClasses.stepCount} aria-hidden="true">
                {blobHistory.at + 1}/{blobHistory.stack.length}
              </span>
              <Tooltip content="Forward to the next place you opened">
                <button
                  type="button"
                  className={blobClasses.stepBtn}
                  aria-label="Forward"
                  disabled={blobHistory.at >= blobHistory.stack.length - 1}
                  onClick={() => step(1)}
                >
                  <ArrowRight size={12} />
                </button>
              </Tooltip>
            </span>
          )}
          <Tooltip content="Commits that touched this file up to this snapshot">
            <button
              ref={historyBtnRef}
              type="button"
              className={headerActionBtnRecipe({ icon: true })}
              aria-pressed={historyOpen}
              aria-label="History"
              onClick={() => setHistoryOpen((open) => !open)}
            >
              <HistoryIcon />
            </button>
          </Tooltip>
          {historyOpen && (
            <Popover.Root
              open={historyOpen}
              onOpenChange={(next) => {
                if (!next) setHistoryOpen(false);
              }}
            >
              <Popover.Portal>
                <Popover.Positioner
                  anchor={historyBtnRef}
                  side="bottom"
                  align="end"
                  sideOffset={6}
                  className={popoverLayerClass}
                >
                  <Popover.Popup
                    className={blamePopoverClass}
                    data-blame-popover=""
                    role="dialog"
                    aria-label="History"
                    initialFocus={false}
                  >
                    <HistoryPopoverContent
                      path={path}
                      rev={rev}
                      repo={repoPath || undefined}
                      onSelectSnapshot={(snapPath, snapRev) => {
                        askedRef.current = null;
                        pushBlobVisit(panelId, { path: snapPath, rev: snapRev, line: null });
                      }}
                      onClose={() => setHistoryOpen(false)}
                    />
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          )}
          <Tooltip
            content={withShortcut(
              blameOn ? "Hide blame" : "Who last changed each line",
              "pr.toggleBlameGutter",
            )}
          >
            <button
              type="button"
              className={headerActionBtnRecipe()}
              aria-pressed={blameOn}
              onClick={() => setBlameOn(!blameOn)}
            >
              <History size={12} />
              <span>Blame</span>
            </button>
          </Tooltip>
          {revTouchedFile && !revMatchesActiveCommit ? (
            <Tooltip content="This commit's changes, in a commit tab">
              <button type="button" className={headerActionBtnRecipe()} onClick={handleOpenCommit}>
                <GitCommit size={12} />
                <span>Open commit</span>
              </button>
            </Tooltip>
          ) : lastTouchingCommit ? (
            <Tooltip
              content={
                isPreviousChange
                  ? `Previous commit to touch ${path} (${lastTouchingCommit.short}): ${lastTouchingCommit.subject}`
                  : `Last commit to touch ${path} (${lastTouchingCommit.short}): ${lastTouchingCommit.subject}`
              }
            >
              <button
                type="button"
                className={headerActionBtnRecipe()}
                onClick={handleOpenLastCommit}
              >
                <GitCommit size={12} />
                <span>{isPreviousChange ? "Previous change" : "Last commit"}</span>
              </button>
            </Tooltip>
          ) : shallowWithoutCommit ? (
            <Tooltip content={LINE_BEFORE_NONE_TEXT.shallow}>
              <button type="button" className={headerActionBtnRecipe()} disabled>
                <GitCommit size={12} />
                <span>{isPreviousChange ? "Previous change" : "Last commit"}</span>
              </button>
            </Tooltip>
          ) : null}
          <button
            type="button"
            className={headerActionBtnRecipe({ icon: true })}
            onClick={() => closePanelById(panelId)}
            aria-label="Close snapshot panel"
          >
            <X size={13} />
          </button>
        </HStack>
      </header>

      {place.notice && <Notice>{place.notice}</Notice>}
      {note && <Notice>{note}</Notice>}
      {blameOn &&
        (!query.isError || Boolean(query.data)) &&
        !tooLarge &&
        blame.isError &&
        (!isSnapshotChangedError(blame.error) || !blame.data) && (
          <Notice>
            {isSnapshotChangedError(blame.error) ? (
              <SnapshotNoticeContent action />
            ) : (
              <>
                <span>Couldn't load blame: {blame.error.message}</span>{" "}
                <Button variant="ghost" size="sm" onClick={() => void blame.refetch()}>
                  Retry
                </Button>
              </>
            )}
          </Notice>
        )}
      {blameOn &&
        blame.data &&
        !tooLarge &&
        (blame.data.ignoredRevs > 0 || blame.data.ignoredUnavailable > 0 || showIgnored) && (
          <Notice>
            {showIgnored ? (
              <span>Showing changes ignored by .git-blame-ignore-revs</span>
            ) : (
              <span>
                Ignoring {blame.data.ignoredRevs} revision
                {blame.data.ignoredRevs === 1 ? "" : "s"} from .git-blame-ignore-revs
                {blame.data.ignoredUnavailable > 0 &&
                  ` (${blame.data.ignoredUnavailable} not downloaded, so not ignored)`}
              </span>
            )}{" "}
            <Button variant="ghost" size="sm" onClick={() => setShowIgnored(!showIgnored)}>
              {showIgnored ? "Hide ignored changes" : "Show ignored changes"}
            </Button>
          </Notice>
        )}
      <div
        className={blobClasses.scrollArea}
        ref={scroller}
        data-find-root
        data-find-open={findOpen || undefined}
      >
        <div
          data-find-document
          className={
            query.isPending || query.isError || query.data?.tooLarge || shown?.binary
              ? emptyWrapperClass
              : undefined
          }
        >
          {query.isPending && (
            <EmptyState>
              <LoadingLine text="Loading historical snapshot…" />
            </EmptyState>
          )}
          {query.isError && (!isSnapshotChangedError(query.error) || !query.data) && (
            <EmptyState>
              {isSnapshotChangedError(query.error)
                ? SNAPSHOT_CHANGED_NOTICE
                : isRepoMismatchError(query.error)
                  ? REPO_MISMATCH_MESSAGE
                  : `Failed to load file at ${shortRev}: ${query.error.message}`}
            </EmptyState>
          )}
          {query.data?.tooLarge && (
            <EmptyState>
              Too large to show here ({formatBytes(query.data.size)})
              {gitHubUrl !== null && (
                <>
                  {" · "}
                  <Button variant="ghost" size="sm" onClick={() => openInBrowser(gitHubUrl)}>
                    Open on GitHub
                  </Button>
                </>
              )}
            </EmptyState>
          )}
          {shown && shown.binary && (
            <EmptyState>Binary file cannot be displayed in text viewer.</EmptyState>
          )}
          {(!query.isError || isSnapshotChangedError(query.error)) &&
            shown &&
            !shown.binary &&
            (showRenderedMermaid ? (
              <div className={mermaidBlobWrapClass} data-blob-mermaid="">
                <MermaidDiagram
                  source={mermaidText}
                  title={path}
                  spacing="flush"
                  showSourceToggle={false}
                />
              </div>
            ) : (
              <table
                className={blobClasses.table}
                data-repo={repoPath}
                data-panel-id={panelId}
                data-path={path}
                data-rev={rev}
              >
                <tbody>
                  {shown.lines.map((lineText, idx) => {
                    const lineNum = idx + 1;
                    const blamed = blameOn ? blameByLine.get(lineNum) : undefined;
                    const blockStart =
                      blamed !== undefined && !continues(blameByLine.get(lineNum - 1), blamed);
                    return (
                      <BlobRow
                        key={lineNum}
                        panelId={panelId}
                        path={path}
                        rev={rev}
                        resolvedOid={resolvedOid}
                        lineText={lineText}
                        lineHtml={lineHtml(highlightedLines, lineNum, lineText, path)}
                        lineNum={lineNum}
                        isTarget={targetLine === lineNum}
                        targetLineRef={targetLine === lineNum ? targetLineRef : undefined}
                        isAdded={commitAddedLines.has(lineNum)}
                        blameOn={blameOn}
                        blamed={blamed}
                        blockStart={blockStart}
                        askFor={askFor}
                        openBlamedCommit={openBlamedCommit}
                        blameAtCommit={blameAtCommit}
                        blameBefore={blameBefore}
                      />
                    );
                  })}
                </tbody>
              </table>
            ))}
        </div>
      </div>
      {definitionPeek}
    </div>
  );
};
