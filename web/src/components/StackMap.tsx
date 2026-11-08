// The stacked-PRs design's stack map (§3): renders `PrIdentity.stack` as a
// clickable, top-first list, replacing `PrDetailsPopover`'s branch chips
// when a PR is in a stack. Pure presentational component — every "open a
// layer" action goes back out through `onOpen`, so this file never imports
// `actions.ts` or the store.

import type { ReactNode } from "react";
import type { PrIdentity, PrRefPayload, PrStack } from "@purr/api-types";

import { cx } from "../lib/cx.ts";
import { prRefKey } from "../lib/prRef.ts";
import { prStatusChip } from "../lib/prState.ts";
import { layerIdentity, layerRef } from "../lib/stackLayers.ts";
import { CopyBranchButton } from "./CopyBranchButton.tsx";
import styles from "./StackMap.module.css";

export interface StackMapProps {
  ref: PrRefPayload;
  stack: PrStack;
  /** The `asOf` of the identity `stack` was read off — stamped onto every
   * seeded layer identity so a seed can never outrank the real answer. */
  asOf: string;
  openKeys: ReadonlySet<string>;
  onOpen: (ref: PrRefPayload, identity: PrIdentity, activate: boolean) => void;
}

export const StackMap = ({
  ref: activeRef,
  stack,
  asOf,
  openKeys,
  onOpen,
}: StackMapProps): ReactNode => {
  // Top of stack first — the highest position, matching GitHub's own map.
  const layersTopFirst = stack.layers.toSorted((a, b) => b.position - a.position);
  const hiddenCount = stack.size - stack.layers.length;

  return (
    <div className={styles["stack-map"]}>
      <div className={styles["stack-map-header"]}>
        {`Stack #${stack.number} · ${stack.size} layer${stack.size === 1 ? "" : "s"} · lands on ${stack.baseRefName}`}
      </div>
      <ul className={styles["stack-map-list"]}>
        {layersTopFirst.map((layer) => {
          const isCurrent = layer.number === activeRef.number;
          const key = prRefKey(layerRef(activeRef, layer));
          const isOpen = !isCurrent && openKeys.has(key);
          const chip = prStatusChip(layer.state, layer.isDraft);
          const content = (
            <>
              <span
                className={cx(styles["stack-map-dot"], styles[`stack-map-dot-${chip.kind}`])}
                aria-hidden="true"
              />
              <span className={styles["stack-map-position"]}>{layer.position}</span>
              <span className={styles["stack-map-title"]}>{layer.title}</span>
              <span className={styles["stack-map-branch"]}>{layer.headRefName}</span>
              {isOpen && (
                <span data-testid="stack-map-open-marker" className={styles["stack-map-open"]}>
                  open
                </span>
              )}
            </>
          );
          return (
            <li
              key={layer.number}
              data-testid="stack-map-row"
              data-current={isCurrent ? "true" : undefined}
              // The one row that is the PR you are looking at — announced the
              // same way the tab strip and the sessions menu announce theirs,
              // rather than leaving the highlight purely visual.
              aria-current={isCurrent ? "true" : undefined}
              className={cx(styles["stack-map-row"], isCurrent && styles["stack-map-row-current"])}
            >
              {isCurrent ? (
                <span className={styles["stack-map-row-inner"]}>{content}</span>
              ) : (
                <button
                  type="button"
                  className={styles["stack-map-row-inner"]}
                  // Titles repeat across a stack ("fix review"), so the
                  // position and branch — the two things that actually tell
                  // two layers apart — ride the accessible name.
                  aria-label={`Open layer ${layer.position}: ${layer.title} (${layer.headRefName})`}
                  onClick={(event) =>
                    onOpen(
                      layerRef(activeRef, layer),
                      layerIdentity(stack, layer, asOf),
                      // A plain click opens AND activates the layer, matching
                      // the click convention everywhere else in purr
                      // (PrBrowser.tsx); Cmd/Ctrl-click backgrounds it instead.
                      !(event.metaKey || event.ctrlKey),
                    )
                  }
                >
                  {content}
                </button>
              )}
              {/* Beside the row, not in it: a row that opens its layer is a button already. */}
              <CopyBranchButton branch={layer.headRefName} />
            </li>
          );
        })}
        {hiddenCount > 0 && (
          <li className={styles["stack-map-more"]}>{`… and ${hiddenCount} more`}</li>
        )}
      </ul>
    </div>
  );
};
