import {
  startTransition,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ArtifactVersionRef } from "@purr/api-types";

/**
 * The version the reader shows for `current` (the version the row names now) of the artifact
 * `key`: `current` itself, except while a swap to it is pending, when it is the version shown
 * before. Here rather than in the reader's keyed body so the switcher's bar, which outlives an
 * artifact switch, takes its title from the same commit as the content.
 */
export const useShownVersion = (key: string, current: ArtifactVersionRef): ArtifactVersionRef => {
  // The version the row names now (`current`), and the one the reader shows (`shown`).
  //
  // Why an effect plus a transition (AGENTS.md §7's written reason): spec §7 keeps artifacts off
  // the diff's critical path. Measured on `artifacts-commit-stepping`, swapping the version in the
  // step's own commit cost the diff ~22-27 ms per warm step against the control, and so did
  // `useDeferredValue` alone: React renders every deferred value of one update in one pass, so the
  // reader's swap committed together with DiffPane's deferred rows (its own `useDeferredValue`).
  // The effect below runs after that combined commit; the transition it starts there is a new
  // update, rendered in a pass of its own (A/B: within noise of the control). Until then the old
  // version stays up, marked stale. On a cold step the content (and the scope list) is also not
  // read until the new scope's diffs have answered (`useShownDiffsSettled` in queries/artifacts.ts), so its
  // transfer and render don't land beside the diff's either.
  const deferred = useDeferredValue(current);
  const [state, setState] = useState({ key, shown: current });
  // Another artifact is another document: it shows its version at once, with no swap (as React's
  // "adjusting state when a prop changes" does it, while rendering).
  if (state.key !== key) setState({ key, shown: current });
  const shown = state.key === key ? state.shown : current;
  // The version asked for most recently, as of the last commit. A swap still pending when a newer
  // step commits is batched with that step's deferred pass; it must not land there, so it yields.
  const latest = useRef(current.fingerprint);
  useLayoutEffect(() => {
    latest.current = current.fingerprint;
  });
  useEffect(() => {
    const target = deferred;
    startTransition(() =>
      setState((previous) =>
        latest.current === target.fingerprint && previous.shown.fingerprint !== target.fingerprint
          ? { key: previous.key, shown: target }
          : previous,
      ),
    );
    // Keyed on the version's identity: a new list naming the same version changes nothing.
  }, [deferred.fingerprint]);
  // The same version as the row's: the row's own ref, whose relation is the current list's.
  return shown.fingerprint === current.fingerprint ? current : shown;
};
