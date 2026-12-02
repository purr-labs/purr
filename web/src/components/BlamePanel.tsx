// The Blame panel: purr's unfair advantage over GitHub's web UI — blame and
// file history read straight off the local clone (or bare cache clone), so
// they're instant and work fully offline. Opened from the gutter's third
// line-actions affordance (a specific line) or the header's History button
// (just the file). Follows NotesPanel/InboxPanel's conventions: a fixed
// panel, dismissed by the global Escape handler (App.tsx), per-PR state
// stashed with the tab.

import { useContext, useState, type ReactNode } from "react";
import { Ellipsis, ExternalLink, X } from "lucide-react";
import type {
  HistoryEntry,
  LineHistoryEntry,
  LineHistoryTop,
  LineNavigation,
  Side,
} from "@purr/api-types";

import { closeBlame, jumpToBlameCommit, openOrFocusCommit, viewFileAtCommit } from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SnapshotNoticeContent, SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { RowRevsContext } from "../lib/rowRevs.ts";
import { leftCommitOf, parseScope, scopeRevs } from "../lib/scope.ts";
import { exactTime, relativeTimeLong } from "../lib/time.ts";
import {
  useHistory,
  useLineHistory,
  useRepoHistory,
  useSession,
  type LineHistoryResult,
} from "../queries.ts";
import { useWebUrl } from "../queries/auth.ts";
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
import { css, cva } from "styled-system/css";
import { Badge, Button, IconButton, Tooltip } from "@/ui";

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
  width: "[480px]",
  maxWidth: "[calc(100vw - 32px)]",
  maxHeight: "[440px]",
  minHeight: "[0]",
  minWidth: "[0]",
  overflowY: "auto",
  boxSizing: "border-box",
  fontSize: "small",
  color: "text",
  paddingBlock: "0",
  paddingInline: "0",
  "& [data-excerpt-table]": {
    display: "block",
    maxWidth: "full",
    overflowX: "auto",
  },
});

const blameStickyHeadClass = css({
  position: "sticky",
  top: "0",
  zIndex: "raised",
  background: "bg.raised",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  paddingTop: "4.5",
  paddingBottom: "3",
  paddingInline: "5.5",
  display: "flex",
  flexDirection: "column",
  gap: "1",
});

const blameBodyClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3",
  paddingTop: "4.5",
  paddingBottom: "5",
  paddingInline: "5.5",
});

const blameHeaderClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
});

const blameHeadingClass = css({
  fontSize: "body",
  fontWeight: "semibold",
  color: "text",
  lineHeight: "[1.4]",
  fontVariantNumeric: "tabular-nums",
});

const blamePathClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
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
  paddingBlock: "6",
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

/* Top blamed commit: sunken tonal well rather than a heavy nested card */
const blameLineInfoClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2.5",
  background: "bg.sunken",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "card",
  paddingBlock: "4.5",
  paddingInline: "5",
});

const blameLineCommitClass = css({
  display: "flex",
  alignItems: "baseline",
  gap: "3",
  flexWrap: "wrap",
});

const blameCommitRefGroupClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
});

const blameCommitLinkClass = css({
  fontFamily: "mono",
  background: "transparent",
  border: "none",
  color: "accent",
  fontWeight: "semibold",
  cursor: "pointer",
  paddingBlock: "0",
  paddingInline: "0",
  font: "[inherit]",
  "&:hover": {
    textDecoration: "underline",
  },
});

const blameCommitExtClass = css({
  display: "inline-flex",
  alignItems: "center",
  color: "text.muted",
  opacity: "[0.65]",
  textDecoration: "none",
  lineHeight: "[1]",
  "&:hover": {
    color: "text",
    opacity: "[1]",
  },
});

const blameShallowShaClass = css({
  fontFamily: "mono",
  whiteSpace: "nowrap",
});

const blameLineAuthorClass = css({
  color: "text.muted",
  fontSize: "caption",
});

const blameLineSummaryClass = css({
  fontSize: "caption",
  fontWeight: "medium",
  color: "text",
  lineHeight: "[1.4]",
});

const blameLineActionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  paddingTop: "1",
  flexWrap: "wrap",
});

const blameIgnoringClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  flexWrap: "wrap",
  paddingTop: "1",
  fontSize: "caption",
  color: "text.muted",
});

const blameHistoryTitleClass = css({
  fontSize: "small",
  fontWeight: "semibold",
  color: "text.muted",
  lineHeight: "[1.35]",
  paddingTop: "3",
});

/* Hairline-divided timeline rows — no nested card boxes inside the popover */
const blameHistoryListClass = css({
  listStyle: "none",
  paddingBlock: "0",
  paddingInline: "0",
  display: "flex",
  flexDirection: "column",
  gap: "0",
});

const blameHistoryRowClass = css({
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline.soft",
  paddingBlock: "3.5",
  paddingInline: "1",
  display: "flex",
  flexDirection: "column",
  gap: "1.5",
  "&:first-child": {
    borderTopWidth: "0",
    paddingTop: "1",
  },
});

const blameHistoryHeaderClass = css({
  display: "flex",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: "4",
});

const blameHistorySubjectClass = css({
  fontSize: "caption",
  color: "text",
  lineHeight: "[1.4]",
});

const blameHistoryLabelWrapClass = css({
  alignSelf: "flex-start",
});

const blameHistoryMetaClass = css({
  fontSize: "small",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
});

const blameHistoryRenameClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
});

const blameHistoryActionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  paddingTop: "1",
});

const blameHistoryRunClass = css({
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline.soft",
  paddingBlock: "2",
  display: "flex",
  flexDirection: "column",
  gap: "2",
  "&:first-child": {
    borderTopWidth: "0",
  },
});

const blameHistoryMoreClass = css({
  display: "block",
  paddingTop: "1",
  fontSize: "caption",
});

const blameHistoryEndClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  flexWrap: "wrap",
  color: "text.muted",
  paddingTop: "1",
  fontSize: "caption",
});

const blameHistoryShallowClass = css({
  color: "text.muted",
  fontSize: "small",
  paddingTop: "1",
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
const CloneBanner = ({ repo }: { repo: string }): ReactNode => {
  const activeCommit = useUi((state) => state.activeCommit);
  const session = useSession().data;
  // `poll: false` — the header chip owns the 1 Hz poll for this exact query key
  // and this banner reads its results, so opening the panel adds no requests.
  const { clone, state, data, download, cancel } = useCloneHistory(false);
  if (activeCommit !== null || !session || (repo && session.repo !== repo)) return null;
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
        <Button variant="ghost" size="sm" onClick={cancel}>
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
          <Button variant="ghost" size="sm" onClick={download}>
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
        <Button variant="ghost" size="sm" onClick={download}>
          Retry
        </Button>
      </div>
    );
  }
  return (
    <div className={cloneBannerRecipe({ failed: false })} data-blame-clone-banner="">
      <span>Only this PR's commits are downloaded — blame may point at an older commit.</span>
      {clone.managed && (
        <Button variant="ghost" size="sm" onClick={download}>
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

const encodeRepoPath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

/**
 * The repository's page: the PR's own URL (GitHub supplied it) when it is this repository's,
 * else built on the host's web origin; `undefined` while neither is known.
 */
const useRepoWebBase = (repo: string): string | undefined => {
  const session = useSession().data;
  const webUrl = useWebUrl();
  if (session?.pr?.url && session.repo === repo) {
    return session.pr.url.replace(/\/pull\/\d+.*$/, "");
  }
  return webUrl?.(`/${repo}`);
};

/**
 * One commit reference:
 * - In PR review (`activeCommit === null`) when the commit belongs to the PR:
 *   selects its scope in the commit rail.
 * - Otherwise (historical commits before the PR, or any commit while inspecting
 *   inside `CommitViewer`): opens the commit right inside purr, accompanied by
 *   an external link to GitHub.
 */
const CommitRef = ({
  oid,
  short,
  repo,
  inPr,
  onOpenCommit,
  onDone,
  label,
  tooltip,
}: {
  oid: string;
  short: string;
  repo: string;
  inPr: boolean;
  onOpenCommit?: () => void;
  onDone?: () => void;
  /** Overrides the visible text — the `≤ sha` form for a shallow-root line. */
  label?: ReactNode;
  /** Overrides the tooltip — what the `≤` means, when there is one. */
  tooltip?: string;
}): ReactNode => {
  const activeCommit = useUi((state) => state.activeCommit);
  const webBase = useRepoWebBase(repo);
  if (inPr && activeCommit === null) {
    return (
      <Tooltip content={tooltip ?? "Select this commit in the rail"}>
        <button
          type="button"
          className={blameCommitLinkClass}
          data-blame-commit-link=""
          onClick={() => {
            jumpToBlameCommit(oid);
            onDone?.();
          }}
        >
          {label ?? short}
        </button>
      </Tooltip>
    );
  }
  const handleOpen = (): void => {
    if (onOpenCommit) {
      onOpenCommit();
      return;
    }
    const [owner, name] = repo.split("/");
    if (owner && name) {
      openOrFocusCommit(owner, name, oid);
      (onDone ?? closeBlame)();
    }
  };
  return (
    <span className={blameCommitRefGroupClass}>
      <Tooltip content={tooltip ?? "Inspect all files changed by this commit"}>
        <button
          type="button"
          className={blameCommitLinkClass}
          data-blame-commit-link=""
          onClick={handleOpen}
        >
          {label ?? short}
        </button>
      </Tooltip>
      {webBase !== undefined && (
        <Tooltip content="Open commit on GitHub">
          <a
            className={blameCommitExtClass}
            href={`${webBase}/commit/${encodeURIComponent(oid)}`}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${short} on GitHub`}
          >
            <ExternalLink size={11} aria-hidden="true" />
          </a>
        </Tooltip>
      )}
    </span>
  );
};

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
  onOpenCommit,
}: {
  commit: { oid: string; short: string; author: string; authorTime: string; inPr: boolean };
  repo: string;
  shallow?: boolean;
  onOpenCommit?: () => void;
}): ReactNode => (
  <div className={blameLineCommitClass}>
    <CommitRef
      oid={commit.oid}
      short={commit.short}
      repo={repo}
      // A shallow root is never one of the PR's own commits, so the
      // in-PR/out-of-PR split is unaffected by the annotation.
      inPr={commit.inPr}
      onOpenCommit={onOpenCommit}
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

const openLineEntryCommit = (entry: LineHistoryEntry, repo: string, nav?: LineNavigation): void => {
  const [owner, name] = repo.split("/");
  if (!owner || !name) return;
  const { after } = entry;
  openOrFocusCommit(owner, name, entry.commit.oid, after.path, {
    ...(entry.parent ? { parent: entry.parent } : {}),
    ...(after.focusLine === null ? {} : { focus: { path: after.path, line: after.focusLine } }),
    ...(nav ? { nav } : {}),
  });
  closeBlame();
};

/**
 * `Open commit` and `File before / after` for one entry. `Open commit` opens
 * the commit compared with the entry's parent, at the line; with `nav` (any
 * entry with a walk, including the top when it matches step 0) it can step on
 * through the line's history.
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
          onClick={() => openLineEntryCommit(entry, repo, nav)}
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

/** The walk a history entry belongs to, for its commit view's Earlier and Later. */
type WalkRef = LineNavigation["walk"];

/** Standard blame: the commit GitHub names, and what it did to the line. */
const BlameTop = ({
  top,
  path,
  repo,
  walk,
  showIgnored,
  onToggleIgnored,
}: {
  top: LineHistoryTop;
  path: string;
  repo: string;
  walk: WalkRef | null;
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
  // label (a move, a likely match) and its line-history walk start here.
  const topLabel = top.entry ? entryLabel(top.entry) : null;
  const topNav: LineNavigation | undefined =
    walk && top.sameAsFirst && top.entry ? { walk, index: 0, label: topLabel } : undefined;
  const handleOpenTopCommit = (): void => {
    if (top.entry) {
      openLineEntryCommit(top.entry, repo, topNav);
      return;
    }
    const [owner, name] = repo.split("/");
    if (!owner || !name) return;
    const atPath = blame.pathAtCommit ?? path;
    const atLine = blame.originalLine ?? blame.line;
    openOrFocusCommit(owner, name, blame.oid, atPath, {
      focus: { path: atPath, line: atLine },
    });
    closeBlame();
  };
  return (
    <div className={blameLineInfoClass}>
      <CommitLine
        commit={commit}
        repo={repo}
        shallow={blame.shallow === true}
        onOpenCommit={handleOpenTopCommit}
      />
      <div className={blameLineSummaryClass}>{blame.summary}</div>
      {topLabel && (
        <span className={blameHistoryLabelWrapClass}>
          <Badge tone="neutral" size="sm">
            {topLabel}
          </Badge>
        </span>
      )}
      {top.entry && <EntryRows entry={top.entry} />}
      {top.entry && (
        <EntryActions entry={top.entry} repo={repo} {...(topNav ? { nav: topNav } : {})} />
      )}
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
  const nav = walk ? { walk, index: entry.index, label } : undefined;
  return (
    <li className={blameHistoryRowClass}>
      <div className={blameHistoryHeaderClass}>
        <CommitLine
          commit={entry.commit}
          repo={repo}
          shallow={entry.kind === "snapshot"}
          onOpenCommit={() => openLineEntryCommit(entry, repo, nav)}
        />
      </div>
      <span className={blameHistorySubjectClass}>{entry.commit.summary}</span>
      {label && (
        <span className={blameHistoryLabelWrapClass}>
          <Badge tone="neutral" size="sm">
            {label}
          </Badge>
        </span>
      )}
      <EntryRows entry={entry} />
      <EntryActions entry={entry} repo={repo} {...(nav ? { nav } : {})} />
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
        path={path}
        repo={repo}
        walk={walk}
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
  onSelectSnapshot = viewFileAtCommit,
  onDone = closeBlame,
}: {
  entry: HistoryEntry;
  repo: string;
  prCommitOids: ReadonlySet<string>;
  onSelectSnapshot?: (path: string, rev: string) => void;
  onDone?: () => void;
}): ReactNode => {
  const [owner, name] = repo.split("/");
  const canViewBefore = Boolean(entry.parent) && entry.status !== "added";
  const canViewAfter = entry.status !== "removed";
  const beforePath = entry.previousPath ?? entry.path;
  const handleOpenCommit = (): void => {
    if (owner && name) {
      openOrFocusCommit(
        owner,
        name,
        entry.oid,
        entry.path,
        entry.parent ? { parent: entry.parent } : {},
      );
      onDone();
    }
  };
  return (
    <li className={blameHistoryRowClass}>
      <div className={blameHistoryHeaderClass}>
        <CommitRef
          oid={entry.oid}
          short={entry.short}
          repo={repo}
          inPr={prCommitOids.has(entry.oid)}
          onOpenCommit={handleOpenCommit}
          onDone={onDone}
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
        {owner && name && (
          <Button
            variant="ghost"
            size="sm"
            onClick={handleOpenCommit}
            title="This commit's changes, in a commit tab"
          >
            Open commit
          </Button>
        )}
        {canViewBefore && entry.parent && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              onSelectSnapshot(beforePath, entry.parent!);
              onDone();
            }}
            title={`All of ${beforePath} right before ${entry.short}`}
          >
            File before
          </Button>
        )}
        {canViewAfter && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              onSelectSnapshot(entry.path, entry.oid);
              onDone();
            }}
            title={`All of ${entry.path} just after ${entry.short}`}
          >
            File after
          </Button>
        )}
      </div>
    </li>
  );
};

/** The file's rename-aware commit history, up to the scope's head-side rev (or
 * an explicit `rev` when inspecting an arbitrary snapshot) — always fetched once
 * the panel has a target file. */
export const HistorySection = ({
  path,
  repo,
  prCommitOids,
  rev: explicitRev,
  onSelectSnapshot,
  onDone,
}: {
  path: string;
  repo: string;
  prCommitOids: ReadonlySet<string>;
  rev?: string;
  onSelectSnapshot?: (path: string, rev: string) => void;
  onDone?: () => void;
}): ReactNode => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const scope = useUi((state) => state.scope);
  const session = useSession().data;
  const webBase = useRepoWebBase(repo);
  const [owner = "", name = ""] = repo.split("/");
  const defaultRev = commitTarget
    ? commitTarget.oid
    : session
      ? scopeRevs(session, scope).head
      : null;
  const rev = explicitRev ?? defaultRev;
  const useRepoRoute = explicitRev !== undefined;
  const scopedQuery = useHistory(path, rev, !useRepoRoute && rev !== null);
  const repoQuery = useRepoHistory(
    owner,
    name,
    path,
    rev,
    useRepoRoute && Boolean(owner && name && rev),
  );
  const query = useRepoRoute ? repoQuery : scopedQuery;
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
          <HistoryRow
            key={entry.oid}
            entry={entry}
            repo={repo}
            prCommitOids={prCommitOids}
            onSelectSnapshot={onSelectSnapshot}
            onDone={onDone}
          />
        ))}
      </ul>
      {query.data?.history === "shallow" && (
        <div className={blameHistoryShallowClass}>Older history not downloaded yet</div>
      )}
      {query.data?.truncated && webBase !== undefined && (
        <a
          className={blameHistoryMoreClass}
          href={`${webBase}/commits/${encodeURIComponent(query.data.commits[0]?.oid ?? "HEAD")}/${encodeRepoPath(path)}`}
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
  rev,
  repo: explicitRepo,
  onSelectSnapshot,
  onClose = closeBlame,
}: {
  path: string;
  rev?: string;
  repo?: string;
  onSelectSnapshot?: (path: string, rev: string) => void;
  onClose?: () => void;
}): ReactNode => {
  useDismissible(true, onClose);
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const session = useSession().data;
  const repo =
    explicitRepo ??
    (commitTarget ? `${commitTarget.owner}/${commitTarget.repo}` : (session?.repo ?? ""));
  const prCommitOids =
    commitTarget === null && !onSelectSnapshot
      ? new Set(session?.commits.map((commit) => commit.oid) ?? [])
      : new Set<string>();
  return (
    <div className={blamePanelClass} data-blame-panel="">
      <div className={blameStickyHeadClass}>
        <header className={blameHeaderClass}>
          <h3 className={blameHeadingClass}>History</h3>
          <IconButton
            variant="ghost"
            size="xs"
            aria-label="Close"
            onClick={onClose}
            icon={<X size={14} aria-hidden="true" />}
          />
        </header>
        <div className={blamePathClass} title={path}>
          {path}
        </div>
      </div>
      <div className={blameBodyClass}>
        <CloneBanner repo={repo} />
        <HistorySection
          path={path}
          repo={repo}
          prCommitOids={prCommitOids}
          rev={rev}
          onSelectSnapshot={onSelectSnapshot}
          onDone={onClose}
        />
      </div>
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
      <div className={blameStickyHeadClass}>
        <header className={blameHeaderClass}>
          <h3 className={blameHeadingClass}>{line !== null ? `Blame · L${line}` : "Blame"}</h3>
          <IconButton
            variant="ghost"
            size="xs"
            aria-label="Close"
            onClick={onClose}
            icon={<X size={14} aria-hidden="true" />}
          />
        </header>
        <div className={blamePathClass} title={path}>
          {path}
        </div>
      </div>
      <div className={blameBodyClass}>
        <CloneBanner repo={repo} />
        <LineBlame path={path} side={side} line={line} repo={repo} />
      </div>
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
