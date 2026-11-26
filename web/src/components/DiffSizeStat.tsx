import type { ReactNode } from "react";
import { css, cva } from "styled-system/css";

import { Tooltip } from "@/ui";
import { summarizeDiffSize, type DiffSizeTier } from "../lib/diffSize.ts";

const rootRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    flex: "none",
    fontSize: "small",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
    lineHeight: "[1]",
  },
  variants: {
    align: {
      end: {
        width: "full",
        justifyContent: "flex-end",
      },
      inline: {
        justifyContent: "flex-end",
      },
    },
  },
  defaultVariants: {
    align: "inline",
  },
});

const countsClass = css({
  display: "inline-flex",
  alignItems: "baseline",
  gap: "1.5",
  fontFamily: "mono",
});

const addClass = css({
  color: "green",
});

const delClass = css({
  color: "red",
});

const filesClass = css({
  fontFamily: "mono",
  fontSize: "xs",
  color: "text.muted",
});

const tierBadgeRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: "[22px]",
    height: "[16px]",
    paddingInline: "1",
    borderRadius: "sm",
    borderWidth: "1px",
    borderStyle: "solid",
    fontSize: "xs",
    fontWeight: "semibold",
    lineHeight: "[1]",
    letterSpacing: "[0.01em]",
    flex: "none",
  },
  variants: {
    tone: {
      neutral: {
        color: "text.muted",
        background: "control.bg",
        borderColor: "hairline.soft",
      },
      warn: {
        color: "yellow",
        background: "[color-mix(in srgb, {colors.yellow} 12%, transparent)]",
        borderColor: "[color-mix(in srgb, {colors.yellow} 26%, transparent)]",
      },
      danger: {
        color: "red",
        background: "[color-mix(in srgb, {colors.red} 12%, transparent)]",
        borderColor: "[color-mix(in srgb, {colors.red} 26%, transparent)]",
      },
    },
  },
  defaultVariants: {
    tone: "neutral",
  },
});

const tipClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  fontSize: "small",
});

const tipCountsClass = css({
  display: "inline-flex",
  alignItems: "baseline",
  gap: "2",
  fontFamily: "mono",
  fontVariantNumeric: "tabular-nums",
});

const tipMetaClass = css({
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
});

const toneOf = (tier: DiffSizeTier): "neutral" | "warn" | "danger" => {
  if (tier === "XL") return "danger";
  if (tier === "L") return "warn";
  return "neutral";
};

export interface DiffSizeStatProps {
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  /** Render the compact file count (`4f`) beside `+N −M`. */
  showFiles?: boolean;
  /** Wrap in a hover tooltip with exact counts and tier name. Keep `false`
   * inside rows that already have a parent tooltip (e.g. `SessionLedger`). */
  withTooltip?: boolean;
  /** `"end"` fills and right-aligns inside a table cell; `"inline"` sits
   * naturally in a flex row. */
  align?: "end" | "inline";
}

/**
 * Compact tabular diff-size readout (`+N −M`, optional file count, and
 * `XS`/`S`/`M`/`L`/`XL` tier badge) shared by the PR dashboard and session
 * switcher. Renders `null` when diff stats are absent.
 */
export const DiffSizeStat = ({
  additions,
  deletions,
  changedFiles,
  showFiles = true,
  withTooltip = false,
  align = "inline",
}: DiffSizeStatProps): ReactNode => {
  const summary = summarizeDiffSize({ additions, deletions, changedFiles });
  if (!summary) return null;

  const content = (
    <span
      data-diff-size=""
      data-diff-size-tier={summary.tier}
      className={rootRecipe({ align })}
      aria-label={summary.ariaLabel}
    >
      <span className={countsClass} aria-hidden="true">
        <span data-diff-size-plus="" className={addClass}>
          +{summary.compactAdditions}
        </span>
        <span data-diff-size-minus="" className={delClass}>
          −{summary.compactDeletions}
        </span>
      </span>
      {showFiles && summary.changedFiles !== undefined && (
        <span data-diff-size-files="" className={filesClass} aria-hidden="true">
          {summary.changedFiles}f
        </span>
      )}
      <span className={tierBadgeRecipe({ tone: toneOf(summary.tier) })} aria-hidden="true">
        {summary.tier}
      </span>
    </span>
  );

  if (!withTooltip) return content;

  return (
    <Tooltip
      content={
        <span className={tipClass}>
          <span className={tipCountsClass}>
            <span className={addClass}>+{summary.exactAdditions}</span>
            <span className={delClass}>−{summary.exactDeletions}</span>
            {summary.changedFiles !== undefined && (
              <span className={tipMetaClass}>
                · {summary.changedFiles.toLocaleString("en-US")}{" "}
                {summary.changedFiles === 1 ? "file" : "files"}
              </span>
            )}
          </span>
          <span className={tipMetaClass}>
            {summary.tierName} ({summary.exactTotal} {summary.total === 1 ? "line" : "lines"})
          </span>
        </span>
      }
    >
      {content}
    </Tooltip>
  );
};
