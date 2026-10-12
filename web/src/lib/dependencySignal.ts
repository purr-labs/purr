import type {
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencySignal,
} from "@purr/api-types";
import { relativeTime } from "./time.ts";

export const formatCompactCount = (n: number): string => {
  if (n >= 1_000_000_000) {
    const val = (n / 1_000_000_000).toFixed(1).replace(/\.0$/, "");
    return `${val}B`;
  }
  if (n >= 1_000_000) {
    const val = (n / 1_000_000).toFixed(1).replace(/\.0$/, "");
    return `${val}M`;
  }
  if (n >= 1_000) {
    const val = (n / 1_000).toFixed(1).replace(/\.0$/, "");
    return `${val}K`;
  }
  return String(n);
};

/** Formats an EOL fact's status string. */
export const eolStatusText = (fact: { isEol: boolean; eolDate: string | null }): string => {
  if (!fact.isEol) {
    return fact.eolDate ? `supported until ${fact.eolDate}` : "supported";
  }
  return fact.eolDate ? `end-of-life since ${fact.eolDate}` : "end-of-life date unknown";
};

// dependencySignal.ts — the one presentation rule (spec §3.8)
export const chipSignal = (
  item: DependencyChangeItem,
  insight: DependencyInsightPayload | undefined,
): DependencySignal | null => {
  if (insight) {
    const alertSig = insight.signals.find((s) => s.level === "alert");
    if (alertSig) return alertSig;
  }
  if (item.signals[0]) return item.signals[0];
  if (insight?.signals[0]) return insight.signals[0];
  return null;
};

/** The chip's text: the chosen signal's `text`, else `<version> · <downloads>/wk · <age>`, else null (nothing to show yet). */
export const chipText = (
  item: DependencyChangeItem,
  insight: DependencyInsightPayload | undefined,
  now: number,
): string | null => {
  if (item.lookup === null) {
    const sig = chipSignal(item, insight);
    return sig?.text ?? null;
  }

  if (insight === undefined) {
    return null;
  }

  const sig = chipSignal(item, insight);
  if (sig) return sig.text;

  const parts: string[] = [];
  if (insight.details.kind === "npm") {
    const v = insight.version ?? item.version;
    if (v) parts.push(v);
    if (typeof insight.details.weeklyDownloads === "number") {
      parts.push(`${formatCompactCount(insight.details.weeklyDownloads)}/wk`);
    }
    if (insight.publishedAt) {
      const rel = relativeTime(insight.publishedAt, now);
      if (rel) parts.push(rel);
    }
  } else if (insight.details.kind === "docker") {
    if (insight.publishedAt) {
      const rel = relativeTime(insight.publishedAt, now);
      if (rel) parts.push(`rebuilt ${rel}`);
    }
    parts.push("not scanned");
  }

  return parts.length > 0 ? parts.join(" · ") : null;
};
