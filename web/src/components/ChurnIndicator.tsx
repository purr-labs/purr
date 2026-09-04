import { useEffect, useState, type ReactNode } from "react";
import type { ChurnPayload } from "@purr/api-types";

/** How many generated files the tooltip lists before collapsing into "+N more". */
const MAX_LISTED = 10;

/** Compact churn count for the always-visible summary (e.g. `3200` → `3.2k`). */
const compact = (n: number): string => {
  if (n < 1000) return `${n}`;
  const value = n / 1000;
  return `${value % 1 === 0 ? value.toFixed(0) : value.toFixed(1)}k`;
};

/**
 * The header's +/- churn indicator. The always-visible number is the
 * hand-written split (today's look, with generated churn noted compactly
 * when present); the full breakdown — hand-written vs generated totals, one
 * line per generated file — lives in a hover/focus-triggered tooltip so it
 * never crowds the header (feature 11 of the purr v2 design).
 */
export const ChurnIndicator = ({ churn }: { churn: ChurnPayload }): ReactNode => {
  const [open, setOpen] = useState(false);
  const { handwritten, generated } = churn;
  const hasGenerated = generated.totalFiles > 0;
  // The combined churn note mixes +/- under one number, so it drops the sign
  // entirely rather than misleadingly prefixing a mixed quantity with "+".
  const genTotal = generated.additions + generated.deletions;
  const shown = generated.files.slice(0, MAX_LISTED);
  const extra = generated.totalFiles - shown.length;

  // WCAG 1.4.13 (content on hover/focus must be dismissible): Escape closes
  // the tooltip without requiring the pointer to move away.
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  return (
    <span
      className="churn"
      tabIndex={0}
      aria-describedby={open ? "churn-tooltip" : undefined}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      <span className="plus">+{handwritten.additions}</span>{" "}
      <span className="minus">−{handwritten.deletions}</span>
      {hasGenerated && <span className="churn-gen"> ({compact(genTotal)} gen)</span>}
      {open && (
        // The gap to the trigger is bridged with padding (not margin) on
        // this element, so the pointer's path from the trigger text down
        // into the tooltip never crosses a dead strip that would otherwise
        // fire `mouseleave` on the trigger before the pointer arrives —
        // this element and the trigger share one hoverable region, so the
        // tooltip also stays open while the pointer is over it.
        <span id="churn-tooltip" role="tooltip" className="churn-tooltip">
          <div className="churn-tooltip-row">
            <span>Hand-written</span>
            <span>
              <span className="plus">+{handwritten.additions}</span>{" "}
              <span className="minus">−{handwritten.deletions}</span>
            </span>
          </div>
          {hasGenerated && (
            <>
              <div className="churn-tooltip-row">
                <span>Generated</span>
                <span>
                  <span className="plus">+{generated.additions}</span>{" "}
                  <span className="minus">−{generated.deletions}</span>
                </span>
              </div>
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
        </span>
      )}
    </span>
  );
};
