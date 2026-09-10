import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import type { ChecksRollupPayload } from "@purr/api-types";

import { checkDotClass, checkDuration, checksCounts } from "../lib/checks.ts";
import { cx } from "../lib/cx.ts";
import { useTooltip } from "../lib/useTooltip.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";
import { Surface } from "../ui/Surface/Surface.tsx";
import { positionStyle } from "../ui/surface.ts";
import styles from "./ChecksIndicator.module.css";

/**
 * The header's compact CI-checks chip (checks-status layer): a glyph
 * summarizing the PR's `statusCheckRollup` (✓ all green, ✗ N failing, ● N
 * still running), with a hover/focus popover listing every check by name,
 * conclusion, and duration, each linking to its GitHub URL.
 *
 * This is its OWN non-portaled popover — not the shared `<Tooltip>`
 * primitive (`components/Tooltip.tsx`) — because the popover's checks are
 * clickable links (`target=_blank`). `<Tooltip>` portals its content to
 * `document.body`, which closes the instant the pointer leaves the
 * TRIGGER (see `lib/useTooltip.ts`'s doc on why a portaled popup can't stay
 * open once the pointer moves off its trigger) — well before it could ever
 * reach a link rendered that way. Rendering the popover as a DOM CHILD of
 * the trigger instead, padding-bridged with no dead zone, is the same
 * approach the churn widgets use for their own scrollable, hover-persistent
 * breakdown (`ChurnWidget.tsx`) — reused here via the same `useTooltip`
 * positioning hook, just with its own markup/classes.
 */
export const ChecksIndicator = ({
  rollup,
  portal = false,
}: {
  rollup: ChecksRollupPayload;
  portal?: boolean;
}): ReactNode => {
  // Instant open (no hover-intent delay), same as the churn widgets this
  // popover style is borrowed from — the chip is deliberately terse, so its
  // hover IS the point of the interaction rather than an aside.
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close } = useTooltip({
    hoverDelayMs: 0,
  });
  const descendantAncestors = useTooltipNesting(open, close);
  if (rollup.checks.length === 0) return null;

  const { failing, running, total } = checksCounts(rollup);
  const label =
    rollup.overall === "failure"
      ? `✗ ${failing}`
      : rollup.overall === "running"
        ? `● ${running}`
        : `✓ ${total}`;

  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      <span
        ref={triggerRef}
        className={`chip checks-chip checks-chip-${rollup.overall}`}
        {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
        {...triggerProps}
        aria-label={`Checks: ${rollup.overall}, ${total} total`}
      >
        {label}
        {open &&
          (() => {
            const popoverNode = (
              <Surface
                kind="popover"
                tone="card"
                as="span"
                id={id}
                ref={tooltipRef}
                role="tooltip"
                className={cx(
                  styles["checks-popover"],
                  position?.above && styles["checks-popover-above"],
                )}
                style={positionStyle(position)}
              >
                <ul className={styles["checks-popover-list"]}>
                  {rollup.checks.map((check, index) => (
                    <li key={`${check.name}-${index}`}>
                      <span
                        className={cx(
                          styles["checks-popover-dot"],
                          styles[checkDotClass(check)] ?? checkDotClass(check),
                        )}
                        aria-hidden="true"
                      />
                      {check.url ? (
                        <a
                          className={styles["checks-popover-name"]}
                          href={check.url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {check.name}
                        </a>
                      ) : (
                        <span className={styles["checks-popover-name"]}>{check.name}</span>
                      )}
                      <span className={styles["checks-popover-duration"]}>
                        {checkDuration(check)}
                      </span>
                    </li>
                  ))}
                </ul>
              </Surface>
            );
            return portal ? createPortal(popoverNode, document.body) : popoverNode;
          })()}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};
