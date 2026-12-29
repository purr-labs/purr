// A diff side's syntactic blocks, from the server (GET …/blocks). Asked for only after that
// side's highlighting is in, so that blocks never hold it up.
import type { BlocksPayload, CodeBlock, DiffFile, DiffResponse } from "@purr/api-types";
import { useQuery, type NotifyOnChangeProps, type UseQueryOptions } from "@tanstack/react-query";
import { useMemo } from "react";

import { highlightSides, type HighlightSide } from "../queries.ts";
import { blocksDisabledQuery, blocksQuery, repoBlocksQuery } from "../queries/blocks.ts";
import { useDeferredArrival, useSideRoute, type HighlightRepoRef } from "./useBlobHighlight.ts";

export interface FileBlocks {
  left: readonly CodeBlock[] | null;
  right: readonly CodeBlock[] | null;
}

const BLOCKS_NOTIFY_PROPS: NotifyOnChangeProps = ["data"];
const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];
const DISABLED_BLOCKS_OPTIONS = {
  ...blocksDisabledQuery(),
  subscribed: false,
  notifyOnChangeProps: NO_NOTIFY_PROPS,
};

const useSideBlocks = (
  side: HighlightSide | null,
  repo?: HighlightRepoRef | null,
): readonly CodeBlock[] | null => {
  const routeOf = useSideRoute();
  const def = useMemo(() => {
    const route = side && routeOf(side, repo);
    if (!route) return null;
    const { blob, rev, path } = side;
    return route.pr
      ? blocksQuery(route.pr, blob, rev, path)
      : repoBlocksQuery(route.scope, route.repoPath, blob, rev, path);
  }, [routeOf, repo?.repoPath, side?.blob, side?.rev, side?.path]);
  const enabled = def !== null;
  const options = useMemo(
    () => (def ? { ...def, notifyOnChangeProps: BLOCKS_NOTIFY_PROPS } : DISABLED_BLOCKS_OPTIONS),
    [def],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one call for three definitions
  const { data } = useQuery(options as UseQueryOptions<BlocksPayload | null>);
  // An answer for another blob (the rev moved on before the diff did) is not this side's.
  const blocks = enabled && data && data.blob === side?.blob ? data.blocks : null;
  const targetKey = side ? `${side.blob}\0${side.rev}\0${side.path}` : "";
  return useDeferredArrival(targetKey, blocks);
};

/**
 * Both sides' blocks for a rendered file, at the `revs` of the diff response it came from.
 * `enabled`: a feature that uses blocks is on. A side is asked for once its highlighting is in.
 */
export const useFileBlocks = (
  file: DiffFile | null,
  revs: DiffResponse["revs"] | null,
  highlighted: { left: readonly string[] | null; right: readonly string[] | null },
  options: { placeholder: boolean; enabled: boolean; repo?: HighlightRepoRef | null },
): FileBlocks => {
  const { placeholder, enabled, repo } = options;
  const sides = useMemo(
    () => (enabled && !placeholder && file && revs ? highlightSides(revs, file) : null),
    [enabled, placeholder, file, revs],
  );
  const left = useSideBlocks(highlighted.left ? (sides?.left ?? null) : null, repo);
  const right = useSideBlocks(highlighted.right ? (sides?.right ?? null) : null, repo);
  return useMemo(() => ({ left, right }), [left, right]);
};
