// The stacked-PRs design's stack map (§3): renders `PrIdentity.stack` as a
// clickable, top-first list, replacing `PrDetailsPopover`'s branch chips
// when a PR is in a stack. Pure presentational component — every "open a
// layer" action goes back out through `onOpen`, so this file never imports
// `actions.ts` or the store.

import type { ReactNode } from "react";
import type { PrIdentity, PrRefPayload, PrStack } from "@purr/api-types";
import { css, cva } from "styled-system/css";

import { Text } from "@/ui";
import { prRefKey } from "../lib/prRef.ts";
import { prStatusChip } from "../lib/prState.ts";
import { layerIdentity, layerRef } from "../lib/stackLayers.ts";
import { CopyBranchButton } from "./CopyBranchButton.tsx";

const stackMapClass = css({
  display: "flex",
  flexDirection: "column",
  // This is itself a flex item of the popover's dd — without this, default
  // min-width: auto pins it to the nowrap content width of its widest
  // descendant, stretching it past the popover regardless of min-width: 0
  // further down the tree.
  minWidth: "[0]",
  gap: "4",
});

const stackMapListClass = css({
  display: "flex",
  flexDirection: "column",
  padding: "0",
  listStyle: "none",
  maxHeight: "[260px]",
  overflowY: "auto",
});

const stackMapRowClass = css({
  display: "flex",
  alignItems: "center",
});

const stackMapRowInnerRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "3",
    width: "full",
    minWidth: "[0]",
    paddingBlock: "2",
    paddingInline: "1",
    background: "transparent",
    border: "none",
    textAlign: "left",
    font: "[inherit]",
    color: "inherit",
    borderRadius: "sm",
  },
  variants: {
    interactive: {
      true: {
        cursor: "pointer",
        "&:hover": {
          background: "control.bg",
        },
      },
      false: {
        cursor: "default",
      },
    },
    current: {
      true: {
        fontWeight: "semibold",
      },
      false: {},
    },
  },
  defaultVariants: {
    interactive: false,
    current: false,
  },
});

const stackMapDotRecipe = cva({
  base: {
    flex: "none",
    width: "[8px]",
    height: "[8px]",
    borderRadius: "full",
    background: "text.muted",
  },
  variants: {
    kind: {
      open: { background: "green" },
      merged: { background: "purple" },
      closed: { background: "red" },
      draft: { background: "text.muted" },
    },
  },
  defaultVariants: {
    kind: "draft",
  },
});

const stackMapPositionClass = css({
  flex: "none",
  width: "[22px]",
  color: "text.muted",
  fontFamily: "mono",
  fontSize: "small",
});

const stackMapTitleClass = css({
  flex: "[1 1 auto]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const stackMapBranchClass = css({
  // Shrinks second, after the title: a hard cap so a long branch name can
  // never crowd the always-visible open marker off the end of the row.
  flex: "none",
  maxWidth: "[40%]",
  color: "text.muted",
  fontFamily: "mono",
  fontSize: "small",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const stackMapOpenClass = css({
  flex: "none",
  fontSize: "xs",
  color: "text.muted",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "sm",
  paddingBlock: "0",
  paddingInline: "2",
});

const stackMapMoreClass = css({
  paddingBlock: "2",
  paddingInline: "1",
  color: "text.muted",
  fontSize: "small",
});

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
    <div className={stackMapClass}>
      <Text as="div" size="caption" tone="muted" weight="medium">
        {`Stack #${stack.number} · ${stack.size} layer${stack.size === 1 ? "" : "s"} · lands on ${stack.baseRefName}`}
      </Text>
      <ul className={stackMapListClass}>
        {layersTopFirst.map((layer) => {
          const isCurrent = layer.number === activeRef.number;
          const key = prRefKey(layerRef(activeRef, layer));
          const isOpen = !isCurrent && openKeys.has(key);
          const chip = prStatusChip(layer.state, layer.isDraft);
          const dotKind =
            chip.kind === "open" ||
            chip.kind === "merged" ||
            chip.kind === "closed" ||
            chip.kind === "draft"
              ? chip.kind
              : "draft";
          const content = (
            <>
              <span className={stackMapDotRecipe({ kind: dotKind })} aria-hidden="true" />
              <span className={stackMapPositionClass}>{layer.position}</span>
              <span data-stack-map-title="" className={stackMapTitleClass}>
                {layer.title}
              </span>
              <span data-stack-map-branch="" className={stackMapBranchClass}>
                {layer.headRefName}
              </span>
              {isOpen && (
                <span data-testid="stack-map-open-marker" className={stackMapOpenClass}>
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
              className={stackMapRowClass}
            >
              {isCurrent ? (
                <span className={stackMapRowInnerRecipe({ interactive: false, current: true })}>
                  {content}
                </span>
              ) : (
                <button
                  type="button"
                  className={stackMapRowInnerRecipe({ interactive: true, current: false })}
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
        {hiddenCount > 0 && <li className={stackMapMoreClass}>{`… and ${hiddenCount} more`}</li>}
      </ul>
    </div>
  );
};
