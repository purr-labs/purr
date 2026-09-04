import { useEffect, useId, useState, type ReactNode } from "react";
import type { ChurnPayload } from "@purr/api-types";

/** How many generated files the tooltip lists before collapsing into "+N more". */
export const MAX_LISTED = 10;

/** Compact churn count for the always-visible summary (e.g. `3200` → `3.2k`). */
export const compact = (n: number): string => {
  if (n < 1000) return `${n}`;
  const value = n / 1000;
  return `${value % 1 === 0 ? value.toFixed(0) : value.toFixed(1)}k`;
};

/**
 * Shared open/dismiss behavior for every churn tooltip (header, file, folder,
 * commit): hover/focus opens it, and — per WCAG 1.4.13 (content on hover or
 * focus must be dismissible) — Escape closes it without moving the pointer
 * away. Each caller gets its own `id` (via `useId`), so many widgets can
 * render on screen at once (one per file row) without colliding on
 * `aria-describedby`/tooltip ids.
 */
export const useChurnTooltip = (): {
  open: boolean;
  id: string;
  triggerProps: {
    tabIndex: 0;
    "aria-describedby": string | undefined;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onFocus: () => void;
    onBlur: () => void;
  };
} => {
  const id = useId();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    // Capture phase + stopPropagation: one Escape closes only the tooltip,
    // never also the drawer/panels behind it (the global keymap is a
    // bubble-phase document listener and would otherwise see it too).
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  return {
    open,
    id,
    triggerProps: {
      tabIndex: 0,
      "aria-describedby": open ? id : undefined,
      onMouseEnter: () => setOpen(true),
      onMouseLeave: () => setOpen(false),
      onFocus: () => setOpen(true),
      onBlur: () => setOpen(false),
    },
  };
};

/**
 * The breakdown content's three sections, shared by every churn widget's
 * rich hover (header, file, folder, commit):
 *
 * 1. Hand-written vs generated totals (a row each; the generated row only
 *    when there's any generated churn).
 * 2. "By file type" — one row per suffix (`ext · N files · +a −d`), shown
 *    only with 2+ distinct suffixes; a single-suffix breakdown would just
 *    repeat the totals above, so it's noise rather than signal.
 * 3. The generated-files list, up to `MAX_LISTED` of them, "+N more" beyond
 *    that (using the server's uncapped `totalFiles`, not `files.length`,
 *    which the server itself already caps at 50).
 */
export const ChurnBreakdownContent = ({ breakdown }: { breakdown: ChurnPayload }): ReactNode => {
  const { handwritten, generated, suffixes } = breakdown;
  const hasGenerated = generated.totalFiles > 0;
  const showSuffixes = suffixes.length >= 2;
  const shown = generated.files.slice(0, MAX_LISTED);
  const extra = generated.totalFiles - shown.length;
  return (
    <>
      <div className="churn-tooltip-row">
        <span>Hand-written</span>
        <span>
          <span className="plus">+{handwritten.additions}</span>{" "}
          <span className="minus">−{handwritten.deletions}</span>
        </span>
      </div>
      {hasGenerated && (
        <div className="churn-tooltip-row">
          <span>Generated</span>
          <span>
            <span className="plus">+{generated.additions}</span>{" "}
            <span className="minus">−{generated.deletions}</span>
          </span>
        </div>
      )}
      {showSuffixes && (
        <>
          <div className="churn-tooltip-heading">By file type</div>
          <ul className="churn-tooltip-suffixes">
            {suffixes.map((suffix) => (
              <li key={suffix.ext}>
                <span className="churn-tooltip-path">
                  {suffix.ext} · {suffix.files} file{suffix.files === 1 ? "" : "s"}
                </span>
                <span>
                  <span className="plus">+{suffix.additions}</span>{" "}
                  <span className="minus">−{suffix.deletions}</span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {hasGenerated && (
        <>
          <div className="churn-tooltip-heading">Generated files</div>
          <ul className="churn-tooltip-files">
            {shown.map((file) => (
              <li key={file.path}>
                <span className="churn-tooltip-path">{file.path}</span>
                <span>
                  <span className="plus">+{file.additions}</span>{" "}
                  <span className="minus">−{file.deletions}</span>
                </span>
              </li>
            ))}
          </ul>
          {extra > 0 && <div className="churn-tooltip-more">+{extra} more</div>}
        </>
      )}
    </>
  );
};

export interface ChurnWidgetProps {
  additions: number;
  deletions: number;
  /**
   * The hand-written-vs-generated split for whatever this widget scopes to
   * (a folder's subtree, a single commit) — when given, the tooltip shows
   * the full breakdown, same as the header's. Omit for a single file's
   * widget, where the visible +/- already IS the file's whole churn — the
   * tooltip only needs to add whether the file itself is generated.
   */
  breakdown?: ChurnPayload;
  /** Whether the file/folder this widget describes is itself generated —
   * only meaningful (and only rendered) when `breakdown` is omitted. */
  generated?: boolean;
  className?: string;
}

/**
 * The compact `+a −d` churn widget for a file row, a folder row (tree mode),
 * or a commit row — feature 19's per-file/per-folder/per-commit companion to
 * the header's `ChurnIndicator`. Shares its hover/focus/Escape-dismiss
 * tooltip behavior and breakdown rendering with the header via
 * `useChurnTooltip`/`ChurnBreakdownContent` rather than duplicating either.
 */
export const ChurnWidget = ({
  additions,
  deletions,
  breakdown,
  generated,
  className,
}: ChurnWidgetProps): ReactNode => {
  const { open, id, triggerProps } = useChurnTooltip();
  return (
    <span className={`churn-widget ${className ?? ""}`.trim()} {...triggerProps}>
      <span className="plus">+{additions}</span> <span className="minus">−{deletions}</span>
      {open && (
        <span id={id} role="tooltip" className="churn-tooltip">
          {breakdown ? (
            <ChurnBreakdownContent breakdown={breakdown} />
          ) : (
            <>
              <div className="churn-tooltip-row">
                <span>Additions</span>
                <span className="plus">+{additions}</span>
              </div>
              <div className="churn-tooltip-row">
                <span>Deletions</span>
                <span className="minus">−{deletions}</span>
              </div>
              {generated && <div className="churn-tooltip-note">Generated file</div>}
            </>
          )}
        </span>
      )}
    </span>
  );
};
