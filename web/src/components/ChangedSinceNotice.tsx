import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  ChangedSinceReviewEntry,
  DiffHunk,
  DiffLine,
  MovedSinceReview,
  SessionPayload,
} from "@purr/api-types";

import {
  markChangedSinceReviewed,
  markRenameReviewed,
  openChangedSince,
  openChangedSinceHead,
  switchScope,
} from "../actions.ts";
import { carryOverLine } from "../lib/carryOver.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { parseScope, sinceScopeOf } from "../lib/scope.ts";
import { SNIPPET_CONTEXT, useMovedSinceReview, useScopeDiff, useSession } from "../queries.ts";
import { closeSinceNotice, openSinceNotice, prTabKey, showAllSince, useUi } from "../store.ts";
import { Popover } from "../ui/Popover/Popover.tsx";
import { ExcerptTable } from "./ExcerptTable.tsx";
import { MoveComparison } from "./MoveComparison.tsx";
import { formatLocation } from "./MoveMarkers.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./ChangedSinceNotice.module.css";

/** The most lines one snippet shows; Open shows the rest in the since view. */
const SNIPPET_MAX_LINES = 80;

type SinceGroupPayload = ChangedSinceReviewEntry["groups"][number];
type SinceRows = SinceGroupPayload["rows"];
type Commits = SessionPayload["commits"];

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const unplacedSentence = (n: number): string =>
  n === 1
    ? "1 earlier review made before a force-push no longer matches any file in this PR"
    : `${n} earlier reviews made before a force-push no longer match any file in this PR`;

const inRows = (rows: SinceRows, side: "LEFT" | "RIGHT", line: number): boolean =>
  rows.some((row) => row.side === side && row.start <= line && line <= row.end);

/** Whether a changed line is one the group lists: a deleted line on the old side, an added line on the new. */
const lineInRows = (line: DiffLine, rows: SinceRows): boolean => {
  if (line.type === "del" && line.oldNumber !== null) return inRows(rows, "LEFT", line.oldNumber);
  if (line.type === "add" && line.newNumber !== null) return inRows(rows, "RIGHT", line.newNumber);
  return false;
};

/**
 * The changed-since-review chip and its panel (spec §5.8, §5.9, §7.3). In All
 * changes, when a later push took away reviewed lines, earlier reviews match
 * no file, or the review was carried across a rewrite (rebase carry-over spec
 * §6), a chip in the progress group opens the list of what stands out: each
 * file's snippets, with Mark reviewed and Open, and a footer saying what the
 * carry-over kept.
 */
export const ChangedSinceNotice = (): ReactNode => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope ?? "head");
  const notice = useUi((state) => state.sinceNotice);
  const session = useSession().data;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [compareWitness, setCompareWitness] = useState<MovedSinceReview | null>(null);
  const entries = session?.summary.changedSinceReview ?? [];
  const unplaced = session?.summary.unplacedReviews ?? 0;
  const carryOver = session?.summary.carryOver ?? null;
  const visible = scope === "head" && (entries.length > 0 || unplaced > 0 || carryOver !== null);
  const open = visible && pr !== null && notice?.prKey === prTabKey(pr);
  const only = notice?.only ?? null;
  const matching =
    only === null
      ? entries
      : entries.filter((entry) => entry.headPath !== null && only.includes(entry.headPath));
  // A filter none of whose files has an entry any more shows everything,
  // for the rest of this open (spec §3.1).
  const filtered = only !== null && matching.length > 0;
  const shown = filtered ? matching : entries;
  const offerAll = filtered && shown.length < entries.length;
  const movedSinceQuery = useMovedSinceReview(pr, { enabled: visible });
  const isPending = movedSinceQuery.data?.pending ?? false;
  const isIncomplete = movedSinceQuery.data?.incomplete ?? false;
  const witnesses = movedSinceQuery.data?.moves ?? [];

  // The panel belongs to one PR's All changes: another PR, another scope, or
  // the last entry clearing closes it.
  useEffect(() => {
    if (notice !== null && !open) closeSinceNotice();
  }, [notice, open]);

  useEffect(() => {
    if (!open) return undefined;
    return pushDismissible(closeSinceNotice);
  }, [open]);

  useEffect(() => {
    if (open && only !== null && matching.length === 0) showAllSince();
  }, [open, only, matching.length]);

  if (!visible || !session) return null;

  const lines = entries.reduce((sum, entry) => sum + entry.lines, 0);
  const carried = carryOver === null ? null : carryOverLine(carryOver);
  const renames = entries.filter((entry) => Boolean(entry.renamedFrom)).length;
  const modeChanges = entries.filter(
    (entry) => !entry.renamedFrom && Boolean(entry.modeFrom),
  ).length;
  let label = "Review carried over";
  let tip = carried ?? "";
  if (entries.length > 0) {
    label = `${entries.length} changed since review`;
    const parts: string[] = [];
    if (lines > 0) parts.push(plural(lines, "reviewed line", "reviewed lines"));
    if (renames > 0) parts.push(plural(renames, "rename", "renames"));
    if (modeChanges > 0) parts.push(plural(modeChanges, "mode change", "mode changes"));
    const list =
      parts.length === 1
        ? parts[0]!
        : parts.length === 2
          ? `${parts[0]!} and ${parts[1]!}`
          : `${parts[0]!}, ${parts[1]!} and ${parts[2]!}`;
    tip = `${list} changed since your review`;
  } else if (unplaced > 0) {
    label = plural(unplaced, "unplaced review", "unplaced reviews");
    tip = unplacedSentence(unplaced);
  }
  const since = sinceScopeOf(session);

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) openSinceNotice();
        else closeSinceNotice();
      }}
      guardNested
      modal={false}
    >
      <Tooltip content={tip} suppressed={open}>
        <Popover.Trigger
          ref={triggerRef}
          type="button"
          tabIndex={0}
          className={styles["since-chip"]}
        >
          {label}
        </Popover.Trigger>
      </Tooltip>
      {open && (
        <Popover.Portal>
          <Popover.Positioner
            anchor={triggerRef}
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={8}
          >
            <Popover.Popup
              role="dialog"
              aria-label="Changed since your review"
              className={styles["since-popover"]}
              finalFocus={triggerRef}
            >
              {shown.length > 0 && (
                <ul className={styles["since-list"]}>
                  {shown.map((entry) => (
                    <SinceEntry
                      key={entry.headPath ?? entry.path}
                      entry={entry}
                      commits={session.commits}
                      witnesses={witnesses}
                      onCompareWitness={(w) => setCompareWitness(w)}
                    />
                  ))}
                </ul>
              )}
              {(offerAll ||
                carried !== null ||
                unplaced > 0 ||
                since !== null ||
                isPending ||
                isIncomplete) && (
                <div className={styles["since-footer"]}>
                  {offerAll && (
                    <button type="button" className="btn btn-ghost" onClick={showAllSince}>
                      Show all {entries.length}
                    </button>
                  )}
                  {carried !== null && <p className={styles["since-note"]}>{carried}</p>}
                  {isPending && <p className={styles["since-note"]}>Looking for moved code…</p>}
                  {isIncomplete && (
                    <p className={styles["since-note"]}>
                      Some reviews were not checked for moved code
                    </p>
                  )}
                  {unplaced > 0 && (
                    <p className={styles["since-note"]}>{unplacedSentence(unplaced)}</p>
                  )}
                  {since !== null && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => {
                        closeSinceNotice();
                        switchScope(since);
                      }}
                    >
                      Since my review
                    </button>
                  )}
                </div>
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
      {compareWitness && (
        <MoveComparison
          witness={compareWitness}
          source={{ kind: "sinceReview", witness: compareWitness }}
          onClose={() => setCompareWitness(null)}
        />
      )}
    </Popover.Root>
  );
};

const SinceEntry = ({
  entry,
  commits,
  witnesses,
  onCompareWitness,
}: {
  entry: ChangedSinceReviewEntry;
  commits: Commits;
  witnesses: readonly MovedSinceReview[];
  onCompareWitness: (witness: MovedSinceReview) => void;
}): ReactNode => {
  const renamed = entry.headPath !== null && entry.headPath !== entry.path;
  const isSeenOnly = entry.lines === 0 && Boolean(entry.renamedFrom || entry.modeFrom);
  const statusText =
    entry.status === "removed"
      ? "removed at head"
      : isSeenOnly
        ? entry.renamedFrom
          ? "renamed since your review"
          : "mode changed since your review"
        : plural(entry.lines, "line no longer stands", "lines no longer stand");
  const headPath = entry.headPath ?? entry.path;

  return (
    <li className={styles["since-entry"]}>
      <div className={styles["since-entry-head"]}>
        <span className={styles["since-path"]}>
          {renamed ? `${entry.path} → ${entry.headPath}` : entry.path}
        </span>
        <span className={styles["since-status"]}>{statusText}</span>
      </div>
      {(entry.renamedFrom || entry.modeFrom) && (
        <div className={styles["since-rename-row"]}>
          <span>
            {entry.renamedFrom && entry.modeFrom ? (
              <>
                Renamed from <code>{entry.renamedFrom}</code>, mode <code>{entry.modeFrom}</code> →{" "}
                <code>{entry.headMode}</code>
              </>
            ) : entry.modeFrom ? (
              <>
                Mode changed: <code>{entry.modeFrom}</code> → <code>{entry.headMode}</code>
              </>
            ) : (
              <>
                Renamed from <code>{entry.renamedFrom}</code>
              </>
            )}
          </span>
          <div className={styles["since-actions"]}>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => void markRenameReviewed(headPath)}
            >
              Mark reviewed
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => openChangedSinceHead(headPath)}
            >
              Open
            </button>
          </div>
        </div>
      )}
      {entry.groups.map((group) => (
        <SinceGroup
          key={group.since}
          group={group}
          commits={commits}
          witnesses={witnesses}
          onCompareWitness={onCompareWitness}
        />
      ))}
    </li>
  );
};

const SinceGroup = ({
  group,
  commits,
  witnesses,
  onCompareWitness,
}: {
  group: SinceGroupPayload;
  commits: Commits;
  witnesses: readonly MovedSinceReview[];
  onCompareWitness: (witness: MovedSinceReview) => void;
}): ReactNode => {
  const viewPath = group.viewPath;
  const diff = useScopeDiff(group.since, viewPath ?? group.path);
  const parsed = parseScope(group.since);
  const oid = parsed?.kind === "since" ? parsed.oid : "";
  const short = commits.find((commit) => commit.oid === oid)?.short ?? oid.slice(0, 7);

  const movedWitness = witnesses.find((w) => {
    const groupR = parsed?.kind === "since" ? parsed.oid : group.since;
    if (w.reviewedAt !== groupR || w.source.path !== group.path) return false;
    return group.rows.some(
      (r) => r.side === "LEFT" && !(r.end < w.source.startLine || r.start > w.source.endLine),
    );
  });

  const movedRow = movedWitness ? (
    <div className={styles["since-moved-row"]}>
      <span>
        Moved to{" "}
        {movedWitness.target.path === group.path ? (
          formatLocation(movedWitness.target, group.path)
        ) : (
          <code>{formatLocation(movedWitness.target)}</code>
        )}
      </span>
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => onCompareWitness(movedWitness)}
      >
        Compare
      </button>
    </div>
  ) : null;

  if (viewPath === null) {
    return (
      <section className={styles["since-group"]} aria-label={`Reviewed at ${short}`}>
        <div className={styles["since-group-head"]}>
          <span>
            Reviewed at <code>{short}</code>
          </span>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => openChangedSince(group, group.path)}
          >
            Open
          </button>
        </div>
        {movedRow}
        <p className={styles["since-note"]}>Open shows this change</p>
      </section>
    );
  }

  const file = diff.data?.files.find(
    (candidate) => candidate.path === viewPath || candidate.oldPath === viewPath,
  );
  // The since view lists a renamed file under its new path: Mark reviewed and Open use that.
  const fileKey = file ? (file.path ?? file.oldPath ?? viewPath) : viewPath;
  const hunks =
    file?.hunks.filter((hunk) => hunk.lines.some((line) => lineInRows(line, group.viewRows))) ?? [];

  let body: ReactNode;
  if (diff.isPending)
    body = <LoadingLine text="Loading…" size="sm" className={styles["since-note"]} />;
  else if (diff.isError) body = <p className={styles["since-note"]}>Couldn't load this change</p>;
  else if (hunks.length === 0)
    body = <p className={styles["since-note"]}>Open shows this change</p>;
  else {
    body = hunks.map((hunk) => (
      <SinceSnippet
        key={`${hunk.oldStart}:${hunk.newStart}`}
        since={group.since}
        path={fileKey}
        hunk={hunk}
        rows={group.viewRows}
      />
    ));
  }

  return (
    <section className={styles["since-group"]} aria-label={`Reviewed at ${short}`}>
      <div className={styles["since-group-head"]}>
        <span>
          Reviewed at <code>{short}</code>
        </span>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => openChangedSince(group, fileKey)}
        >
          Open
        </button>
      </div>
      {movedRow}
      {body}
    </section>
  );
};

const SinceSnippet = ({
  since,
  path,
  hunk,
  rows,
}: {
  since: string;
  path: string;
  hunk: DiffHunk;
  rows: SinceRows;
}): ReactNode => {
  const first = hunk.lines.findIndex((line) => lineInRows(line, rows));
  const start = Math.max(0, first - SNIPPET_CONTEXT);
  const lines = hunk.lines.slice(start, start + SNIPPET_MAX_LINES);
  const hidden = hunk.lines.length - lines.length;
  return (
    <div className={styles["since-snippet"]}>
      <div className={styles["since-snippet-code"]}>
        <ExcerptTable excerpt={{ lines, anchorStart: -1, anchorEnd: -1 }} />
      </div>
      <div className={styles["since-actions"]}>
        {hidden > 0 && (
          <p className={styles["since-note"]}>
            {`${plural(hidden, "more line", "more lines")} in this change; Open shows ${hidden === 1 ? "it" : "them"}`}
          </p>
        )}
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => void markChangedSinceReviewed(since, path, hunk)}
        >
          Mark reviewed
        </button>
      </div>
    </div>
  );
};
