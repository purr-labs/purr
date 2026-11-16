// The Blame panel: purr's unfair advantage over GitHub's web UI — blame and
// file history read straight off the local clone (or bare cache clone), so
// they're instant and work fully offline. Opened from the gutter's third
// line-actions affordance (a specific line) or the header's History button
// (just the file). Follows NotesPanel/InboxPanel's conventions: a fixed
// panel, dismissed by the global Escape handler (App.tsx), per-PR state
// stashed with the tab.

import { useContext, useState, type ReactNode } from "react";
import { Ellipsis, X } from "lucide-react";
import type {
  HistoryEntry,
  LineHistoryEntry,
  LineHistoryTop,
  LineNavigation,
  Side,
} from "@purr/api-types";

import { closeBlame, jumpToBlameCommit, openCommitSession, viewFileAtCommit } from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SnapshotNoticeContent, SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { RowRevsContext } from "../lib/rowRevs.ts";
import { leftCommitOf, parseScope, scopeRevs } from "../lib/scope.ts";
import { exactTime, relativeTimeLong } from "../lib/time.ts";
import { useHistory, useLineHistory, useSession, type LineHistoryResult } from "../queries.ts";
import {
  displayItems,
  endingText,
  entryLabel,
  isRetryable,
  offersDeepSearch,
  retryText,
  runLabel,
  type DisplayItem,
} from "../lib/lineHistory.ts";
import { ExcerptTable } from "./ExcerptTable.tsx";
import { formatBytes } from "../lib/storageFormat.ts";
import { useUi } from "../store.ts";
import { deepenLabel, useCloneHistory } from "./HistoryIndicator.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { css, cva } from "styled-system/css";
import { Button, IconButton } from "@/ui";

export const blamePopoverClass = css({
  minWidth: "[380px]",
  maxWidth: "[min(560px, calc(100vw - 32px))]",
  maxHeight: "[min(70vh, 560px)]",
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
  boxSizing: "border-box",
});

const blamePanelClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3",
  width: "[480px]",
  maxWidth: "[calc(100vw - 32px)]",
  maxHeight: "[420px]",
  minHeight: "[0]",
  minWidth: "[0]",
  overflowY: "auto",
  boxSizing: "border-box",
  fontSize: "small",
  paddingBlock: "5",
  paddingInline: "5.5",
  "& [data-excerpt-table]": {
    display: "block",
    maxWidth: "full",
    overflowX: "auto",
  },
});

const blameHeaderClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
});

const blameHeadingClass = css({
  fontSize: "body",
  fontWeight: "semibold",
});

const blamePathClass = css({
  fontFamily: "mono",
  fontSize: "caption",
  color: "text.muted",
  paddingBlockEnd: "2",
  wordBreak: "break-all",
});

const cloneBannerRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "4",
    flexWrap: "wrap",
    paddingBlock: "3",
    paddingInline: "4",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border",
    borderRadius: "control",
    fontSize: "small",
    color: "text.muted",
  },
  variants: {
    failed: {
      true: {
        color: "yellow",
      },
      false: {},
    },
  },
  defaultVariants: {
    failed: false,
  },
});

const cloneProgressClass = css({
  fontVariantNumeric: "tabular-nums",
  color: "text.muted",
});

const blameEmptyStateClass = css({
  display: "grid",
  placeItems: "center",
  height: "full",
  color: "text.muted",
});

const blameLineEmptyClass = css({
  color: "text.muted",
  fontSize: "body",
  paddingBlockEnd: "5",
});

const blameButtonSampleClass = css({
  display: "inline-block",
  width: "[16px]",
  height: "[16px]",
  lineHeight: "[16px]",
  textAlign: "center",
  borderRadius: "smAlt",
  background: "text.muted",
  color: "bg",
  fontWeight: "semibold",
  fontSize: "xs",
});

const blameLineInfoClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  borderRadius: "card",
  paddingBlock: "4",
  paddingInline: "4.5",
});

const blameLineCommitClass = css({
  display: "flex",
  alignItems: "baseline",
  gap: "4",
  flexWrap: "wrap",
});

const blameCommitLinkClass = css({
  fontFamily: "mono",
  background: "transparent",
  border: "none",
  color: "accent",
  fontWeight: "semibold",
  cursor: "pointer",
  padding: "0",
  font: "[inherit]",
});

const blameShallowShaClass = css({
  fontFamily: "mono",
  whiteSpace: "nowrap",
});

const blameLineAuthorClass = css({
  color: "text.muted",
  fontSize: "caption",
});

const blameLineSummaryClass = css({});

const blameLineActionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  paddingBlockStart: "1",
  flexWrap: "wrap",
});

const blameIgnoringClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  flexWrap: "wrap",
  paddingBlockStart: "1",
  fontSize: "caption",
  color: "text.muted",
});

const blameHistoryTitleClass = css({
  fontSize: "body",
  fontWeight: "semibold",
  paddingBlockStart: "4.5",
});

const blameHistoryListClass = css({
  listStyle: "none",
  padding: "0",
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

const blameHistoryRowClass = css({
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  borderRadius: "card",
  paddingBlock: "3",
  paddingInline: "4",
  display: "flex",
  flexDirection: "column",
  gap: "3",
});

const blameHistoryHeaderClass = css({
  display: "flex",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: "4",
});

const blameHistorySubjectClass = css({
  fontSize: "body",
});

const blameHistoryLabelClass = css({
  fontSize: "small",
  color: "text.muted",
});

const blameHistoryMetaClass = css({
  fontSize: "small",
  color: "text.muted",
});

const blameHistoryRenameClass = css({
  fontSize: "small",
  color: "text.muted",
});

const blameHistoryActionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
});

const blameHistoryRunClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

const blameHistoryMoreClass = css({
  display: "block",
  paddingBlockStart: "1",
  fontSize: "caption",
});

const blameHistoryEndClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  flexWrap: "wrap",
  color: "text.muted",
  paddingBlockStart: "1",
  fontSize: "caption",
});

const blameHistoryShallowClass = css({
  color: "text.muted",
  fontSize: "small",
  paddingBlockStart: "1",
});

/**
 * The panel's one banner slot, above the results: what the clone's own state
 * means for what is shown below it. Absent for a complete clone (the normal
 * case), so the panel looks exactly as it always did.
 *
 * Deliberately NOT a refusal. Most lines of most PRs are exact even on a
 * shallow clone, and refusing to blame would make the panel useless for the
 * several minutes a download takes — or forever, under `When needed`/`Never`.
 * The annotation says how far the answer can be trusted; the button is the
 * affordance, and it is absent for a clone purr did not create.
 */
const CloneBanner = (): ReactNode => {
  // `poll: false` — the header chip owns the 1 Hz poll for this exact query key
  // and this banner reads its results, so opening the panel adds no requests.
  const { clone, state, data, download, cancel } = useCloneHistory(false);
  // Same rule as the header chip: the route is live where the session snapshot
  // is from build time, so a download that completed while the panel stayed
  // open takes the banner away rather than leaving a stale warning up.
  if (!clone || clone.history === "full" || state === "full") return null;

  if (state === "deepening" && data) {
    return (
      <div className={cloneBannerRecipe({ failed: false })} data-blame-clone-banner="">
        {/* The live region says the STATE, and only the state: `LoadingLine` is
            `role="status" aria-live="polite"`, so putting the percentage in its
            text announced a new sentence to a screen reader on every poll —
            once a second, for the length of a multi-minute download. The number
            is outside it (and `aria-hidden`, since the sentence already carries
            the meaning), which leaves exactly two announcements: the download
            starting, and it entering its final fetch. Same rule the header chip
            follows by having no live region at all. */}
        <LoadingLine
          size="sm"
          text={
            data.finishing ? "Downloading the rest of the history…" : "Downloading full history…"
          }
        />
        {!data.finishing && (
          <span className={cloneProgressClass} data-blame-clone-progress="" aria-hidden="true">
            {deepenLabel(data)}
          </span>
        )}
        <Button variant="ghost" onClick={cancel}>
          Stop
        </Button>
      </div>
    );
  }
  // Stopped before a download nobody asked for — an offer with its size, not a
  // failure.
  if (state === "large" && data) {
    return (
      <div className={cloneBannerRecipe({ failed: false })} data-blame-clone-banner="">
        <span>{data.error}</span>
        {clone.managed && (
          <Button variant="ghost" onClick={download}>
            Download full history
            {data.remoteBytes === null ? "" : ` (~${formatBytes(data.remoteBytes)})`}
          </Button>
        )}
      </div>
    );
  }
  if (state === "failed" && data) {
    return (
      <div className={cloneBannerRecipe({ failed: true })} data-blame-clone-banner="">
        <span>{data.error}</span>
        <Button variant="ghost" onClick={download}>
          Retry
        </Button>
      </div>
    );
  }
  return (
    <div className={cloneBannerRecipe({ failed: false })} data-blame-clone-banner="">
      <span>Only this PR's commits are downloaded — blame may point at an older commit.</span>
      {clone.managed && (
        <Button variant="ghost" onClick={download}>
          Download full history
        </Button>
      )}
    </div>
  );
};

/**
 * The `≤ sha` form for a line attributed to a shallow root: the true commit is
 * that one or an OLDER one that has not been downloaded. The `≤` is the whole
 * point — a bare sha there would be a confident wrong answer — and it rides
 * `CommitRef`'s own tooltip rather than a nested one of its own, since a
 * tooltip inside a tooltip trigger loses to the outer one anyway
 * (`lib/tooltipNesting.ts`: topmost trigger wins).
 */
const SHALLOW_LINE_TOOLTIP = "This line's true commit is this one or older — not downloaded yet";

/**
 * One commit reference, rendered as either an in-panel scope jump (the
 * commit is part of this PR — reuses the commit rail's own scope selection)
 * or a plain link out to GitHub (a commit from before the PR, or otherwise
 * outside it — purr renders no diff for those; that's out of scope for this
 * panel, same as any other purr view).
 */
const CommitRef = ({
  oid,
  short,
  repo,
  inPr,
  label,
  tooltip,
}: {
  oid: string;
  short: string;
  repo: string;
  inPr: boolean;
  /** Overrides the visible text — the `≤ sha` form for a shallow-root line. */
  label?: ReactNode;
  /** Overrides the tooltip — what the `≤` means, when there is one. */
  tooltip?: string;
}): ReactNode =>
  inPr ? (
    <Tooltip content={tooltip ?? "Select this commit in the rail"}>
      <button
        type="button"
        className={blameCommitLinkClass}
        data-blame-commit-link=""
        onClick={() => jumpToBlameCommit(oid)}
      >
        {label ?? short}
      </button>
    </Tooltip>
  ) : (
    <Tooltip content={tooltip ?? "Outside this PR — open on GitHub (no diff rendered here)"}>
      <a
        className={blameCommitLinkClass}
        data-blame-commit-link=""
        href={`https://github.com/${repo}/commit/${oid}`}
        target="_blank"
        rel="noreferrer"
      >
        {label ?? short}
      </a>
    </Tooltip>
  );

const Timestamp = ({ iso }: { iso: string }): ReactNode => (
  <Tooltip content={exactTime(iso)}>
    <span>{relativeTimeLong(iso)}</span>
  </Tooltip>
);

/** The commit a line was blamed or walked to: its ref, author and time. */
const CommitLine = ({
  commit,
  repo,
  shallow,
}: {
  commit: { oid: string; short: string; author: string; authorTime: string; inPr: boolean };
  repo: string;
  shallow?: boolean;
}): ReactNode => (
  <div className={blameLineCommitClass}>
    <CommitRef
      oid={commit.oid}
      short={commit.short}
      repo={repo}
      // A shallow root is never one of the PR's own commits, so the
      // in-PR/out-of-PR split is unaffected by the annotation.
      inPr={commit.inPr}
      {...(shallow
        ? {
            label: <span className={blameShallowShaClass}>≤ {commit.short}</span>,
            tooltip: SHALLOW_LINE_TOOLTIP,
          }
        : {})}
    />
    <span className={blameLineAuthorClass}>{commit.author}</span>
    <Timestamp iso={commit.authorTime} />
  </div>
);

/** What a commit did to the line: the server's rows, the tracked one anchored. */
const EntryRows = ({ entry }: { entry: LineHistoryEntry }): ReactNode =>
  entry.rows.length === 0 ? null : (
    <ExcerptTable
      excerpt={{ lines: entry.rows, anchorStart: entry.trackedRow, anchorEnd: entry.trackedRow }}
    />
  );

/**
 * `Open commit` and `File before / after` for one entry. `Open commit` opens
 * the commit compared with the entry's parent, at the line; with `nav` (a
 * history entry, not the top) it can step on through the line's history.
 */
const EntryActions = ({
  entry,
  repo,
  nav,
}: {
  entry: LineHistoryEntry;
  repo: string;
  nav?: LineNavigation;
}): ReactNode => {
  const [owner, name] = repo.split("/");
  const { before, after } = entry;
  return (
    <div className={blameLineActionsClass}>
      {owner && name && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            openCommitSession(owner, name, entry.commit.oid, after.path, {
              ...(entry.parent ? { parent: entry.parent } : {}),
              ...(after.focusLine === null
                ? {}
                : { focus: { path: after.path, line: after.focusLine } }),
              ...(nav ? { nav } : {}),
            });
            closeBlame();
          }}
          title="Inspect all files changed by this commit"
        >
          Open commit
        </Button>
      )}
      {before?.exists && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            viewFileAtCommit(before.path, before.oid, before.focusLine);
            closeBlame();
          }}
          title="The file as it was before this change"
        >
          File before
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          viewFileAtCommit(after.path, after.oid, after.focusLine);
          closeBlame();
        }}
        title="The file as this change left it"
      >
        File after
      </Button>
    </div>
  );
};

/** Standard blame: the commit GitHub names, and what it did to the line. */
const BlameTop = ({
  top,
  repo,
  showIgnored,
  onToggleIgnored,
}: {
  top: LineHistoryTop;
  repo: string;
  showIgnored: boolean;
  onToggleIgnored: () => void;
}): ReactNode => {
  const { blame } = top;
  const commit = top.entry?.commit ?? {
    oid: blame.oid,
    short: blame.short,
    author: blame.author,
    authorTime: blame.authorTime,
    inPr: false,
  };
  const ignoring = top.ignoredRevs > 0 || top.ignoredUnavailable > 0 || showIgnored;
  // The walk's first entry isn't repeated when it is this commit, so its
  // label (a move, a likely match) shows here.
  const topLabel = top.entry ? entryLabel(top.entry) : null;
  return (
    <div className={blameLineInfoClass}>
      <CommitLine commit={commit} repo={repo} shallow={blame.shallow === true} />
      <div className={blameLineSummaryClass}>{blame.summary}</div>
      {topLabel && <span className={blameHistoryLabelClass}>{topLabel}</span>}
      {top.entry && <EntryRows entry={top.entry} />}
      {top.entry && <EntryActions entry={top.entry} repo={repo} />}
      {ignoring && (
        <div className={blameIgnoringClass}>
          {showIgnored ? (
            <span>Showing changes ignored by .git-blame-ignore-revs</span>
          ) : (
            <span>
              Ignoring {top.ignoredRevs} revision{top.ignoredRevs === 1 ? "" : "s"} from
              .git-blame-ignore-revs
              {top.ignoredUnavailable > 0 &&
                ` (${top.ignoredUnavailable} not downloaded, so not ignored)`}
            </span>
          )}
          <Button variant="ghost" size="sm" onClick={onToggleIgnored}>
            {showIgnored ? "Hide ignored changes" : "Show ignored changes"}
          </Button>
        </div>
      )}
    </div>
  );
};

/** The walk a history entry belongs to, for its commit view's Earlier and Later. */
type WalkRef = LineNavigation["walk"];

/** One step of the line's history. */
const HistoryEntryRow = ({
  entry,
  repo,
  walk,
}: {
  entry: LineHistoryEntry;
  repo: string;
  walk: WalkRef | null;
}): ReactNode => {
  const label = entryLabel(entry);
  return (
    <li className={blameHistoryRowClass}>
      <div className={blameHistoryHeaderClass}>
        <CommitLine commit={entry.commit} repo={repo} shallow={entry.kind === "snapshot"} />
      </div>
      <span className={blameHistorySubjectClass}>{entry.commit.summary}</span>
      {label && <span className={blameHistoryLabelClass}>{label}</span>}
      <EntryRows entry={entry} />
      <EntryActions
        entry={entry}
        repo={repo}
        {...(walk ? { nav: { walk, index: entry.index, label } } : {})}
      />
    </li>
  );
};

/** A collapsed run: one row, expanding in place. */
const CollapsedRun = ({
  item,
  repo,
  walk,
}: {
  item: Extract<DisplayItem, { kind: "run" }>;
  repo: string;
  walk: WalkRef | null;
}): ReactNode => {
  const [open, setOpen] = useState(false);
  return (
    <li className={blameHistoryRunClass}>
      <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Ellipsis size={12} aria-hidden="true" />
        {runLabel(item.reason, item.entries.length)}
      </Button>
      {open && (
        <ul className={blameHistoryListClass}>
          {item.entries.map((entry) => (
            <HistoryEntryRow key={entry.index} entry={entry} repo={repo} walk={walk} />
          ))}
        </ul>
      )}
    </li>
  );
};

/** How the history ended, paused or failed: the last row. */
const HistoryEnd = ({
  history,
  last,
  deep,
  onDeepSearch,
}: {
  history: LineHistoryResult;
  last: LineHistoryEntry | undefined;
  deep: boolean;
  onDeepSearch: () => void;
}): ReactNode => {
  const end = history.pages.at(-1)?.end ?? null;
  if (history.error) {
    return (
      <div className={blameHistoryMoreClass}>
        Couldn't load more history — {history.error.message} —{" "}
        <Button variant="ghost" size="sm" onClick={history.retry}>
          Retry
        </Button>
      </div>
    );
  }
  if (!end) return history.loading ? <LoadingLine text="Loading history…" size="sm" /> : null;
  if (isRetryable(end.reason)) {
    return (
      <div className={blameHistoryMoreClass}>
        {retryText(end.reason, end.message)} —{" "}
        <Button variant="ghost" size="sm" onClick={history.retry}>
          Retry
        </Button>
      </div>
    );
  }
  if (end.reason === "more") {
    return (
      <Button variant="ghost" size="sm" onClick={history.showOlder}>
        Show older
      </Button>
    );
  }
  const text = endingText(end.reason, last?.commit.short ?? "");
  return (
    <div className={blameHistoryEndClass}>
      <span>{text}</span>
      {offersDeepSearch(end.reason, last, deep) && (
        <Button variant="ghost" size="sm" onClick={onDeepSearch}>
          Search more files for copies
        </Button>
      )}
    </div>
  );
};

/**
 * The blame popover's body for one line: standard blame on top, then how the
 * line got here. Empty until a gutter line's Blame button has been clicked.
 * Exported for direct rendering in tests.
 */
export const LineBlame = ({
  path,
  side,
  line,
  repo,
}: {
  path: string;
  side: Side | null;
  line: number | null;
  repo: string;
}): ReactNode => {
  const scope = useUi((state) => state.scope);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const session = useSession().data;
  const revs = session ? scopeRevs(session, scope) : null;
  // The line is numbered in the rows it was clicked on: blamed at their
  // identity (a push moves the scope's before the rows refetch). A LEFT line
  // is blamed at the commit the rows' diff names as holding that side.
  const rowRevs = useContext(RowRevsContext);
  const isHead = scope === "head" || parseScope(scope)?.kind === "head";
  const leftRev = rowRevs
    ? rowRevs.leftCommit
    : isHead
      ? (revs?.base ?? null)
      : leftCommitOf(session, scope, path);
  const rev = side === "LEFT" ? leftRev : (rowRevs?.right ?? revs?.head ?? null);
  const [showIgnored, setShowIgnored] = useState(false);
  const [deep, setDeep] = useState(false);
  const start =
    line !== null && rev !== null ? { rev, path, line, side: side ?? ("RIGHT" as const) } : null;
  const history = useLineHistory(start, {
    deep,
    ws: hideWhitespace ? "hide" : "show",
    ignored: showIgnored ? "show" : "collapse",
  });

  if (line === null) {
    return (
      <div className={blameLineEmptyClass}>
        Click a line's <span className={blameButtonSampleClass}>B</span> gutter icon to see who
        wrote it.
      </div>
    );
  }
  if (side === "LEFT" && leftRev === null) {
    // Which commit holds the left side is only known once the view (and
    // with it the baseline) has loaded; until then it is not "no blame".
    if (rowRevs === null && (revs?.base ?? null) === null)
      return <LoadingLine text="Loading…" className={blameEmptyStateClass} />;
    return <div className={blameLineEmptyClass}>No commit holds this side, so it has no blame</div>;
  }
  const top = history.pages[0]?.top ?? null;
  if (!top) {
    if (history.error) {
      return (
        <div className={blameEmptyStateClass}>
          {isSnapshotChangedError(history.error) ? (
            <SnapshotNoticeContent action />
          ) : (
            <>
              Couldn't load blame — {history.error.message}.{" "}
              <Button variant="ghost" size="sm" onClick={history.retry}>
                Retry
              </Button>
            </>
          )}
        </div>
      );
    }
    const end = history.pages[0]?.end;
    if (end && end.reason !== "more") {
      return (
        <div className={blameEmptyStateClass}>
          Couldn't load blame — {end.message ?? end.reason}.{" "}
          <Button variant="ghost" size="sm" onClick={history.retry}>
            Retry
          </Button>
        </div>
      );
    }
    return <LoadingLine text="Loading…" className={blameEmptyStateClass} />;
  }
  const items = displayItems(history.pages);
  const walkRecord = history.pages[0]?.walk ?? null;
  const walk: WalkRef | null =
    walkRecord && start ? { id: walkRecord.id, start, deep: walkRecord.deep, scope } : null;
  const lastEntry = history.pages.flatMap((page) => page.entries).at(-1);
  return (
    <>
      <BlameTop
        top={top}
        repo={repo}
        showIgnored={showIgnored}
        onToggleIgnored={() => setShowIgnored(!showIgnored)}
      />
      <h4 className={blameHistoryTitleClass}>How this line got here</h4>
      <ul className={blameHistoryListClass}>
        {items.map((item) =>
          item.kind === "entry" ? (
            <HistoryEntryRow key={item.entry.index} entry={item.entry} repo={repo} walk={walk} />
          ) : (
            <CollapsedRun
              key={`run-${item.entries[0]!.index}`}
              item={item}
              repo={repo}
              walk={walk}
            />
          ),
        )}
      </ul>
      <HistoryEnd
        history={history}
        last={lastEntry}
        deep={deep}
        onDeepSearch={() => setDeep(true)}
      />
    </>
  );
};

const HistoryRow = ({
  entry,
  repo,
  prCommitOids,
}: {
  entry: HistoryEntry;
  repo: string;
  prCommitOids: ReadonlySet<string>;
}): ReactNode => {
  const [owner, name] = repo.split("/");
  return (
    <li className={blameHistoryRowClass}>
      <div className={blameHistoryHeaderClass}>
        <CommitRef
          oid={entry.oid}
          short={entry.short}
          repo={repo}
          inPr={prCommitOids.has(entry.oid)}
        />
        <span className={blameHistoryMetaClass}>
          {entry.author} · <Timestamp iso={entry.date} />
        </span>
      </div>
      <span className={blameHistorySubjectClass}>{entry.subject}</span>
      {entry.previousPath && (
        <span className={blameHistoryRenameClass}>renamed from {entry.previousPath}</span>
      )}
      <div className={blameHistoryActionsClass}>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            viewFileAtCommit(entry.path, entry.oid);
            closeBlame();
          }}
          title={`All of ${entry.path} just after ${entry.oid.slice(0, 7)}, in a panel beside the diff`}
        >
          File after
        </Button>
        {owner && name && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              openCommitSession(owner, name, entry.oid, entry.path);
              closeBlame();
            }}
            title="This commit's changes, in a commit tab"
          >
            Open commit
          </Button>
        )}
      </div>
    </li>
  );
};

/** The file's rename-aware commit history, up to the scope's head-side rev —
 * always fetched once the panel has a target file, regardless of whether a
 * specific line was clicked. */
export const HistorySection = ({
  path,
  repo,
  prCommitOids,
}: {
  path: string;
  repo: string;
  prCommitOids: ReadonlySet<string>;
}): ReactNode => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const scope = useUi((state) => state.scope);
  const session = useSession().data;
  const rev = commitTarget ? commitTarget.oid : session ? scopeRevs(session, scope).head : null;
  const query = useHistory(path, rev, rev !== null);
  if (query.isPending)
    return <LoadingLine text="Loading history…" className={blameEmptyStateClass} />;
  if (query.isError && (!isSnapshotChangedError(query.error) || !query.data)) {
    return (
      <div className={blameEmptyStateClass}>
        {isSnapshotChangedError(query.error)
          ? SNAPSHOT_CHANGED_NOTICE
          : `Couldn't load file history${query.error instanceof Error ? ` — ${query.error.message}` : ""}.`}
      </div>
    );
  }
  const commits = query.data?.commits ?? [];
  if (commits.length === 0)
    return <div className={blameEmptyStateClass}>No history for this file.</div>;
  return (
    <>
      <ul className={blameHistoryListClass}>
        {commits.map((entry) => (
          <HistoryRow key={entry.oid} entry={entry} repo={repo} prCommitOids={prCommitOids} />
        ))}
      </ul>
      {query.data?.history === "shallow" && (
        <div className={blameHistoryShallowClass}>Older history not downloaded yet</div>
      )}
      {query.data?.truncated && (
        <a
          className={blameHistoryMoreClass}
          href={`https://github.com/${repo}/commits/${query.data.commits[0]?.oid ?? "HEAD"}/${path}`}
          target="_blank"
          rel="noreferrer"
        >
          See the full history on GitHub →
        </a>
      )}
    </>
  );
};

export const HistoryPopoverContent = ({
  path,
  onClose = closeBlame,
}: {
  path: string;
  onClose?: () => void;
}): ReactNode => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const session = useSession().data;
  const repo = commitTarget ? `${commitTarget.owner}/${commitTarget.repo}` : (session?.repo ?? "");
  const prCommitOids = new Set(session?.commits.map((commit) => commit.oid) ?? []);
  return (
    <div className={blamePanelClass} data-blame-panel="">
      <header className={blameHeaderClass}>
        <h3 className={blameHeadingClass}>History</h3>
        <IconButton
          variant="ghost"
          size="sm"
          aria-label="Close"
          onClick={onClose}
          icon={<X size={14} aria-hidden="true" />}
        />
      </header>
      <div className={blamePathClass}>{path}</div>
      <CloneBanner />
      <HistorySection path={path} repo={repo} prCommitOids={prCommitOids} />
    </div>
  );
};

export const BlamePanelContent = ({
  path,
  side,
  line,
  onClose = closeBlame,
}: {
  path: string;
  side: Side | null;
  line: number | null;
  onClose?: () => void;
}): ReactNode => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const session = useSession().data;
  const repo = commitTarget ? `${commitTarget.owner}/${commitTarget.repo}` : (session?.repo ?? "");
  return (
    <div className={blamePanelClass} data-blame-panel="">
      <header className={blameHeaderClass}>
        <h3 className={blameHeadingClass}>Blame</h3>
        <IconButton
          variant="ghost"
          size="sm"
          aria-label="Close"
          onClick={onClose}
          icon={<X size={14} aria-hidden="true" />}
        />
      </header>
      <div className={blamePathClass}>{path}</div>
      <CloneBanner />
      <LineBlame path={path} side={side} line={line} repo={repo} />
    </div>
  );
};

export const BlamePanel = ({ onClose }: { onClose?: () => void } = {}): ReactNode => {
  const open = useUi((state) => state.blamePanelOpen);
  const target = useUi((state) => state.blameTarget);
  if (!open || !target) return null;
  return (
    <div role="dialog" aria-label="Blame">
      <BlamePanelContent
        path={target.path}
        side={target.side}
        line={target.line}
        onClose={onClose ?? closeBlame}
      />
    </div>
  );
};
