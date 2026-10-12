// Collapsed-file summary counts and height estimation for gated files (spec §4.3).
//
// When diffs are collapsed behind a "Large diffs are not rendered by default"
// or "Generated file" gate, CI check annotations and dependency insights relevant
// to that file are summarized under the gate. This module precomputes the
// counts in a single pass across the review scope and calculates the reserved
// placeholder height.

import type {
  AnnotationEvidencePayload,
  DependencyChangeItem,
  DependencyInsightPayload,
  SessionPayload,
} from "@purr/api-types";
import { annotationPathInView } from "./threadPlacement.ts";
import { chipSignal } from "./dependencySignal.ts";
import { collapsedSectionHeight } from "./sectionVirtualizer.ts";

/** Summary counts of annotations, dependency change items, and alerts for one file. */
export interface CollapsedCounts {
  annotations: number;
  dependencies: number;
  alerts: number;
}

/** Estimates the height of a gated section, reserving an extra row if a summary is present. */
export const gatedSectionEstimate = (counts?: CollapsedCounts): number => {
  const hasSummary = counts ? counts.annotations > 0 || counts.dependencies > 0 : false;
  return collapsedSectionHeight(hasSummary);
};

/**
 * Computes collapsed file summary counts in one pass over annotations and dependency items.
 */
export const computeCollapsedSummaryCounts = (params: {
  session: SessionPayload | undefined;
  scope: string;
  annotations: readonly AnnotationEvidencePayload[] | undefined;
  dependencyItems: readonly DependencyChangeItem[] | undefined;
  getInsight?: (
    lookup: NonNullable<DependencyChangeItem["lookup"]>,
    previousLookup?: DependencyChangeItem["previousLookup"],
  ) => DependencyInsightPayload | undefined;
}): Map<string, CollapsedCounts> => {
  const map = new Map<string, CollapsedCounts>();
  const getOrCreate = (path: string): CollapsedCounts => {
    let entry = map.get(path);
    if (!entry) {
      entry = { annotations: 0, dependencies: 0, alerts: 0 };
      map.set(path, entry);
    }
    return entry;
  };

  const { session, scope, annotations, dependencyItems, getInsight } = params;

  if (session && annotations && Array.isArray(annotations)) {
    for (const item of annotations) {
      const itemPath = annotationPathInView(item, session, scope);
      if (itemPath) {
        getOrCreate(itemPath).annotations++;
      }
    }
  }

  if (dependencyItems && Array.isArray(dependencyItems)) {
    for (const item of dependencyItems) {
      const counts = getOrCreate(item.path);
      counts.dependencies++;
      if (item.lookup && getInsight) {
        const insight = getInsight(item.lookup, item.previousLookup);
        if (chipSignal(item, insight)?.level === "alert") {
          counts.alerts++;
        }
      }
    }
  }

  return map;
};
