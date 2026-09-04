// The Blame panel: purr's unfair advantage over GitHub's web UI — blame and
// file history read straight off the local clone (or bare cache clone), so
// they're instant and work fully offline. Opened from the gutter's third
// line-actions affordance (a specific line) or the header's History button
// (just the file). Follows LabelsPanel/InboxPanel's conventions: a fixed
// panel, dismissed by the global Escape handler (App.tsx), per-PR state
// stashed with the tab.

import { type ReactNode } from "react";
import type { HistoryEntry, Side } from "@purr/api-types";

import { closeBlame, jumpToBlameCommit } from "../actions.ts";
import { scopeRevs } from "../lib/scope.ts";
import { exactTime, relativeTimeLong } from "../lib/time.ts";
import { useBlame, useHistory, useSession } from "../queries.ts";
import { useUi } from "../store.ts";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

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
}: {
  oid: string;
  short: string;
  repo: string;
  inPr: boolean;
}): ReactNode =>
  inPr ? (
    <Tooltip content="Select this commit in the rail">
      <button className="blame-commit-link" onClick={() => jumpToBlameCommit(oid)}>
        {short}
      </button>
    </Tooltip>
  ) : (
    <Tooltip content="Outside this PR — open on GitHub (no diff rendered here)">
      <a
        className="blame-commit-link"
        href={`https://github.com/${repo}/commit/${oid}`}
        target="_blank"
        rel="noreferrer"
      >
        {short}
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
 * opens the panel with no line target). */
const BlameSection = ({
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
  const rev = side === "LEFT" ? (revs?.base ?? null) : (revs?.head ?? null);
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
          inPr={prCommitOids.has(blamed.oid)}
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
}): ReactNode => (
  <li className="blame-history-row">
    <CommitRef oid={entry.oid} short={entry.short} repo={repo} inPr={prCommitOids.has(entry.oid)} />
    <span className="blame-history-subject">{entry.subject}</span>
    <span className="blame-history-meta">
      {entry.author} · <Timestamp iso={entry.date} />
    </span>
    {entry.previousPath && (
      <span className="blame-history-rename">renamed from {entry.previousPath}</span>
    )}
  </li>
);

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

export const BlamePanel = (): ReactNode => {
  const open = useUi((state) => state.blamePanelOpen);
  const target = useUi((state) => state.blameTarget);
  const session = useSession().data;
  if (!open || !target) return null;
  const repo = session?.repo ?? "";
  const prCommitOids = new Set(session?.commits.map((commit) => commit.oid) ?? []);
  return (
    <div className="blame-panel" role="dialog" aria-label="Blame">
      <header>
        <h3>Blame</h3>
        <button className="btn btn-ghost" onClick={closeBlame}>
          ×
        </button>
      </header>
      <div className="blame-path">{target.path}</div>
      <BlameSection
        path={target.path}
        side={target.side}
        line={target.line}
        repo={repo}
        prCommitOids={prCommitOids}
      />
      <h4 className="blame-history-title">History</h4>
      <HistorySection path={target.path} repo={repo} prCommitOids={prCommitOids} />
    </div>
  );
};
