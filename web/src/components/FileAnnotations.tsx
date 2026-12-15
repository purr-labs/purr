import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { useQueries } from "@tanstack/react-query";
import type {
  AnnotationEvidencePayload,
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencyScreen,
} from "@purr/api-types";
import { useUi } from "../store.ts";
import {
  dependencyInsightQuery,
  useCheckAnnotations,
  useConsumerSession,
  useDependencyChanges,
  useDependencyScreens,
} from "../queries.ts";
import { annotationPathInView } from "../lib/threadPlacement.ts";
import {
  countFileAnnotations,
  fileAnnotations,
  type FileAnnotation,
  type FileAnnotationCounts,
  type FileAnnotationList,
} from "../lib/fileAnnotations.ts";

const EMPTY_CI: readonly AnnotationEvidencePayload[] = [];
const EMPTY_DEPS: readonly DependencyChangeItem[] = [];

interface FileAnnotationsContextValue {
  annotationsByPath: ReadonlyMap<string, FileAnnotationList>;
  countsByPath: ReadonlyMap<string, FileAnnotationCounts>;
  screenFor: (item: DependencyChangeItem) => DependencyScreen | null;
  ciFor: (path: string) => readonly AnnotationEvidencePayload[];
  ciLoading: boolean;
  dependencyItemsFor: (path: string) => readonly DependencyChangeItem[];
  manifestInsightFor: (item: DependencyChangeItem) => DependencyInsightPayload | undefined;
}

const FileAnnotationsContext = createContext<FileAnnotationsContextValue | null>(null);

const EMPTY_LIST: FileAnnotationList = Object.assign([] as FileAnnotation[], {
  quietCount: 0,
  uncheckedCount: 0,
  pending: false,
});

const EMPTY_COUNTS: FileAnnotationCounts = {
  annotations: 0,
  findings: 0,
  alerts: 0,
  quiet: 0,
  unchecked: 0,
  pending: false,
  hasSummary: false,
};

const EMPTY_INSIGHT_MAP = new Map<string, DependencyInsightPayload>();

export const FileAnnotationsProvider = ({
  scope,
  children,
}: {
  scope: string;
  children: ReactNode;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const session = useConsumerSession(pr);
  const showCiAnnotations = useUi((state) => state.showCiAnnotations);
  const showDependencyInsights = useUi((state) => state.showDependencyInsights);

  const annotationsData = useCheckAnnotations(scope).data;
  const dependencyData = useDependencyChanges(scope).data;
  const depItems = dependencyData?.items;

  // Single useDependencyScreens call for all lockfile items of the view
  const { screenState } = useDependencyScreens(showDependencyInsights ? depItems : undefined);

  // Manifest items of the view
  const manifestItems = useMemo(() => {
    if (!showDependencyInsights || !depItems) return [];
    return depItems.filter((i) => i.origin === "manifest" && i.lookup !== null);
  }, [showDependencyInsights, depItems]);

  /* oxlint-disable @tanstack/query/exhaustive-deps */
  const manifestQueries = useMemo(
    () =>
      pr === null
        ? []
        : manifestItems.map((item) => ({
            ...dependencyInsightQuery(pr, item.lookup!, item.previousLookup),
            enabled: showDependencyInsights,
          })),
    [manifestItems, showDependencyInsights, pr?.locator],
  );
  const combineManifestInsights = useCallback(
    (results: readonly { data: DependencyInsightPayload | undefined }[]) => {
      if (manifestItems.length === 0) return EMPTY_INSIGHT_MAP;
      const map = new Map<string, DependencyInsightPayload>();
      for (let i = 0; i < manifestItems.length; i++) {
        const item = manifestItems[i]!;
        const data = results[i]?.data;
        if (data) {
          map.set(item.id, data);
        }
      }
      return map.size === 0 ? EMPTY_INSIGHT_MAP : map;
    },
    [manifestItems],
  );
  const manifestInsightMap = useQueries({
    queries: manifestQueries,
    combine: combineManifestInsights,
    subscribed: showDependencyInsights && pr !== null && manifestQueries.length > 0,
  });
  /* oxlint-enable @tanstack/query/exhaustive-deps */

  const manifestInsightFor = useCallback(
    (item: DependencyChangeItem) => manifestInsightMap.get(item.id),
    [manifestInsightMap],
  );

  const { annotationsByPath, countsByPath, ciByPath, depsByPath } = useMemo(() => {
    const annByPath = new Map<string, FileAnnotationList>();
    const cntByPath = new Map<string, FileAnnotationCounts>();

    const ciMap = new Map<string, AnnotationEvidencePayload[]>();
    if (showCiAnnotations && annotationsData?.items && session) {
      for (const item of annotationsData.items) {
        const itemPath = annotationPathInView(item, session, scope);
        if (itemPath) {
          let list = ciMap.get(itemPath);
          if (!list) {
            list = [];
            ciMap.set(itemPath, list);
          }
          list.push(item);
        }
      }
    }

    const depsMap = new Map<string, DependencyChangeItem[]>();
    if (showDependencyInsights && depItems) {
      for (const item of depItems) {
        const p = item.path;
        let list = depsMap.get(p);
        if (!list) {
          list = [];
          depsMap.set(p, list);
        }
        list.push(item);
      }
    }

    const paths = new Set<string>([...ciMap.keys(), ...depsMap.keys()]);

    for (const path of paths) {
      const list = fileAnnotations(path, {
        ci: ciMap.get(path),
        dependencies: depsMap.get(path),
        screenState,
        session,
        scope,
        showCi: showCiAnnotations,
        showDeps: showDependencyInsights,
      });
      const counts = countFileAnnotations(list, manifestInsightFor);
      annByPath.set(path, list);
      cntByPath.set(path, counts);
    }

    return {
      annotationsByPath: annByPath,
      countsByPath: cntByPath,
      ciByPath: ciMap,
      depsByPath: depsMap,
    };
  }, [
    showCiAnnotations,
    annotationsData?.items,
    session,
    scope,
    showDependencyInsights,
    depItems,
    screenState,
    manifestInsightFor,
  ]);

  const ciFor = useCallback(
    (path: string): readonly AnnotationEvidencePayload[] => ciByPath.get(path) ?? EMPTY_CI,
    [ciByPath],
  );

  const dependencyItemsFor = useCallback(
    (path: string): readonly DependencyChangeItem[] => depsByPath.get(path) ?? EMPTY_DEPS,
    [depsByPath],
  );

  const screenFor = useCallback(
    (item: DependencyChangeItem): DependencyScreen | null => {
      if (!showDependencyInsights) return null;
      return screenState(item).screen;
    },
    [showDependencyInsights, screenState],
  );

  const ciLoading = Boolean(showCiAnnotations && annotationsData?.loading);

  const contextValue = useMemo(
    () => ({
      annotationsByPath,
      countsByPath,
      screenFor,
      ciFor,
      ciLoading,
      dependencyItemsFor,
      manifestInsightFor,
    }),
    [
      annotationsByPath,
      countsByPath,
      screenFor,
      ciFor,
      ciLoading,
      dependencyItemsFor,
      manifestInsightFor,
    ],
  );

  return (
    <FileAnnotationsContext.Provider value={contextValue}>
      {children}
    </FileAnnotationsContext.Provider>
  );
};

export const useFileAnnotations = (
  path: string,
): { list: FileAnnotationList; counts: FileAnnotationCounts } => {
  const ctx = useContext(FileAnnotationsContext);
  if (!ctx) {
    return { list: EMPTY_LIST, counts: EMPTY_COUNTS };
  }
  return {
    list: ctx.annotationsByPath.get(path) ?? EMPTY_LIST,
    counts: ctx.countsByPath.get(path) ?? EMPTY_COUNTS,
  };
};

const EMPTY_COUNTS_MAP = new Map<string, FileAnnotationCounts>();

export const useFileAnnotationCounts = (): ReadonlyMap<string, FileAnnotationCounts> => {
  const ctx = useContext(FileAnnotationsContext);
  return ctx?.countsByPath ?? EMPTY_COUNTS_MAP;
};

export const useDependencyScreenFor = (item: DependencyChangeItem): DependencyScreen | null => {
  const ctx = useContext(FileAnnotationsContext);
  if (!ctx) return null;
  return ctx.screenFor(item);
};

export const useCiAnnotationsFor = (path: string): readonly AnnotationEvidencePayload[] => {
  const ctx = useContext(FileAnnotationsContext);
  return ctx?.ciFor(path) ?? EMPTY_CI;
};

export const useCiAnnotationsLoading = (): boolean => {
  const ctx = useContext(FileAnnotationsContext);
  return ctx?.ciLoading ?? false;
};

export const useDependencyItemsFor = (path: string): readonly DependencyChangeItem[] => {
  const ctx = useContext(FileAnnotationsContext);
  return ctx?.dependencyItemsFor(path) ?? EMPTY_DEPS;
};

const NO_INSIGHT = (): undefined => undefined;

export const useManifestInsightFor = (): ((
  item: DependencyChangeItem,
) => DependencyInsightPayload | undefined) => {
  const ctx = useContext(FileAnnotationsContext);
  return ctx?.manifestInsightFor ?? NO_INSIGHT;
};
