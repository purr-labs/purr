// One owner of a panel's find (spec §10). Commands and inputs change a
// working state at once (the immediate clock: revoke, cancel, validate —
// invisible to React); the snapshot and the rows' projection are published at
// once for commands, and through one idle-gated scheduler for everything else.

import { useSyncExternalStore } from "react";
import type { Side } from "@purr/api-types";

import { onNavStart } from "../navTransaction.ts";
import { prKey } from "../queries.ts";
import { useUi } from "../store.ts";
import {
  buildFindIndex,
  firstAtOrAfterRow,
  indexOfCurrent,
  type FindIndex,
  type FindMatch,
} from "./find.ts";
import { appFindEnv } from "./findEnv.ts";
import {
  COMMIT_MAIN_PANEL_ID,
  getFindSurface,
  subscribeFindSurfaces,
  findFilesOf,
  matchExists,
  sameSources,
  type FindSources,
} from "./findSources.ts";

export const FIND_DEBOUNCE_MS = 100;

export type RevealState = "pending" | "applied" | "revoked";

export interface RevealRequest {
  readonly id: number;
  readonly docId: string;
  readonly target: FindMatch;
  readonly state: RevealState;
}

export interface FindSnapshot {
  readonly open: boolean;
  readonly draft: string;
  readonly query: string;
  readonly composing: boolean;
  readonly index: FindIndex;
  readonly sources: FindSources | null;
  readonly notLoaded: number;
  readonly current: FindMatch | null;
  readonly docId: string | null;
  readonly reveal: RevealRequest | null;
  readonly focusSeq: number;
  readonly selectSeq: number;
}

/** What rows read, from `useUi.find[panelId]`. */
export interface FindProjection {
  open: boolean;
  query: string;
  current: { section: string; side: Side; line: number; start: number } | null;
}

export interface FindEnv {
  /** The panel's document identity now (PR, scope, file or folder); null without a PR. */
  docId: () => string | null;
  /** The panel's sources now: no index work. */
  sources: () => FindSources;
  /** The reader's row in `index`'s ordinals (0 without an anchor). */
  anchorRow: (index: FindIndex) => number;
  activePath: () => string | null;
  /** Subscribes to every document and row-source input; `onChange` runs synchronously. */
  watch: (onChange: () => void) => () => void;
  frame: (callback: () => void) => () => void;
  timer: (callback: () => void, ms: number) => () => void;
  isGestureActive: () => boolean;
  onGestureIdle: (callback: () => void) => () => void;
  project: (projection: FindProjection) => void;
  handOff: (prefill: { query: string; path: string | null }) => void;
  tail: { close: () => void; clear: () => void };
  landingDeadlineMs: number;
}

export interface FindController {
  getSnapshot: () => FindSnapshot;
  subscribe: (listener: () => void) => () => void;
  typed: (text: string) => void;
  compositionStart: () => void;
  compositionEnd: (text: string) => void;
  open: (prefill?: string) => void;
  next: () => void;
  prev: () => void;
  close: () => void;
  searchWholeFile: () => void;
  /** A user scroll gesture: revoke a pending reveal (immediate clock only). */
  gesture: () => void;
  /** The reader went elsewhere: no reveal asked for before may move the pane off it. */
  navigated: () => void;
  /** The pane finished restoring `docId`'s place. */
  placeRestored: (docId: string) => void;
  isPending: (id: number, docId: string) => boolean;
  ackReveal: (id: number) => void;
  revokeReveal: (id: number) => void;
  dispose: () => void;
}

const EMPTY_INDEX: FindIndex = { matches: [], capped: false, rowOfKey: () => undefined };

const sameMatch = (
  a: { section: string; side: Side; line: number; start: number },
  b: { section: string; side: Side; line: number; start: number },
): boolean =>
  a.section === b.section && a.side === b.side && a.line === b.line && a.start === b.start;

/** The last match strictly above `row`, wrapping to the last match; -1 with none. */
export const lastAboveRow = (index: FindIndex, row: number): number => {
  const n = index.matches.length;
  if (n === 0) return -1;
  const i = firstAtOrAfterRow(index, row);
  // `firstAtOrAfterRow` wraps to 0 when no match is at or after `row`.
  if (index.matches[i]!.row < row) return n - 1;
  return i === 0 ? n - 1 : i - 1;
};

export const createFindController = (env: FindEnv): FindController => {
  const work = {
    open: false,
    draft: "",
    query: "",
    composing: false,
    index: EMPTY_INDEX,
    sources: null as FindSources | null,
    builtQuery: null as string | null,
    notLoaded: 0,
    current: null as FindMatch | null,
    docId: env.docId(),
    reveal: null as RevealRequest | null,
    focusSeq: 0,
    selectSeq: 0,
  };
  const snapshotOf = (): FindSnapshot => ({
    open: work.open,
    draft: work.draft,
    query: work.query,
    composing: work.composing,
    index: work.index,
    sources: work.sources,
    notLoaded: work.notLoaded,
    current: work.current,
    docId: work.docId,
    reveal: work.reveal,
    focusSeq: work.focusSeq,
    selectSeq: work.selectSeq,
  });
  let snapshot = snapshotOf();
  let projected: FindProjection = { open: false, query: "", current: null };
  const listeners = new Set<() => void>();
  let nextRevealId = 1;
  // The deadline resolved initialization: the next seat takes the first match.
  let seatFirst = false;
  let cancelDebounceTimer: (() => void) | null = null;
  let commitDue = false;
  /** Whether the query being typed reveals its match once it commits. */
  let revealTyped = true;
  let cancelScheduled: (() => void) | null = null;
  let pendingInit: { docId: string; cancel: () => void } | null = null;
  let disposed = false;

  const projectionOf = (): FindProjection => ({
    open: work.open,
    query: work.query,
    current:
      work.open && work.current
        ? {
            section: work.current.section,
            side: work.current.side,
            line: work.current.line,
            start: work.current.start,
          }
        : null,
  });

  const publish = (): void => {
    if (disposed) return;
    const next = projectionOf();
    const unchanged =
      next.open === projected.open &&
      next.query === projected.query &&
      (next.current === null
        ? projected.current === null
        : projected.current !== null && sameMatch(next.current, projected.current));
    if (!unchanged) {
      projected = next;
      env.project(next);
    }
    snapshot = snapshotOf();
    listeners.forEach((listener) => listener());
  };

  /** Publishes the draft alone, against the published snapshot (the input is controlled). */
  const publishDraft = (): void => {
    if (disposed) return;
    snapshot = { ...snapshot, draft: work.draft };
    listeners.forEach((listener) => listener());
  };

  // ---- the immediate clock
  const cancelDebounce = (): void => {
    cancelDebounceTimer?.();
    cancelDebounceTimer = null;
    commitDue = false;
  };
  const revoke = (): void => {
    if (work.reveal?.state === "pending") work.reveal = { ...work.reveal, state: "revoked" };
  };
  const endInit = (): void => {
    pendingInit?.cancel();
    pendingInit = null;
    seatFirst = false;
  };

  // ---- the published clock
  const schedule = (): void => {
    if (disposed || cancelScheduled !== null) return;
    cancelScheduled = env.frame(() => {
      cancelScheduled = null;
      if (env.isGestureActive()) {
        cancelScheduled = env.onGestureIdle(() => {
          cancelScheduled = null;
          schedule();
        });
        return;
      }
      if (commitDue) {
        commit();
        return;
      }
      refresh();
      publish();
    });
  };

  const issue = (): void => {
    revoke();
    if (work.current === null || work.docId === null) return;
    work.reveal = { id: nextRevealId++, docId: work.docId, target: work.current, state: "pending" };
  };

  const seat = (reveal: boolean, pick: "atOrAfter" | "lastAbove" = "atOrAfter"): void => {
    const row = env.anchorRow(work.index);
    const i =
      pick === "atOrAfter" ? firstAtOrAfterRow(work.index, row) : lastAboveRow(work.index, row);
    work.current = i === -1 ? null : work.index.matches[i]!;
    if (reveal) issue();
  };

  /**
   * Brings the index up to date with the sources and the query (a rebuild
   * only when a descriptor or the query changed); keeps `current` where it
   * can. A closed bar indexes nothing until it opens.
   */
  const refresh = (): void => {
    if (!work.open) return;
    const sources = env.sources();
    const same =
      work.sources !== null && work.builtQuery === work.query && sameSources(work.sources, sources);
    if (!same) {
      const { files, notLoaded } = findFilesOf(sources);
      work.index =
        work.query === "" ? EMPTY_INDEX : buildFindIndex(files, sources.view, work.query);
      work.sources = sources;
      work.builtQuery = work.query;
      work.notLoaded = notLoaded;
      if (work.current !== null) {
        const i = indexOfCurrent(work.index, work.current);
        if (i !== -1) work.current = work.index.matches[i]!;
        else {
          const j = firstAtOrAfterRow(work.index, work.current.row);
          work.current = j === -1 ? null : work.index.matches[j]!;
        }
      }
    }
    if (
      work.reveal?.state === "pending" &&
      (work.current === null || !sameMatch(work.current, work.reveal.target))
    ) {
      revoke();
    }
    if (work.query !== "" && work.current === null && pendingInit === null) {
      if (seatFirst) {
        work.current = work.index.matches[0] ?? null;
        if (work.current !== null) seatFirst = false;
      } else seat(false);
    }
  };

  const commit = (): void => {
    cancelDebounce();
    endInit();
    work.query = work.draft;
    refresh();
    seat(revealTyped);
    publish();
  };

  const restartDebounce = (): void => {
    cancelDebounce();
    revealTyped = true;
    if (work.composing) return;
    cancelDebounceTimer = env.timer(() => {
      cancelDebounceTimer = null;
      commitDue = true;
      schedule();
    }, FIND_DEBOUNCE_MS);
  };

  /** Whether the pending reveal's target is still a match in the sources now. */
  const targetHolds = (): boolean =>
    work.reveal !== null && matchExists(env.sources(), work.reveal.target, work.query);

  const onInputs = (): void => {
    if (disposed) return;
    const docId = env.docId();
    if (docId !== work.docId) {
      work.docId = docId;
      revoke();
      endInit();
      work.current = null;
      env.tail.clear();
      if (docId !== null && work.open && work.query !== "") {
        const cancel = env.timer(() => {
          if (pendingInit?.docId !== docId) return;
          pendingInit = null;
          seatFirst = true;
          schedule();
        }, env.landingDeadlineMs);
        pendingInit = { docId, cancel };
      }
      schedule();
      return;
    }
    // Immediate: a pending target that no longer exists is revoked now, so the
    // pane can never land on it before the published reconcile.
    if (work.reveal?.state === "pending" && !targetHolds()) revoke();
    schedule();
  };
  const unwatch = env.watch(onInputs);

  const step = (direction: 1 | -1): void => {
    if (disposed || !work.open || work.composing) return;
    cancelDebounce();
    const pick = direction === 1 ? "atOrAfter" : "lastAbove";
    if (work.draft !== work.query) {
      endInit();
      work.query = work.draft;
      refresh();
      seat(true, pick);
      publish();
      return;
    }
    if (work.query === "") return;
    // Validate first, with any pending initialization still holding `current`
    // empty (so refresh does not seat a match this step would then step past);
    // then the explicit selection consumes the initialization, matches or not.
    refresh();
    endInit();
    const n = work.index.matches.length;
    if (n === 0) {
      publish();
      return;
    }
    const i = indexOfCurrent(work.index, work.current);
    if (i === -1) seat(true, pick);
    else {
      work.current = work.index.matches[(i + direction + n) % n]!;
      issue();
    }
    publish();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    typed: (text) => {
      if (disposed) return;
      work.draft = text;
      restartDebounce();
      publishDraft();
    },
    compositionStart: () => {
      if (disposed) return;
      work.composing = true;
      cancelDebounce();
      publish();
    },
    compositionEnd: (text) => {
      if (disposed) return;
      work.composing = false;
      work.draft = text;
      restartDebounce();
      publish();
    },
    open: (prefill) => {
      if (disposed) return;
      const wasOpen = work.open;
      work.open = true;
      work.focusSeq++;
      work.selectSeq++;
      if (prefill !== undefined) {
        cancelDebounce();
        endInit();
        work.draft = prefill;
        work.query = prefill;
        refresh();
        seat(true);
      } else if (!wasOpen) {
        work.draft = work.query;
        refresh();
      }
      publish();
    },
    next: () => step(1),
    prev: () => step(-1),
    close: () => {
      if (disposed) return;
      cancelDebounce();
      revoke();
      endInit();
      work.draft = work.query;
      work.composing = false;
      if (work.open) env.tail.close();
      work.open = false;
      work.current = null;
      publish();
    },
    searchWholeFile: () => {
      if (disposed) return;
      cancelDebounce();
      revoke();
      env.handOff({ query: work.draft, path: work.current?.section ?? env.activePath() });
      publish();
    },
    gesture: () => {
      if (disposed || work.reveal?.state !== "pending") return;
      revoke();
      schedule();
    },
    navigated: () => {
      if (disposed) return;
      revealTyped = false;
      if (work.reveal?.state !== "pending") return;
      revoke();
      schedule();
    },
    placeRestored: (docId) => {
      if (disposed || pendingInit?.docId !== docId) return;
      endInit();
      schedule();
    },
    isPending: (id, docId) =>
      !disposed &&
      work.reveal?.id === id &&
      work.reveal.state === "pending" &&
      work.reveal.docId === docId &&
      work.docId === docId &&
      targetHolds(),
    ackReveal: (id) => {
      if (work.reveal?.id !== id || work.reveal.state !== "pending") return;
      work.reveal = { ...work.reveal, state: "applied" };
      schedule();
    },
    revokeReveal: (id) => {
      if (work.reveal?.id !== id || work.reveal.state !== "pending") return;
      revoke();
      schedule();
    },
    dispose: () => {
      if (disposed) return;
      cancelDebounce();
      cancelScheduled?.();
      cancelScheduled = null;
      endInit();
      revoke();
      unwatch();
      env.tail.clear();
      disposed = true;
      listeners.clear();
    },
  };
};

// ---- the per-panel registry

const controllers = new Map<string, FindController>();
let watching = false;

/**
 * Disposes controllers whose panel closed, and all of them when the PR changes; tells them of
 * each navigation command, after which no earlier reveal may move a diff. A find's own steps are not
 * commands, nor is the place a pane restores at boot or on a tab switch.
 */
const watchPanels = (): void => {
  if (watching) return;
  watching = true;
  subscribeFindSurfaces(() => {
    if (!controllers.has(COMMIT_MAIN_PANEL_ID) || getFindSurface(COMMIT_MAIN_PANEL_ID)) return;
    // Strict Mode withdraws and reinstalls registrations in the same commit.
    queueMicrotask(() => {
      if (!getFindSurface(COMMIT_MAIN_PANEL_ID)) disposeFindController(COMMIT_MAIN_PANEL_ID);
    });
  });
  onNavStart(() => {
    for (const controller of controllers.values()) controller.navigated();
  });
  let pr = useUi.getState().pr;
  useUi.subscribe((state) => {
    const prChanged = (state.pr ? prKey(state.pr) : null) !== (pr ? prKey(pr) : null);
    pr = state.pr;
    // A copy of the ids: disposing deletes from the map.
    const ids = [...controllers.keys()];
    for (const id of ids) {
      const isCommitBlob =
        state.activeCommit !== null &&
        (state.activeCommit.blob?.id === id || state.commitBlobPanelId === id);
      const gone =
        id === COMMIT_MAIN_PANEL_ID
          ? state.activeCommit === null
          : isCommitBlob
            ? false
            : prChanged ||
              (!state.panels.panels.some((panel) => panel.id === id) &&
                !(id === "main" && state.panels.panels.length === 0));
      if (gone) disposeFindController(id);
    }
  });
};

/** `panelId`'s controller, created on first use. */
export const findController = (panelId: string): FindController => {
  watchPanels();
  let controller = controllers.get(panelId);
  if (!controller) {
    controller = createFindController(appFindEnv(panelId));
    controllers.set(panelId, controller);
  }
  return controller;
};

/** `panelId`'s controller if it exists (signals that must not create one). */
export const peekFindController = (panelId: string): FindController | undefined =>
  controllers.get(panelId);

export const disposeFindController = (panelId: string): void => {
  const controller = controllers.get(panelId);
  controllers.delete(panelId);
  controller?.close();
  controller?.dispose();
};

/** A stable slice of `panelId`'s snapshot (return snapshot fields or primitives). */
export const useFindSelector = <T>(panelId: string, select: (snapshot: FindSnapshot) => T): T => {
  const controller = findController(panelId);
  return useSyncExternalStore(controller.subscribe, () => select(controller.getSnapshot()));
};
