// A shared, quiet "this is moving" cue — three pieces, all built on one
// inline SVG glyph:
//
//   `Spinner`         the bare glyph, three sizes, `aria-hidden` (it never
//                      carries meaning on its own — whatever text sits next
//                      to it does).
//   `LoadingLine`      the glyph plus its text, together forming the ONE
//                      live region (`role="status"` + `aria-live="polite"`)
//                      a screen reader announces once — every bare "Loading…"
//                      text in the app renders through this instead of a
//                      bare string, so appearance stays identical (same text,
//                      same accessible name) while motion is layered on top.
//   `ButtonProgress`   for a button whose label already swaps to a
//                      progressive one ("Posting…") while a mutation is in
//                      flight: renders BOTH the idle and busy labels in a
//                      CSS grid stack (`.btn-progress` in styles.css) so the
//                      button's own intrinsic width is the max of the two —
//                      swapping labels never resizes the button — and hides
//                      whichever one isn't current from the accessibility
//                      tree via `aria-hidden`, so the button's accessible
//                      name is exactly the visible label, same as before.
//
// The spin itself is a CSS animation (`styles.css`), not a JS timer, so it
// costs nothing to mount and pauses for free under
// `prefers-reduced-motion: reduce` — that media query swaps the keyframe to
// a subtle opacity pulse (same technique `.file-section-loading` already
// uses for the folder-view skeleton) rather than turning motion off outright,
// so the cue still reads as "working" for anyone who has asked to avoid
// spinning/parallax motion specifically.
import type { ReactNode } from "react";

export type SpinnerSize = "sm" | "md" | "lg";

/**
 * The bare spinner glyph. Always `aria-hidden`: a spinner alone says
 * nothing a screen reader user can act on — it is decoration for whichever
 * text names the operation, never a standalone status.
 */
export const Spinner = ({ size = "md" }: { size?: SpinnerSize }): ReactNode => (
  <svg
    className={`spinner spinner-${size}`}
    viewBox="0 0 32 32"
    aria-hidden="true"
    focusable="false"
  >
    <circle className="spinner-track" cx="16" cy="16" r="13" fill="none" strokeWidth="4" />
    <path
      className="spinner-arc"
      d="M16 3a13 13 0 0 1 13 13"
      fill="none"
      strokeWidth="4"
      strokeLinecap="round"
    />
  </svg>
);

/**
 * A spinner plus its text, as the ONE live region a screen reader announces —
 * the glyph is `aria-hidden` inside it, so the announcement is exactly the
 * text, same as the bare string this replaces. `className` merges onto the
 * existing container class (e.g. `"empty"`) so callers keep their layout;
 * `size` matches the spinner to how prominent the line is (a full-pane
 * "Loading…" vs. an inline "Loading excerpt…").
 */
export const LoadingLine = ({
  text,
  size = "md",
  className,
}: {
  text: string;
  size?: SpinnerSize;
  className?: string;
}): ReactNode => (
  <div
    className={["loading-line", className].filter(Boolean).join(" ")}
    role="status"
    aria-live="polite"
  >
    <Spinner size={size} />
    <span>{text}</span>
  </div>
);

/**
 * A button label that swaps between an idle form and a progressive one
 * ("Edit" → "Saving…") while `busy` — renders both simultaneously in a CSS
 * grid stack (`.btn-progress`, styles.css) so the button's width is fixed to
 * the wider of the two the instant it mounts, and toggles which one is live
 * via `aria-hidden` rather than mounting/unmounting either — the button's
 * accessible name is always exactly the current label, never both at once.
 */
export const ButtonProgress = ({
  busy,
  idleLabel,
  busyLabel,
  size = "sm",
}: {
  busy: boolean;
  idleLabel: ReactNode;
  busyLabel: string;
  size?: SpinnerSize;
}): ReactNode => (
  <span className="btn-progress">
    <span className="btn-progress-slot" aria-hidden={busy}>
      {idleLabel}
    </span>
    <span className="btn-progress-slot btn-progress-busy" aria-hidden={!busy}>
      <Spinner size={size} />
      {busyLabel}
    </span>
  </span>
);

/**
 * A handful of muted, pulsing placeholder rows standing in for a table's
 * first page while it loads — used by the dashboard and the inbox so the
 * first paint reads as "more is coming", not "there is nothing here".
 * Purely decorative (`aria-hidden`): the live text announcing the load
 * itself is a separate `LoadingLine` rendered alongside it, so the
 * accessible story is unchanged — just the visible one gains a shape to
 * look at instead of an empty pane.
 */
export const SkeletonRows = ({
  count = 6,
  widths = [60, 15, 12],
}: {
  count?: number;
  /** Column widths as percentages — same shape for every row, so the columns
   * still read as columns while they're empty. */
  widths?: readonly number[];
}): ReactNode => (
  <div className="skeleton-rows" aria-hidden="true">
    {Array.from({ length: count }, (_, row) => (
      <div className="skeleton-row" key={row}>
        {widths.map((width, col) => (
          <span className="skeleton-bar" key={col} style={{ width: `${width}%` }} />
        ))}
      </div>
    ))}
  </div>
);
