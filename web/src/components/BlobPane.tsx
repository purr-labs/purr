import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { BlameLine, LineBeforePayload } from "@purr/api-types";
import { ArrowLeft, ArrowRight, History, Pin, GitCommit, Undo2, X } from "lucide-react";

import { highlight, languageFor } from "../highlight.ts";
import { retryText } from "../lib/lineHistory.ts";
import {
  cachedLineBefore,
  fetchLineBefore,
  type LineBeforeAsk,
  useBlob,
  useLineBeforeAnswers,
  useCommitDiff,
  useRepoFileBlame,
  useSession,
} from "../queries.ts";
import { closePanelById, setActivePanel, useUi } from "../store.ts";
import { openCommitSession } from "../actions.ts";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./BlobPane.module.css";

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

export const BlobPane = ({ panelId }: BlobPaneProps): ReactNode => {
  const panel = useUi((state) => state.panels.panels.find((p) => p.id === panelId));
  const pr = useUi((state) => state.pr);
  const session = useSession().data;
  const targetLineRef = useRef<HTMLTableRowElement | null>(null);

  const owner = pr?.owner ?? session?.repo.split("/")[0] ?? "";
  const repo = pr?.repo ?? session?.repo.split("/")[1] ?? "";

  // The revisions visited with "Blame before this change", for back and forward.
  const origin: Place | null =
    panel?.path && panel.rev
      ? { path: panel.path, rev: panel.rev, line: panel.line ?? null }
      : null;
  const originKey = origin ? `${origin.path}\u0000${origin.rev}\u0000${origin.line ?? ""}` : "";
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
  // Blocks' kept answers are read from the cache below; this keeps them current.
  useLineBeforeAnswers();
  const [blameOn, setBlameOn] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);

  const path = place?.path ?? null;
  const rev = place?.rev ?? null;
  const targetLine = place?.line ?? null;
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
  /** A block's lookup: its line at its commit, under the history its blame saw. */
  const askFor = (line: BlameLine): LineBeforeAsk => ({
    owner,
    repo,
    rev: line.oid,
    path: line.pathAtCommit ?? path ?? "",
    line: line.originalLine ?? line.line,
    history: blame.data?.history ?? "full",
  });
  const blameBefore = async (line: BlameLine): Promise<void> => {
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
  };

  const query = useBlob(owner, repo, path, rev, Boolean(path && rev && owner && repo));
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
  }, [query.data, targetLine]);

  if (!panel || !path || !rev || !place) {
    return (
      <div className={styles.container}>
        <div className={styles.emptyState}>No file or revision specified.</div>
      </div>
    );
  }

  const shortRev = rev.slice(0, 7);
  const language = languageFor(path);

  const handleOpenCommit = (): void => {
    if (owner && repo && rev) {
      openCommitSession(owner, repo, rev, path);
    }
  };

  return (
    <div
      className={styles.container}
      role="region"
      aria-label={`${path} at ${shortRev}`}
      onPointerDownCapture={() => {
        if (panelId && useUi.getState().panels.active !== panelId) {
          setActivePanel(panelId);
        }
      }}
    >
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <Tooltip content="Pinned snapshot (immune to PR scope changes)">
            <span className={styles.pinIcon} aria-label="Pinned snapshot">
              <Pin size={14} />
            </span>
          </Tooltip>
          <span className={styles.path} title={path}>
            {path}
          </span>
          <span className={styles.revBadge}>@{shortRev}</span>
          {commitAddedLines.size > 0 && (
            <span className={styles.diffBadge}>+{commitAddedLines.size} in this commit</span>
          )}
        </div>
        <div className={styles.headerActions}>
          {visits.stack.length > 1 && (
            <>
              <Tooltip content="Back to the previous place you opened">
                <button
                  type="button"
                  className="btn btn-ghost"
                  aria-label="Back"
                  disabled={visits.at === 0}
                  onClick={() => step(-1)}
                >
                  <ArrowLeft size={14} />
                </button>
              </Tooltip>
              <Tooltip content="Forward to the next place you opened">
                <button
                  type="button"
                  className="btn btn-ghost"
                  aria-label="Forward"
                  disabled={visits.at >= visits.stack.length - 1}
                  onClick={() => step(1)}
                >
                  <ArrowRight size={14} />
                </button>
              </Tooltip>
            </>
          )}
          <Tooltip content={blameOn ? "Hide blame" : "Who last changed each line"}>
            <button
              type="button"
              className="btn btn-ghost btn-labelled"
              aria-pressed={blameOn}
              onClick={() => setBlameOn(!blameOn)}
            >
              <History size={14} />
              <span>Blame</span>
            </button>
          </Tooltip>
          <Tooltip content="This commit's changes, in a commit tab">
            <button type="button" className="btn btn-ghost btn-labelled" onClick={handleOpenCommit}>
              <GitCommit size={14} />
              <span>Open commit</span>
            </button>
          </Tooltip>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => closePanelById(panelId)}
            aria-label="Close snapshot panel"
          >
            <X size={14} />
          </button>
        </div>
      </header>

      {place.notice && <div className={styles.notice}>{place.notice}</div>}
      {note && <div className={styles.notice}>{note}</div>}
      {blameOn && blame.isError && (
        <div className={styles.notice}>
          <span>Couldn't load blame: {blame.error.message}</span>{" "}
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => void blame.refetch()}
          >
            Retry
          </button>
        </div>
      )}
      {blameOn &&
        blame.data &&
        (blame.data.ignoredRevs > 0 || blame.data.ignoredUnavailable > 0 || showIgnored) && (
          <div className={styles.notice}>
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
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setShowIgnored(!showIgnored)}
            >
              {showIgnored ? "Hide ignored changes" : "Show ignored changes"}
            </button>
          </div>
        )}
      <div className={styles.scrollArea}>
        {query.isPending && (
          <div className={styles.emptyState}>
            <LoadingLine text="Loading historical snapshot…" />
          </div>
        )}
        {query.isError && (
          <div className={styles.emptyState}>
            Failed to load file at {shortRev}: {query.error.message}
          </div>
        )}
        {query.data && query.data.binary && (
          <div className={styles.emptyState}>Binary file cannot be displayed in text viewer.</div>
        )}
        {query.data && !query.data.binary && (
          <table className={styles.table}>
            <tbody>
              {query.data.lines.map((lineText, idx) => {
                const lineNum = idx + 1;
                const isTarget = targetLine === lineNum;
                const isAdded = commitAddedLines.has(lineNum);
                const rowClass = [
                  isTarget ? styles.targetLine : "",
                  isAdded ? styles.diffAddedLine : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                const blamed = blameOn ? blameByLine.get(lineNum) : undefined;
                const blockStart =
                  blamed !== undefined && !continues(blameByLine.get(lineNum - 1), blamed);
                // An answer kept from an earlier lookup is the server's word on this block.
                const kept = blamed ? cachedLineBefore(askFor(blamed)) : undefined;
                // The server's word, from the blame or from an earlier lookup.
                const why =
                  kept?.kind === "none"
                    ? NONE[kept.reason]
                    : blamed?.noEarlier
                      ? NONE[blamed.noEarlier]
                      : null;
                return (
                  <tr
                    key={lineNum}
                    ref={isTarget ? targetLineRef : undefined}
                    className={rowClass || undefined}
                  >
                    {blameOn && (
                      <td className={styles.blameCell}>
                        {blockStart && blamed && (
                          <span className={styles.blameBlock}>
                            <Tooltip content={blamed.summary}>
                              <span className={styles.blameSha}>
                                {blamed.shallow ? `≤ ${blamed.short}` : blamed.short}
                              </span>
                            </Tooltip>
                            <span className={styles.blameAuthor}>{blamed.author}</span>
                            <Tooltip content={why ?? "Blame before this change"}>
                              <button
                                type="button"
                                className="btn btn-xs btn-ghost"
                                aria-label="Blame before this change"
                                disabled={why !== null}
                                onClick={() => void blameBefore(blamed)}
                              >
                                <Undo2 size={12} />
                              </button>
                            </Tooltip>
                          </span>
                        )}
                      </td>
                    )}
                    <td className={styles.lineno}>{lineNum}</td>
                    <td
                      className={styles.code}
                      dangerouslySetInnerHTML={{ __html: highlight(lineText, language) }}
                    />
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
