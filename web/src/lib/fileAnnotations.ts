import type {
  AnnotationEvidencePayload,
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencyScreen,
  SessionPayload,
} from "@purr/api-types";
import { annotationPathInView } from "./threadPlacement.ts";
import { chipSignal } from "./dependencySignal.ts";
import { collapsedSectionHeight } from "./sectionVirtualizer.ts";

export type FileAnnotation =
  | { kind: "ci"; line: number; label: string; item: AnnotationEvidencePayload }
  | {
      kind: "dependency";
      line: number;
      label: string;
      item: DependencyChangeItem;
      screen: DependencyScreen | null;
    };

export type FileAnnotationList = FileAnnotation[] & {
  quietCount: number;
  uncheckedCount: number;
  pending: boolean;
};

export interface FileAnnotationCounts {
  annotations: number;
  findings: number;
  alerts: number;
  quiet: number;
  unchecked: number;
  pending: boolean;
  hasSummary: boolean;
}

export const collapsedAnnotationLineLabel = (
  entry: AnnotationEvidencePayload,
  scope: string,
  session: SessionPayload | undefined,
): string => {
  const atHead = scope !== "head" && entry.sourceRev === session?.head;
  const range =
    entry.annotation.startLine === entry.annotation.endLine
      ? `Line ${entry.annotation.endLine}`
      : `Lines ${entry.annotation.startLine}–${entry.annotation.endLine}`;
  return atHead ? `${range} at the PR head` : range;
};

/** One lockfile entry's screen: its result, or still loading, or its request failed. */
export interface ScreenState {
  screen: DependencyScreen | null;
  pending: boolean;
  failed: boolean;
}

const UNSCREENED: ScreenState = { screen: null, pending: false, failed: false };

export interface FileAnnotationsParams {
  ci?: readonly AnnotationEvidencePayload[];
  dependencies?: readonly DependencyChangeItem[];
  /** A lockfile entry's screen; a manifest entry carries its own signals. */
  screenState?: (item: DependencyChangeItem) => ScreenState;
  session?: SessionPayload;
  scope: string;
  showCi?: boolean;
  showDeps?: boolean;
}

/**
 * Builds an ordered list of annotations (CI check annotations and dependency findings)
 * for a file, sorted by line. Quiet lockfile findings (with no screen signals) are
 * excluded and counted in `quietCount`.
 */
export const fileAnnotations = (
  path: string,
  params: FileAnnotationsParams,
): FileAnnotationList => {
  const { ci, dependencies, session, scope, showCi = true, showDeps = true } = params;

  const result: FileAnnotation[] = [];
  let quietCount = 0;
  let uncheckedCount = 0;
  let hasPending = false;

  if (showCi && ci && Array.isArray(ci) && session) {
    for (const item of ci) {
      const itemPath = annotationPathInView(item, session, scope);
      if (itemPath === path) {
        const line = item.annotation.startLine ?? item.annotation.endLine ?? 1;
        const label = collapsedAnnotationLineLabel(item, scope, session);
        result.push({ kind: "ci", line, label, item });
      }
    }
  }

  if (showDeps && dependencies && Array.isArray(dependencies)) {
    for (const item of dependencies) {
      if (item.path === path) {
        if (item.origin === "lockfile") {
          const state = params.screenState?.(item) ?? UNSCREENED;
          const screen = state.screen;
          if (state.pending) {
            hasPending = true;
          }
          const hasSignal = Boolean(screen && screen.signals.length > 0);
          if (hasSignal) {
            // A known signal stands even when its refresh failed.
            result.push({
              kind: "dependency",
              line: item.line,
              label: `Line ${item.line}`,
              item,
              screen,
            });
          } else if (state.failed || (screen && screen.unavailable.length > 0)) {
            uncheckedCount++;
          } else if (screen) {
            quietCount++;
          }
        } else {
          result.push({
            kind: "dependency",
            line: item.line,
            label: `Line ${item.line}`,
            item,
            screen: null,
          });
        }
      }
    }
  }

  result.sort((a, b) => a.line - b.line);

  return Object.assign(result, { quietCount, uncheckedCount, pending: hasPending });
};

export const isAlertEntry = (
  entry: FileAnnotation,
  manifestInsightFor?: (item: DependencyChangeItem) => DependencyInsightPayload | undefined,
): boolean => {
  if (entry.kind !== "dependency") return false;
  if (entry.screen?.signals.some((s) => s.level === "alert")) return true;
  if (entry.item.signals.some((s) => s.level === "alert")) return true;
  const insight = manifestInsightFor?.(entry.item);
  if (insight && chipSignal(entry.item, insight)?.level === "alert") return true;
  return false;
};

export const countFileAnnotations = (
  list: FileAnnotationList,
  manifestInsightFor?: (item: DependencyChangeItem) => DependencyInsightPayload | undefined,
): FileAnnotationCounts => {
  let annotations = 0;
  let findings = 0;
  let alerts = 0;

  for (const entry of list) {
    if (entry.kind === "ci") {
      annotations++;
    } else if (entry.kind === "dependency") {
      findings++;
      if (isAlertEntry(entry, manifestInsightFor)) {
        alerts++;
      }
    }
  }

  const quiet = list.quietCount;
  const unchecked = list.uncheckedCount;
  const pending = list.pending;
  const hasSummary = annotations > 0 || findings > 0 || quiet > 0 || unchecked > 0;

  return {
    annotations,
    findings,
    alerts,
    quiet,
    unchecked,
    pending,
    hasSummary,
  };
};

/** Estimates the height of a gated section, reserving an extra row if a summary is present. */
export const gatedSectionEstimate = (counts?: { hasSummary?: boolean }): number =>
  collapsedSectionHeight(counts?.hasSummary ?? false);

/**
 * The one wording for a count of dependency findings, used by the gate bar,
 * the collapsed summary and the "not in this view" block so they never
 * disagree: "1 dependency finding", "3 dependency findings (1 alert)".
 */
export const dependencyFindingsText = (findings: number, alerts = 0): string =>
  `${findings} dependency finding${findings === 1 ? "" : "s"}` +
  (alerts > 0 ? ` (${alerts} alert${alerts === 1 ? "" : "s"})` : "");
