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
//   `ButtonProgress`   renders the idle label to establish the button's
//                      fixed intrinsic width, and while a mutation is in
//                      flight (`busy`), overlays a centered spinner in the
//                      same grid cell while hiding the idle label via
//                      `aria-hidden="true"`. The busy label ("Saving…") is
//                      kept visually hidden (`.visually-hidden`) for assistive
//                      tech and announced via `busyAnnouncer`.
//
// The spin itself is a CSS animation (`styles.css`), not a JS timer, so it
// costs nothing to mount and pauses for free under
// `prefers-reduced-motion: reduce` — that media query swaps the keyframe to
// a subtle opacity pulse (same technique `.file-section-loading` already
// uses for the folder-view skeleton) rather than turning motion off outright,
// so the cue still reads as "working" for anyone who has asked to avoid
// spinning/parallax motion specifically.
//
// `ButtonProgress`'s idle→busy swap is `aria-hidden`-toggled, not a mount/
// unmount — which keeps the button's own accessible NAME correct, but names
// are only read on request (focus, or a screen reader's own re-scan); they
// are not proactively ANNOUNCED the way a live region is, and focus stays on
// the button through the whole mutation. `busyAnnouncer` below is a tiny
// external store (deliberately outside the big `UiState` store — this has no
// UI state of its own to persist/restore, it is a pure derivation of props
// already passed to `ButtonProgress`) that every `ButtonProgress` instance
// writes its busy label into; `BusyAnnouncer`, mounted ONCE near the app
// root, is the one shared `role="status"` region that actually announces it.
import { useEffect, useId, useSyncExternalStore, type ReactNode } from "react";
import { cva, cx, sva } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";

export type SpinnerSize = "sm" | "md" | "lg";
export type SpinnerTone = "muted" | "current";

export const spinnerRecipe = sva({
  slots: ["svg", "track", "arc"],
  base: {
    svg: {
      flex: "none",
      display: "inline-block",
    },
    track: {
      stroke: "current",
      opacity: "[0.25]",
    },
    arc: {
      stroke: "current",
      transformOrigin: "[50% 50%]",
      animationName: "spinnerSpin",
      animationDuration: "[0.85s]",
      animationTimingFunction: "[linear]",
      animationIterationCount: "[infinite]",
      "@media (prefers-reduced-motion: reduce)": {
        animationName: "spinnerPulse",
        animationDuration: "[1.4s]",
        animationTimingFunction: "[ease-in-out]",
        animationIterationCount: "[infinite]",
      },
    },
  },
  variants: {
    size: {
      sm: {
        svg: {
          width: "[11px]",
          height: "[11px]",
        },
      },
      md: {
        svg: {
          width: "[16px]",
          height: "[16px]",
        },
      },
      lg: {
        svg: {
          width: "[28px]",
          height: "[28px]",
        },
      },
    },
    tone: {
      muted: {
        svg: {
          color: "text.muted",
        },
      },
      current: {
        svg: {
          color: "current",
        },
      },
    },
  },
  defaultVariants: {
    size: "md",
    tone: "muted",
  },
});

export type LoadingInset = "none" | "sm" | "md";

export const loadingLineRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "loadingGap",
    color: "text.muted",
  },
  variants: {
    inline: {
      true: {
        display: "inline-flex",
        justifyContent: "flex-start",
      },
      false: {},
    },
    inset: {
      none: {
        paddingInline: "loadingInset",
      },
      sm: {
        paddingInline: "4",
      },
      md: {
        paddingInline: "5",
      },
    },
  },
  defaultVariants: {
    inline: false,
    inset: "none",
  },
});

export const btnProgressRecipe = sva({
  slots: ["root", "slot"],
  base: {
    root: {
      display: "inline-grid",
    },
    slot: {
      gridArea: "[1 / 1]",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      gap: "loadingGapTight",
      whiteSpace: "nowrap",
      '&[aria-hidden="true"]': {
        visibility: "hidden",
      },
    },
  },
});

const btnProgressClasses = btnProgressRecipe();

export const skeletonRecipe = sva({
  slots: ["rows", "row", "bar"],
  base: {
    rows: {
      display: "flex",
      flexDirection: "column",
    },
    row: {
      display: "flex",
      alignItems: "center",
      gap: "4.5",
      boxSizing: "border-box",
      paddingBlock: "2",
      minHeight: "skeletonRowH",
    },
    bar: {
      height: "[10px]",
      borderRadius: "xs",
      background: "bg.sunken",
      animationName: "skeletonPulse",
      animationDuration: "[1.2s]",
      animationTimingFunction: "[ease-in-out]",
      animationIterationCount: "[infinite]",
      animationDirection: "[alternate]",
      "@media (prefers-reduced-motion: reduce)": {
        animationName: "[none]",
        opacity: "[0.6]",
      },
    },
  },
  variants: {
    inset: {
      none: {
        row: {
          paddingInline: "loadingInset",
        },
      },
      sm: {
        row: {
          paddingInline: "4",
        },
      },
      md: {
        row: {
          paddingInline: "5",
        },
      },
    },
  },
  defaultVariants: {
    inset: "none",
  },
});

type Listener = () => void;

const busyAnnouncer = (() => {
  const listeners = new Set<Listener>();
  const active = new Map<string, string>();
  let snapshot = "";

  const notify = (): void => {
    // Joined, not just "the last one": two single-flight mutations CAN be
    // in flight at once (e.g. posting a comment while removing a reviewer)
    // and both deserve an announcement, not a race over which one wins.
    // Deduped through a `Set` first: two DIFFERENT buttons busy with the
    // SAME label (e.g. two "Saving…" edits at once) share one entry in the
    // announcement, not a stuttered "Saving…, Saving…" — the announcement
    // is prose for a listener, not a per-button ledger. Each button still
    // keeps its OWN id in `active`, so one finishing while its same-labeled
    // twin continues just removes ITS entry — recomputing from what is left
    // still finds the twin's, and the region stays "Saving…", not empty.
    snapshot = [...new Set(active.values())].join(", ");
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener: Listener): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: (): string => snapshot,
    set: (id: string, label: string): void => {
      active.set(id, label);
      notify();
    },
    clear: (id: string): void => {
      if (active.delete(id)) notify();
    },
  };
})();

/**
 * The one shared live region every `ButtonProgress`'s busy label is
 * announced through — mount ONCE, near the app root (see `App.tsx`).
 * Visually hidden: the button itself already shows the label; this exists
 * purely so a screen reader announces the transition without needing focus
 * to move or a manual re-scan.
 */
export const BusyAnnouncer = (): ReactNode => {
  const text = useSyncExternalStore(busyAnnouncer.subscribe, busyAnnouncer.getSnapshot);
  return (
    // `data-busy-announcer`: a marker of its OWN, not just `visuallyHidden` +
    // `role=status`. That pair is what ANY hidden live region looks like (the
    // PR tab strip has one for its reorder announcements), so the "exactly
    // one BusyAnnouncer" invariant in App.part*.test.tsx needs a marker that names
    // THIS component rather than the shape it happens to share.
    <div className={visuallyHidden()} data-busy-announcer="" role="status" aria-live="polite">
      {text}
    </div>
  );
};

/**
 * The bare spinner glyph. Always `aria-hidden`: a spinner alone says
 * nothing a screen reader user can act on — it is decoration for whichever
 * text names the operation, never a standalone status.
 */
export const Spinner = ({
  size = "md",
  tone = "muted",
}: {
  size?: SpinnerSize;
  tone?: SpinnerTone;
}): ReactNode => {
  const classes = spinnerRecipe({ size, tone });
  return (
    <svg
      className={classes.svg}
      data-spinner=""
      data-size={size}
      data-tone={tone}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
    >
      <circle className={classes.track} cx="16" cy="16" r="13" fill="none" strokeWidth="4" />
      <path
        className={classes.arc}
        d="M16 3a13 13 0 0 1 13 13"
        fill="none"
        strokeWidth="4"
        strokeLinecap="round"
      />
    </svg>
  );
};

/**
 * A spinner plus its text, as the ONE live region a screen reader announces —
 * the glyph is `aria-hidden` inside it, so the announcement is exactly the
 * text, same as the bare string this replaces. `className` merges onto the
 * existing container class (e.g. `"empty"`) so callers keep their layout;
 * `size` matches the spinner to how prominent the line is (a full-pane
 * "Loading…" vs. an inline "Loading excerpt…"). `indicator` swaps the glyph
 * for another aria-hidden one (`KrakenLoader`) without touching the live
 * region around it.
 */
export const LoadingLine = ({
  text,
  size = "md",
  inline = false,
  inset = "none",
  className,
  indicator,
}: {
  text: string;
  size?: SpinnerSize;
  inline?: boolean;
  inset?: LoadingInset;
  className?: string;
  indicator?: ReactNode;
}): ReactNode => (
  <div
    data-loading-line=""
    className={cx(loadingLineRecipe({ inline, inset }), className)}
    role="status"
    aria-live="polite"
  >
    {indicator ?? <Spinner size={size} />}
    <span>{text}</span>
  </div>
);

/**
 * A button progress cue that renders the idle label in layout to hold the
 * button's width stable, overlaying a centered spinner in the same grid
 * cell when `busy`. The busy label ("Saving…") is visually hidden for
 * assistive tech and announced through `busyAnnouncer`.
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
}): ReactNode => {
  const id = useId();
  useEffect(() => {
    if (busy) busyAnnouncer.set(id, busyLabel);
    else busyAnnouncer.clear(id);
    // Unmounting mid-mutation (e.g. the composer that owns this button
    // closes) must not leave a stale announcement nobody will ever clear.
    return () => busyAnnouncer.clear(id);
  }, [busy, busyLabel, id]);

  return (
    <span className={btnProgressClasses.root} data-btn-progress="">
      <span className={btnProgressClasses.slot} data-btn-progress-slot="idle" aria-hidden={busy}>
        {idleLabel}
      </span>
      {busy && (
        <span className={btnProgressClasses.slot} data-btn-progress-slot="busy">
          <Spinner size={size} tone="current" />
          <span className={visuallyHidden()} data-visually-hidden="">
            {busyLabel}
          </span>
        </span>
      )}
    </span>
  );
};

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
  inset = "none",
}: {
  count?: number;
  /** Column widths as percentages — same shape for every row, so the columns
   * still read as columns while they're empty. */
  widths?: readonly number[];
  inset?: LoadingInset;
}): ReactNode => {
  const classes = skeletonRecipe({ inset });
  return (
    <div className={classes.rows} data-skeleton-rows="" aria-hidden="true">
      {Array.from({ length: count }, (_, row) => (
        <div className={classes.row} data-skeleton-row="" key={row}>
          {widths.map((width, col) => (
            <span
              className={classes.bar}
              data-skeleton-bar=""
              key={col}
              style={{ width: `${width}%` }}
            />
          ))}
        </div>
      ))}
    </div>
  );
};
