import type { ReactNode } from "react";

import type { CourtVerdict } from "../lib/court.ts";
import { Tooltip } from "./Tooltip.tsx";

/** The chip's own terse text is lowercase ("your court"); the tooltip's
 * first line reads better sentence-cased ("Your court") — see
 * `CourtVerdict`'s doc for why this is the one embellishment kept, rather
 * than a second server-shaped string. */
const capitalize = (text: string): string =>
  text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);

/**
 * The "whose court" chip (#13 of the design spec, §3.5): a self-contained,
 * dumb component fed `deriveCourt`'s output — it renders `verdict.headline`
 * as the chip text and `verdict.why` as the tooltip's second line, nothing
 * more. Sits immediately after `ReviewStatusPill` in the status line (they
 * read as a pair: "what reviewers said → so whose move"). Hidden outright
 * for `side: "nobody"` (merged/closed — the status chip already says so).
 */
export const CourtIndicator = ({ verdict }: { verdict: CourtVerdict }): ReactNode => {
  if (verdict.side === "nobody") return null;
  return (
    <Tooltip
      content={
        <>
          <div>{capitalize(verdict.headline)}</div>
          <div>{verdict.why}</div>
        </>
      }
    >
      {/* F8 (adversarial review): `<Tooltip>` only wires focus/tabIndex for
          a NATIVELY focusable child (button/link/input) or one that already
          carries an explicit `tabIndex` — a bare `<span>` gets neither, so
          the "why" behind this chip was mouse-only. `tabIndex={0}` opts it
          into that same path, same as `ReviewStatusPill`'s sibling pill
          (which gets it for free from `useTooltip`'s own `triggerProps`). */}
      <span
        className={`chip court-chip${verdict.yours ? " court-yours" : ""}`}
        aria-label={`Whose court: ${verdict.headline}`}
        tabIndex={0}
      >
        {verdict.headline}
      </span>
    </Tooltip>
  );
};
