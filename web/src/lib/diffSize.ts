/**
 * Diff size presentation and bucketing shared by the PR dashboard (`PrBrowser`)
 * and session switcher (`SessionLedger`).
 */

export interface DiffSizeStats {
  readonly additions?: number;
  readonly deletions?: number;
  readonly changedFiles?: number;
}

export type DiffSizeTier = "XS" | "S" | "M" | "L" | "XL";

export const DIFF_SIZE_TIER_NAMES: Record<DiffSizeTier, string> = {
  XS: "Extra small",
  S: "Small",
  M: "Medium",
  L: "Large",
  XL: "Extra large",
};

const isNonNegativeFinite = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Sums diff stats across a group of PRs (e.g. a stack), or `undefined` when
 * none of the members carry additions/deletions. */
export const sumDiffSizes = (items: readonly DiffSizeStats[]): DiffSizeStats | undefined => {
  let hasLines = false;
  let hasFiles = false;
  let additions = 0;
  let deletions = 0;
  let changedFiles = 0;
  for (const item of items) {
    if (isNonNegativeFinite(item.additions)) {
      additions += item.additions;
      hasLines = true;
    }
    if (isNonNegativeFinite(item.deletions)) {
      deletions += item.deletions;
      hasLines = true;
    }
    if (isNonNegativeFinite(item.changedFiles)) {
      changedFiles += item.changedFiles;
      hasFiles = true;
    }
  }
  if (!hasLines) return undefined;
  return {
    additions,
    deletions,
    ...(hasFiles ? { changedFiles } : {}),
  };
};

/** Total changed lines (`additions + deletions`), or `null` when neither is known. */
export const diffTotal = (stats: DiffSizeStats): number | null => {
  const hasAdd = isNonNegativeFinite(stats.additions);
  const hasDel = isNonNegativeFinite(stats.deletions);
  if (!hasAdd && !hasDel) return null;
  return (hasAdd ? stats.additions : 0) + (hasDel ? stats.deletions : 0);
};

/** Industry-standard PR size bucket from total changed lines. */
export const diffSizeTier = (total: number): DiffSizeTier => {
  if (total < 10) return "XS";
  if (total < 100) return "S";
  if (total < 500) return "M";
  if (total < 1000) return "L";
  return "XL";
};

/** Compact line count for narrow columns (`124`, `4210`, `12.4k`, `120k`). */
export const formatCompactCount = (count: number): string => {
  if (count < 10_000) return String(count);
  if (count < 100_000) {
    const tenths = Math.round(count / 100);
    return tenths % 10 === 0 ? `${tenths / 10}k` : `${(tenths / 10).toFixed(1)}k`;
  }
  return `${Math.round(count / 1000)}k`;
};

const exactNumber = (count: number): string => count.toLocaleString("en-US");

export interface DiffSizeSummary {
  readonly additions: number;
  readonly deletions: number;
  readonly total: number;
  readonly changedFiles: number | undefined;
  readonly tier: DiffSizeTier;
  readonly tierName: string;
  readonly compactAdditions: string;
  readonly compactDeletions: string;
  readonly exactAdditions: string;
  readonly exactDeletions: string;
  readonly exactTotal: string;
  readonly ariaLabel: string;
}

/** Computes all display strings once for a PR's diff size, or `null` when unknown. */
export const summarizeDiffSize = (stats: DiffSizeStats): DiffSizeSummary | null => {
  const total = diffTotal(stats);
  if (total === null) return null;
  const additions = isNonNegativeFinite(stats.additions) ? stats.additions : 0;
  const deletions = isNonNegativeFinite(stats.deletions) ? stats.deletions : 0;
  const changedFiles = isNonNegativeFinite(stats.changedFiles) ? stats.changedFiles : undefined;
  const tier = diffSizeTier(total);
  const tierName = DIFF_SIZE_TIER_NAMES[tier];
  const exactAdditions = exactNumber(additions);
  const exactDeletions = exactNumber(deletions);
  const exactTotal = exactNumber(total);
  const filesPart =
    changedFiles === undefined
      ? ""
      : `, ${exactNumber(changedFiles)} ${changedFiles === 1 ? "file" : "files"}`;
  const ariaLabel = `${exactAdditions} ${additions === 1 ? "addition" : "additions"}, ${exactDeletions} ${deletions === 1 ? "deletion" : "deletions"}${filesPart}, ${tierName} diff`;
  return {
    additions,
    deletions,
    total,
    changedFiles,
    tier,
    tierName,
    compactAdditions: formatCompactCount(additions),
    compactDeletions: formatCompactCount(deletions),
    exactAdditions,
    exactDeletions,
    exactTotal,
    ariaLabel,
  };
};
