import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { BlameLine, LineBeforePayload } from "@purr/api-types";
import { ArrowLeft, ArrowRight, History, Pin, GitCommit, Undo2, X } from "lucide-react";

import { retryText } from "../lib/lineHistory.ts";
import { cellMarksKey, renderMarkedCellHtml, hasOccurrenceMark } from "../lib/findMarks.ts";
import { useRegisteredFindSurface } from "../lib/findSources.ts";
import { firstVisibleCellKey, useSurfaceFindReveal } from "../lib/findGeometry.ts";
import { RestoreSelection } from "../lib/selectionOccurrences.ts";
import { lineHtml, useBlobHighlight } from "../lib/useBlobHighlight.ts";
import {
  fetchLineBefore,
  type LineBeforeAsk,
  useBlob,
  useCachedLineBefore,
  useCommitDiff,
  useRepoFileBlame,
  useSession,
} from "../queries.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SnapshotNoticeContent, SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import {
  closePanelById,
  prTabKey,
  setActivePanel,
  setCommitActiveSurface,
  useUi,
} from "../store.ts";
import { registerPane } from "../navRegistry.ts";
import { openCommitSession } from "../actions.ts";
import { css, cva, sva } from "styled-system/css";
import { Badge, Button, EmptyState, HStack, IconButton, Text, Toggle } from "@/ui";
import { useDefinitionPeek } from "./DefinitionPeek.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { Notice } from "@/ui";

const blobPaneRecipe = sva({
  slots: [
    "container",
    "header",
    "pinIcon",
    "scrollArea",
    "table",
    "lineno",
    "code",
    "blameCell",
    "blameBlock",
    "blameSha",
    "blameAuthor",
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
    header: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      paddingBlock: "3",
      paddingInline: "5",
      background: "bg.sunken",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "border.muted",
      fontSize: "small",
      minHeight: "renderedRawToolbarH",
      boxSizing: "border-box",
      flexShrink: "0",
    },
    pinIcon: {
      color: "accent",
      display: "flex",
      alignItems: "center",
      flexShrink: "0",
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
    },
    lineno: {
      width: "[50px]",
      minWidth: "[50px]",
      maxWidth: "[50px]",
      textAlign: "right",
      paddingBlock: "0",
      paddingInline: "4",
      userSelect: "none",
      color: "[color-mix(in srgb, {colors.text.muted} 75%, transparent)]",
      borderRightWidth: "1px",
      borderRightStyle: "solid",
      borderRightColor: "border.muted",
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
    blameCell: {
      width: "[1%]",
      whiteSpace: "nowrap",
      paddingBlock: "0",
      paddingInline: "4",
      fontSize: "small",
      color: "text.muted",
      borderRightWidth: "1px",
      borderRightStyle: "solid",
      borderRightColor: "border.muted",
      verticalAlign: "top",
    },
    blameBlock: {
      display: "inline-flex",
      alignItems: "center",
      gap: "3",
    },
    blameSha: {
      fontFamily: "mono",
    },
    blameAuthor: {
      maxWidth: "[10em]",
      overflow: "hidden",
      textOverflow: "ellipsis",
    },
  },
});

const blobClasses = blobPaneRecipe();

const blobRowRecipe = cva({
  base: {},
  variants: {
    target: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 18%, transparent)]",
        "& td[data-lineno]": {
          color: "accent",
          fontWeight: "semibold",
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

export interface BlobPaneProps {
  panelId: string;
}

/** A file at a revision, and the line in it the pane shows. */
interface Place {
  path: string;
  rev: string;
  line: number | null;
  /** How the place was reached, when it isn't certain. */
  notice?: string;
}

const NONE: Record<Extract<LineBeforePayload, { kind: "none" }>["reason"], string> = {
  created: "The file was created in this commit",
  root: "This is the repository's first commit",
  shallow: "Older history isn't downloaded",
  binary: "This is a binary change: there are no lines to follow",
};

const continues = (previous: BlameLine | undefined, line: BlameLine): boolean =>
  previous !== undefined &&
  previous.oid === line.oid &&
  previous.pathAtCommit === line.pathAtCommit &&
  (previous.originalLine ?? previous.line) + 1 === (line.originalLine ?? line.line);

interface BlobRowProps {
  panelId: string;
  path: string;
  rev: string;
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
  blameBefore: (line: BlameLine) => Promise<void>;
}

const BlobRow = memo(function BlobRow({
  panelId,
  path,
  rev,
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
  const html = renderMarkedCellHtml(rowHtml, lineText, marksKey);
  const innerHtml = useMemo(() => ({ __html: html }), [html]);
  const ask = blamed && blockStart ? askFor(blamed) : null;
  const kept = useCachedLineBefore(ask);
  const why =
    kept?.kind === "none" ? NONE[kept.reason] : blamed?.noEarlier ? NONE[blamed.noEarlier] : null;
  const rowClass = isTarget || isAdded ? blobRowRecipe({ target: isTarget, added: isAdded }) : "";

  return (
    <tr key={lineNum} ref={isTarget ? targetLineRef : undefined} className={rowClass || undefined}>
      {blameOn && (
        <td className={blobClasses.blameCell}>
          {blockStart && blamed && (
            <span className={blobClasses.blameBlock}>
              <Tooltip content={blamed.summary}>
                <span className={blobClasses.blameSha}>
                  {blamed.shallow ? `≤ ${blamed.short}` : blamed.short}
                </span>
              </Tooltip>
              <span className={blobClasses.blameAuthor}>{blamed.author}</span>
              <Tooltip content={why ?? "Blame before this change"}>
                <IconButton
                  variant="ghost"
                  size="xs"
                  aria-label="Blame before this change"
                  disabled={why !== null}
                  onClick={() => void blameBefore(blamed)}
                  icon={<Undo2 size={12} />}
                />
              </Tooltip>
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

export const BlobPane = ({ panelId }: BlobPaneProps): ReactNode => {
  const panel = useUi((state) => state.panels.panels.find((p) => p.id === panelId));
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const session = useSession().data;
  const targetLineRef = useRef<HTMLTableRowElement | null>(null);

  const owner = pr?.owner ?? activeCommit?.owner ?? session?.repo.split("/")[0] ?? "";
  const repo = pr?.repo ?? activeCommit?.repo ?? session?.repo.split("/")[1] ?? "";

  // The revisions visited with "Blame before this change", for back and forward.
  const origin: Place | null =
    panel?.path && panel.rev
      ? { path: panel.path, rev: panel.rev, line: panel.line ?? null }
      : null;
  const originKey = origin
    ? `${origin.path}\u0000${origin.rev}\u0000${origin.line ?? ""}\u0000${panel?.jumpSeq ?? 0}`
    : "";
  // `asked` is the lookup the pane is waiting on: a click replaces it, and so
  // does any move (Back, Forward, an answer landing, another origin). An
  // answer lands only while its own lookup is still the one asked, so a later
  // click wins and an answer after the pane moved on is dropped. Its note (why
  // it couldn't go back) belongs to the visit it was asked from.
  const [visits, setVisits] = useState<{
    key: string;
    stack: Place[];
    at: number;
    note: { at: number; text: string } | null;
    asked: object | null;
  }>({ key: originKey, stack: origin ? [origin] : [], at: 0, note: null, asked: null });
  if (visits.key !== originKey) {
    setVisits({ key: originKey, stack: origin ? [origin] : [], at: 0, note: null, asked: null });
  }
  const place = visits.key === originKey ? visits.stack[visits.at] : origin;
  const note = visits.note?.at === visits.at ? visits.note.text : null;
  const [blameOn, setBlameOn] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);

  const path = place?.path ?? null;
  const rev = place?.rev ?? null;
  const targetLine = place?.line ?? null;
  const liveBlobRef = useRef<{
    key: string;
    path: string;
    rev: string;
    line: number | null;
  } | null>(null);
  liveBlobRef.current = path && rev ? { key: originKey, path, rev, line: targetLine } : null;
  const memoryKey = pr && activeCommit === null ? `${prTabKey(pr)}|${panelId}` : null;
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
  const blame = useRepoFileBlame(owner, repo, path, rev, blameOn, !showIgnored);
  const blameByLine = useMemo(
    () => new Map((blame.data?.lines ?? []).map((line) => [line.line, line])),
    [blame.data],
  );

  const step = (by: -1 | 1): void => {
    setVisits((v) => ({
      ...v,
      at: Math.min(v.stack.length - 1, Math.max(0, v.at + by)),
      asked: null,
    }));
  };
  const history = blame.data?.history ?? "full";
  /** A block's lookup: its line at its commit, under the history its blame saw. */
  const askFor = useCallback(
    (line: BlameLine): LineBeforeAsk => ({
      owner,
      repo,
      rev: line.oid,
      path: line.pathAtCommit ?? path ?? "",
      line: line.originalLine ?? line.line,
      history,
    }),
    [owner, repo, path, history],
  );
  const blameBefore = useCallback(
    async (line: BlameLine): Promise<void> => {
      const ask = {};
      setVisits((current) => ({ ...current, asked: ask }));
      /** Applies the answer while this lookup is still the one the pane waits on. */
      const land = (apply: (current: typeof visits) => typeof visits): void =>
        setVisits((current) =>
          current.asked === ask ? { ...apply(current), asked: null } : current,
        );
      const noted = (text: string) => (current: typeof visits) => ({
        ...current,
        note: { at: current.at, text },
      });
      try {
        const before = await fetchLineBefore(askFor(line));
        if (before.kind === "none") return land(noted(NONE[before.reason]));
        if (before.kind === "retry") return land(noted(`${retryText(before.reason)} — try again`));
        const next: Place = {
          path: before.path,
          rev: before.parent,
          line: before.line,
          ...(before.kind === "likely" ? { notice: "Likely previous version" } : {}),
          ...(before.kind === "nearest"
            ? { notice: "This line was rewritten here — showing the nearest line" }
            : {}),
        };
        land((current) => ({
          ...current,
          stack: [...current.stack.slice(0, current.at + 1), next],
          at: current.at + 1,
          note: null,
        }));
      } catch (error) {
        land(noted(error instanceof Error ? error.message : String(error)));
      }
    },
    [askFor],
  );

  const query = useBlob(owner, repo, path, rev, Boolean(path && rev && owner && repo));
  const paneRef = useRef<HTMLDivElement | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const active = useUi((s) =>
    s.activeCommit !== null
      ? s.commitActiveSurface === "blob" && s.commitBlobPanelId === panelId
      : s.panels.active === panelId || (panelId === "main" && s.panels.panels.length === 0),
  );
  const definitionPeek = useDefinitionPeek(paneRef, active);
  const findOpen = useUi((s) => !!s.find[panelId]?.open);
  const findDoc = path && rev ? `blob:${owner}/${repo}@${rev}:${path}` : null;
  const surface = useMemo(
    () => ({
      docId: () => findDoc,
      activePath: () => path,
      anchorKey: () => firstVisibleCellKey(scroller.current),
      canSearchWholeFile: () => false,
      readSources: () => ({
        view: "unified" as const,
        files:
          !path || query.data?.binary || (query.isError && !query.data)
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
  const highlightSide = useMemo(
    () => (path && rev && owner && repo && !query.data?.binary ? { blob: "", rev, path } : null),
    [path, rev, owner, repo, query.data?.binary],
  );
  const repoRef = useMemo(() => (owner && repo ? { owner, repo } : null), [owner, repo]);
  const highlightedLines = useBlobHighlight(highlightSide, repoRef);
  const diffQuery = useCommitDiff(owner, repo, rev, {
    path: path ?? undefined,
    enabled: Boolean(path && rev && owner && repo),
  });

  const commitAddedLines = useMemo(() => {
    const set = new Set<number>();
    const file = diffQuery.data?.files?.find((f) => f.path === path) ?? diffQuery.data?.files?.[0];
    if (file) {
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

  useEffect(() => {
    if (targetLineRef.current) {
      targetLineRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [query.data, targetLine, panel?.jumpSeq]);

  if (!panel || !path || !rev || !place) {
    return (
      <div className={blobClasses.container}>
        <EmptyState>No file or revision specified.</EmptyState>
      </div>
    );
  }

  const shortRev = rev.slice(0, 7);

  const handleOpenCommit = (): void => {
    if (owner && repo && rev) {
      openCommitSession(owner, repo, rev, path);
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
        if (panelId && useUi.getState().panels.active !== panelId) {
          setActivePanel(panelId);
        }
        if (useUi.getState().activeCommit !== null) {
          setCommitActiveSurface("blob");
        }
      }}
    >
      <header className={blobClasses.header}>
        <HStack gap="4" className={headerLeftClass}>
          <Tooltip content="Pinned snapshot (immune to PR scope changes)">
            <span className={blobClasses.pinIcon} aria-label="Pinned snapshot">
              <Pin size={14} />
            </span>
          </Tooltip>
          <Text size="small" weight="semibold" truncate title={path}>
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
        <HStack gap="3" className={headerActionsClass}>
          {visits.stack.length > 1 && (
            <>
              <Tooltip content="Back to the previous place you opened">
                <IconButton
                  variant="ghost"
                  size="sm"
                  aria-label="Back"
                  disabled={visits.at === 0}
                  onClick={() => step(-1)}
                  icon={<ArrowLeft size={14} />}
                />
              </Tooltip>
              <Tooltip content="Forward to the next place you opened">
                <IconButton
                  variant="ghost"
                  size="sm"
                  aria-label="Forward"
                  disabled={visits.at >= visits.stack.length - 1}
                  onClick={() => step(1)}
                  icon={<ArrowRight size={14} />}
                />
              </Tooltip>
            </>
          )}
          <Tooltip content={blameOn ? "Hide blame" : "Who last changed each line"}>
            <Toggle variant="ghost" pressed={blameOn} onPressedChange={setBlameOn}>
              <History size={14} />
              <span>Blame</span>
            </Toggle>
          </Tooltip>
          <Tooltip content="This commit's changes, in a commit tab">
            <Button variant="ghost" size="sm" onClick={handleOpenCommit}>
              <GitCommit size={14} />
              <span>Open commit</span>
            </Button>
          </Tooltip>
          <IconButton
            variant="ghost"
            size="sm"
            onClick={() => closePanelById(panelId)}
            aria-label="Close snapshot panel"
            icon={<X size={14} />}
          />
        </HStack>
      </header>

      {place.notice && <Notice>{place.notice}</Notice>}
      {note && <Notice>{note}</Notice>}
      {blameOn && blame.isError && (!isSnapshotChangedError(blame.error) || !blame.data) && (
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
            query.isPending || query.isError || query.data?.binary ? emptyWrapperClass : undefined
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
                : `Failed to load file at ${shortRev}: ${query.error.message}`}
            </EmptyState>
          )}
          {query.data && query.data.binary && (
            <EmptyState>Binary file cannot be displayed in text viewer.</EmptyState>
          )}
          {(!query.isError || isSnapshotChangedError(query.error)) &&
            query.data &&
            !query.data.binary && (
              <table
                className={blobClasses.table}
                data-owner={owner}
                data-repo={repo}
                data-panel-id={panelId}
                data-path={path}
                data-rev={rev}
              >
                <tbody>
                  {query.data.lines.map((lineText, idx) => {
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
                        blameBefore={blameBefore}
                      />
                    );
                  })}
                </tbody>
              </table>
            )}
        </div>
      </div>
      {definitionPeek}
    </div>
  );
};
