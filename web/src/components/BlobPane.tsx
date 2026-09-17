import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Pin, GitCommit, X } from "lucide-react";

import { highlight, languageFor } from "../highlight.ts";
import { useBlob, useCommitDiff, useSession } from "../queries.ts";
import { closePanelById, setActivePanel, useUi } from "../store.ts";
import { openCommitSession } from "../actions.ts";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./BlobPane.module.css";

export interface BlobPaneProps {
  panelId: string;
}

export const BlobPane = ({ panelId }: BlobPaneProps): ReactNode => {
  const panel = useUi((state) => state.panels.panels.find((p) => p.id === panelId));
  const pr = useUi((state) => state.pr);
  const session = useSession().data;
  const targetLineRef = useRef<HTMLTableRowElement | null>(null);

  const owner = pr?.owner ?? session?.repo.split("/")[0] ?? "";
  const repo = pr?.repo ?? session?.repo.split("/")[1] ?? "";

  const path = panel?.path ?? null;
  const rev = panel?.rev ?? null;
  const targetLine = panel?.line ?? null;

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

  if (!panel || !path || !rev) {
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
          <Tooltip content="View all changes in this commit">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={handleOpenCommit}
              aria-label="View commit changes"
            >
              <GitCommit size={14} />
              <span>View commit changes</span>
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
                return (
                  <tr
                    key={lineNum}
                    ref={isTarget ? targetLineRef : undefined}
                    className={rowClass || undefined}
                  >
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
