// The Blame panel: purr's unfair advantage over GitHub's web UI — blame and
// file history read straight off the local clone (or bare cache clone), so
// they're instant and work fully offline. Opened from the gutter's third
// line-actions affordance (a specific line) or the header's History button
// (just the file). Follows NotesPanel/InboxPanel's conventions: a fixed
// panel, dismissed by the global Escape handler (App.tsx), per-PR state
// stashed with the tab.

import { useContext, type ReactNode } from "react";
import { X } from "lucide-react";
import type { HistoryEntry, Side } from "@purr/api-types";

import { closeBlame, jumpToBlameCommit, openCommitSession, viewFileAtCommit } from "../actions.ts";
import { RowRevsContext } from "../lib/rowRevs.ts";
import { leftCommitOf, parseScope, scopeRevs } from "../lib/scope.ts";
import { exactTime, relativeTimeLong } from "../lib/time.ts";
import { useBlame, useHistory, useSession } from "../queries.ts";
import { formatBytes } from "../lib/storageFormat.ts";
import { useUi } from "../store.ts";
import { deepenLabel, useCloneHistory } from "./HistoryIndicator.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { cx } from "../lib/cx.ts";
import styles from "./BlamePanel.module.css";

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
      <div className="blame-clone-banner">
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
          <span className="blame-clone-progress" aria-hidden="true">
            {deepenLabel(data)}
          </span>
        )}
        <button type="button" className="btn btn-ghost" onClick={cancel}>
          Stop
        </button>
      </div>
    );
  }
  // Stopped before a download nobody asked for — an offer with its size, not a
  // failure.
  if (state === "large" && data) {
    return (
      <div className="blame-clone-banner">
        <span>{data.error}</span>
        {clone.managed && (
          <button type="button" className="btn btn-ghost" onClick={download}>
            Download full history
            {data.remoteBytes === null ? "" : ` (~${formatBytes(data.remoteBytes)})`}
          </button>
        )}
      </div>
    );
  }
  if (state === "failed" && data) {
    return (
      <div className="blame-clone-banner blame-clone-failed">
        <span>{data.error}</span>
        <button type="button" className="btn btn-ghost" onClick={download}>
          Retry
        </button>
      </div>
    );
  }
  return (
    <div className="blame-clone-banner">
      <span>Only this PR's commits are downloaded — blame may point at an older commit.</span>
      {clone.managed && (
        <button type="button" className="btn btn-ghost" onClick={download}>
          Download full history
        </button>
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
      <button className="blame-commit-link" onClick={() => jumpToBlameCommit(oid)}>
        {label ?? short}
      </button>
    </Tooltip>
  ) : (
    <Tooltip content={tooltip ?? "Outside this PR — open on GitHub (no diff rendered here)"}>
      <a
        className="blame-commit-link"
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

/** The blamed line's commit — who wrote it, and when. Empty until a gutter
 * line's Blame button has been clicked (the header's History button alone
 * opens the panel with no line target). Exported for direct rendering in
 * tests — `BlamePanel` itself only takes `onClose`, reading its target from
 * the store. */
export const BlameSection = ({
  path,
  side,
  line,
  repo,
  prCommitOids,
}: {
  path: string;
  side: Side | null;
  line: number | null;
  repo: string;
  prCommitOids: ReadonlySet<string>;
}): ReactNode => {
  const scope = useUi((state) => state.scope);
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
  const enabled = line !== null && rev !== null;
  const query = useBlame(path, rev, line, line, enabled);

  if (line === null) {
    return (
      <div className="blame-line-empty">
        Click a line's <span className="blame-button-sample">B</span> gutter icon to see who wrote
        it.
      </div>
    );
  }
  if (side === "LEFT" && leftRev === null) {
    // Which commit holds the left side is only known once the view (and
    // with it the baseline) has loaded; until then it is not "no blame".
    if ((revs?.base ?? null) === null) return <LoadingLine text="Loading…" className="empty" />;
    return <div className="blame-line-empty">No commit holds this side, so it has no blame</div>;
  }
  if (query.isPending) return <LoadingLine text="Loading…" className="empty" />;
  if (query.isError) {
    return (
      <div className="empty">
        Couldn't load blame
        {query.error instanceof Error ? ` — ${query.error.message}` : ""}.
      </div>
    );
  }
  const blamed = query.data?.lines[0];
  if (!blamed) return <div className="empty">No blame data for this line.</div>;
  return (
    <div className="blame-line-info">
      <div className="blame-line-commit">
        <CommitRef
          oid={blamed.oid}
          short={blamed.short}
          repo={repo}
          // A shallow root is never one of the PR's own commits, so the
          // in-PR/out-of-PR split is unaffected by the annotation.
          inPr={prCommitOids.has(blamed.oid)}
          {...(blamed.shallow
            ? {
                label: <span className="blame-shallow-sha">≤ {blamed.short}</span>,
                tooltip: SHALLOW_LINE_TOOLTIP,
              }
            : {})}
        />
        <span className="blame-line-author">{blamed.author}</span>
        <Timestamp iso={blamed.authorTime} />
      </div>
      <div className="blame-line-summary">{blamed.summary}</div>
      {blamed.previousPath && (
        <div className="blame-line-rename">
          This line's history crosses a rename — it lived at <code>{blamed.previousPath}</code> at
          that commit.
        </div>
      )}
      <div className="blame-line-actions">
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => {
            viewFileAtCommit(blamed.pathAtCommit || path, blamed.oid, blamed.originalLine ?? line);
            closeBlame();
          }}
          title="View this entire file as it was at this commit in a split panel"
        >
          View file at commit
        </button>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => {
            const [owner, name] = repo.split("/");
            if (owner && name) {
              openCommitSession(owner, name, blamed.oid, blamed.pathAtCommit || path);
              closeBlame();
            }
          }}
          title="Inspect all files changed by this commit in a dedicated session"
        >
          View commit changes
        </button>
      </div>
    </div>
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
    <li className="blame-history-row">
      <div className="blame-history-header">
        <CommitRef
          oid={entry.oid}
          short={entry.short}
          repo={repo}
          inPr={prCommitOids.has(entry.oid)}
        />
        <span className="blame-history-meta">
          {entry.author} · <Timestamp iso={entry.date} />
        </span>
      </div>
      <span className="blame-history-subject">{entry.subject}</span>
      {entry.previousPath && (
        <span className="blame-history-rename">renamed from {entry.previousPath}</span>
      )}
      <div className="blame-history-actions">
        <button
          type="button"
          className="btn btn-xs btn-ghost"
          onClick={() => {
            viewFileAtCommit(entry.path, entry.oid);
            closeBlame();
          }}
          title="View this file at this commit"
        >
          View file at commit
        </button>
        {owner && name && (
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => {
              openCommitSession(owner, name, entry.oid, entry.path);
              closeBlame();
            }}
            title="Inspect this commit's changes"
          >
            View commit changes
          </button>
        )}
      </div>
    </li>
  );
};

/** The file's rename-aware commit history, up to the scope's head-side rev —
 * always fetched once the panel has a target file, regardless of whether a
 * specific line was clicked. */
const HistorySection = ({
  path,
  repo,
  prCommitOids,
}: {
  path: string;
  repo: string;
  prCommitOids: ReadonlySet<string>;
}): ReactNode => {
  const scope = useUi((state) => state.scope);
  const session = useSession().data;
  const rev = session ? scopeRevs(session, scope).head : null;
  const query = useHistory(path, rev, rev !== null);
  if (query.isPending) return <LoadingLine text="Loading history…" className="empty" />;
  if (query.isError) {
    return (
      <div className="empty">
        Couldn't load file history
        {query.error instanceof Error ? ` — ${query.error.message}` : ""}.
      </div>
    );
  }
  const commits = query.data?.commits ?? [];
  if (commits.length === 0) return <div className="empty">No history for this file.</div>;
  return (
    <>
      <ul className="blame-history-list">
        {commits.map((entry) => (
          <HistoryRow key={entry.oid} entry={entry} repo={repo} prCommitOids={prCommitOids} />
        ))}
      </ul>
      {query.data?.history === "shallow" && (
        <div className="blame-history-more blame-history-shallow">
          Older history not downloaded yet
        </div>
      )}
      {query.data?.truncated && (
        <a
          className="blame-history-more"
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
  const session = useSession().data;
  const repo = session?.repo ?? "";
  const prCommitOids = new Set(session?.commits.map((commit) => commit.oid) ?? []);
  return (
    <div className={cx(styles["blame-panel"], "blame-popover-content")}>
      <header className="blame-header">
        <h3>History</h3>
        <button
          type="button"
          className="btn btn-icon-btn btn-ghost blame-close-btn"
          aria-label="Close"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </header>
      <div className="blame-path">{path}</div>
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
  const session = useSession().data;
  const repo = session?.repo ?? "";
  const prCommitOids = new Set(session?.commits.map((commit) => commit.oid) ?? []);
  return (
    <div className={cx(styles["blame-panel"], "blame-popover-content")}>
      <header className="blame-header">
        <h3>Blame</h3>
        <button
          type="button"
          className="btn btn-icon-btn btn-ghost blame-close-btn"
          aria-label="Close"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </header>
      <div className="blame-path">{path}</div>
      <CloneBanner />
      <BlameSection path={path} side={side} line={line} repo={repo} prCommitOids={prCommitOids} />
      <h4 className="blame-history-title">History</h4>
      <HistorySection path={path} repo={repo} prCommitOids={prCommitOids} />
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
