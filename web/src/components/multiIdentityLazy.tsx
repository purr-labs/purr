// Lazy loader, one-time prefetcher, and shared error boundary for the
// multi-identity tab UI (`./multiIdentityUi.tsx`, emitted as an async chunk
// named via `chunkFileNames` in `web/vite.config.ts`).
//
// `React.lazy` caches a rejected `import()` permanently on its wrapper, and an
// uncaught error in `IdentityChip`, `TabIdentityNotice`, `OpenAsChoices`,
// `IdentityWriteQuestion`, Settings' needs-authorising actions or its identity
// label/colour editor would unmount
// the app root (for example when a self-update swaps `web/dist` under a
// running window). `IdentityUiBoundary` wraps every lazy mount: on failure it
// renders the caller's fallback (`null`, or `children` for `OpenAsChoices`),
// shows one toast, settles any waiting write question `false` (discarded,
// never re-routed), and rotates the `React.lazy` wrappers so a later mount
// retries `import("./multiIdentityUi.tsx")`. Only a failed load does that
// (`IdentityUiLoadError`); any other render error propagates as it would
// without the boundary.
import { Component, lazy, Suspense, type LazyExoticComponent, type ReactNode } from "react";

import { setIdentityChoicesPrefetcher } from "../queries/acting.ts";
import { toast } from "../store.ts";

export type MultiIdentityModule = typeof import("./multiIdentityUi.tsx");
export type MultiIdentityImporter = () => Promise<MultiIdentityModule>;

const LOAD_FAILURE_TOAST = "Couldn't load identity controls";

const defaultImporter: MultiIdentityImporter = () => import("./multiIdentityUi.tsx");
let importer: MultiIdentityImporter = defaultImporter;

export interface MultiIdentityLazySet {
  readonly id: number;
  readonly IdentityChipMenu: LazyExoticComponent<MultiIdentityModule["IdentityChipMenu"]>;
  readonly NoticeBanner: LazyExoticComponent<MultiIdentityModule["NoticeBanner"]>;
  readonly OpenAsChoicesInner: LazyExoticComponent<MultiIdentityModule["OpenAsChoicesInner"]>;
  readonly IdentityWriteSheet: LazyExoticComponent<MultiIdentityModule["IdentityWriteSheet"]>;
  readonly IdentityReachActions: LazyExoticComponent<MultiIdentityModule["IdentityReachActions"]>;
  readonly IdentityCustomizeForm: LazyExoticComponent<MultiIdentityModule["IdentityCustomizeForm"]>;
  readonly IdentityTags: LazyExoticComponent<MultiIdentityModule["IdentityTags"]>;
  readonly BrowseIdentityFilter: LazyExoticComponent<MultiIdentityModule["BrowseIdentityFilter"]>;
  readonly BrowseIdentityPrompt: LazyExoticComponent<MultiIdentityModule["BrowseIdentityPrompt"]>;
  readonly BrowseLoadMoreNote: LazyExoticComponent<MultiIdentityModule["BrowseLoadMoreNote"]>;
  readonly BrowseStaleSourcesNotice: LazyExoticComponent<
    MultiIdentityModule["BrowseStaleSourcesNotice"]
  >;
}

let nextSetId = 1;
let inFlight: Promise<MultiIdentityModule> | null = null;
let prefetched = false;

/** A failed `import("./multiIdentityUi.tsx")`: the one error `IdentityUiBoundary` absorbs. */
export class IdentityUiLoadError extends Error {
  constructor(cause: unknown) {
    super("Couldn't load the multi-identity UI", { cause });
    this.name = "IdentityUiLoadError";
  }
}

const loadModule = (): Promise<MultiIdentityModule> => {
  if (inFlight === null) {
    const current = importer().catch((error: unknown) => {
      if (inFlight === current) inFlight = null;
      throw new IdentityUiLoadError(error);
    });
    inFlight = current;
  }
  return inFlight;
};

const createLazySet = (): MultiIdentityLazySet => ({
  id: nextSetId++,
  IdentityChipMenu: lazy(() => loadModule().then((m) => ({ default: m.IdentityChipMenu }))),
  NoticeBanner: lazy(() => loadModule().then((m) => ({ default: m.NoticeBanner }))),
  OpenAsChoicesInner: lazy(() => loadModule().then((m) => ({ default: m.OpenAsChoicesInner }))),
  IdentityWriteSheet: lazy(() => loadModule().then((m) => ({ default: m.IdentityWriteSheet }))),
  IdentityReachActions: lazy(() => loadModule().then((m) => ({ default: m.IdentityReachActions }))),
  IdentityCustomizeForm: lazy(() =>
    loadModule().then((m) => ({ default: m.IdentityCustomizeForm })),
  ),
  IdentityTags: lazy(() => loadModule().then((m) => ({ default: m.IdentityTags }))),
  BrowseIdentityFilter: lazy(() => loadModule().then((m) => ({ default: m.BrowseIdentityFilter }))),
  BrowseIdentityPrompt: lazy(() => loadModule().then((m) => ({ default: m.BrowseIdentityPrompt }))),
  BrowseLoadMoreNote: lazy(() => loadModule().then((m) => ({ default: m.BrowseLoadMoreNote }))),
  BrowseStaleSourcesNotice: lazy(() =>
    loadModule().then((m) => ({ default: m.BrowseStaleSourcesNotice })),
  ),
});

let lazySet: MultiIdentityLazySet = createLazySet();

export const getMultiIdentityLazy = (): MultiIdentityLazySet => lazySet;

/**
 * Starts loading `./multiIdentityUi.tsx` once when an acting answer first
 * carries choices, so the chip and banner do not wait an extra round-trip after
 * mounting. Never called on single-identity sessions (`choices` is empty).
 */
export const prefetchMultiIdentityUi = (): void => {
  if (prefetched) return;
  prefetched = true;
  void loadModule().catch(() => {});
};

setIdentityChoicesPrefetcher(prefetchMultiIdentityUi);

const rotateAfterFailure = (failedSetId: number): void => {
  if (lazySet.id !== failedSetId) return;
  inFlight = null;
  lazySet = createLazySet();
  toast(LOAD_FAILURE_TOAST);
};

export const setMultiIdentityImporterForTests = (next?: MultiIdentityImporter): void => {
  importer = next ?? defaultImporter;
  inFlight = null;
  prefetched = false;
  lazySet = createLazySet();
};

interface IdentityUiBoundaryProps {
  lazyId: number;
  fallback?: ReactNode;
  resetKey?: string;
  onLoadError?: () => void;
  children: ReactNode;
}

interface IdentityUiBoundaryState {
  /** What the subtree threw since the last reset; null while it renders. */
  error: unknown;
  resetKey: string | undefined;
}

export class IdentityUiBoundary extends Component<
  IdentityUiBoundaryProps,
  IdentityUiBoundaryState
> {
  override state: IdentityUiBoundaryState = {
    error: null,
    resetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(error: unknown): Partial<IdentityUiBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(
    props: IdentityUiBoundaryProps,
    state: IdentityUiBoundaryState,
  ): Partial<IdentityUiBoundaryState> | null {
    return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
  }

  override componentDidCatch(error: unknown): void {
    if (!(error instanceof IdentityUiLoadError)) return;
    rotateAfterFailure(this.props.lazyId);
    this.props.onLoadError?.();
  }

  override render(): ReactNode {
    const { error } = this.state;
    // Not a failed load: rethrown, so the nearest boundary above handles it.
    if (error !== null && !(error instanceof IdentityUiLoadError)) throw error;
    const fallback = this.props.fallback ?? null;
    if (error !== null) return fallback;
    return <Suspense fallback={fallback}>{this.props.children}</Suspense>;
  }
}
