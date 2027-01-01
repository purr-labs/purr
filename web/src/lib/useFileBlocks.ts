// A diff side's syntactic blocks, from the server (GET …/blocks). Asked for only after that
// side's highlighting is in, so that blocks never hold it up.
import type {
  BlocksPayload,
  CodeBlock,
  DiffFile,
  DiffResponse,
  HighlightPayload,
} from "@purr/api-types";
import {
  useQuery,
  useQueryClient,
  type NotifyOnChangeProps,
  type QueryState,
  type UseQueryOptions,
} from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { highlightSides, type HighlightSide } from "../queries.ts";
import { blocksDisabledQuery, blocksQuery, repoBlocksQuery } from "../queries/blocks.ts";
import {
  useDeferredArrival,
  useHighlightRoute,
  useSideRoute,
  type BlobHighlightQuery,
  type HighlightRepoRef,
} from "./useBlobHighlight.ts";

/** A side is null until it is settled (`sideBlocks`), and empty when it has no blocks. */
export interface FileBlocks {
  left: readonly CodeBlock[] | null;
  right: readonly CodeBlock[] | null;
}

/** Both sides are settled: only then are opening lines pinned, or room made for them. */
export interface SettledBlocks {
  left: readonly CodeBlock[];
  right: readonly CodeBlock[];
}
export const settledBlocks = ({ left, right }: FileBlocks): SettledBlocks | null =>
  left && right ? { left, right } : null;

const NO_BLOCKS: readonly CodeBlock[] = [];

/** As much of a query as says whether its answer is in. */
type Answer<T> = Pick<QueryState<T | null>, "data" | "status"> | undefined;

/**
 * A side's blocks once there is nothing left to wait for, and null until then. It has none when the
 * server says so, when it can't be asked, and when it has no highlighting, as nothing asks then. An
 * answer for another blob is none yet: the rev moved on before the diff did.
 */
const sideBlocks = (
  { blob }: HighlightSide,
  blocks: Answer<BlocksPayload>,
  highlight: Answer<HighlightPayload>,
): readonly CodeBlock[] | null => {
  if (blocks?.data?.blob === blob) return blocks.data.blocks ?? NO_BLOCKS;
  const isPlain = highlight?.data?.blob === blob && highlight.data.lines === null;
  return isPlain || blocks?.status === "error" || highlight?.status === "error" ? NO_BLOCKS : null;
};

const ANSWER_NOTIFY_PROPS: NotifyOnChangeProps = ["data", "status"];
const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];
const DISABLED_BLOCKS_OPTIONS = {
  ...blocksDisabledQuery(),
  subscribed: false,
  notifyOnChangeProps: NO_NOTIFY_PROPS,
};

type BlobBlocksQuery = ReturnType<typeof blocksQuery> | ReturnType<typeof repoBlocksQuery>;

/** Which query answers a side's blocks where the caller is; null when none can. */
const useBlocksRoute = (): ((
  side: HighlightSide,
  repo?: HighlightRepoRef | null,
) => BlobBlocksQuery | null) => {
  const routeOf = useSideRoute();
  return useCallback(
    (side, repo) => {
      const route = routeOf(side, repo);
      if (!route) return null;
      const { blob, rev, path } = side;
      return route.pr
        ? blocksQuery(route.pr, blob, rev, path)
        : repoBlocksQuery(route.scope, route.repoPath, blob, rev, path);
    },
    [routeOf],
  );
};

const useAnswer = <T>(
  def: BlobBlocksQuery | BlobHighlightQuery | null,
  enabled: boolean,
): Answer<T> => {
  const options = useMemo(
    () =>
      def ? { ...def, enabled, notifyOnChangeProps: ANSWER_NOTIFY_PROPS } : DISABLED_BLOCKS_OPTIONS,
    [def, enabled],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one call for all definitions
  const { data, status } = useQuery(options as unknown as UseQueryOptions<T | null>);
  return def ? { data, status } : undefined;
};

const useSideBlocks = (
  side: HighlightSide | null,
  isHighlighted: boolean,
  repo?: HighlightRepoRef | null,
): readonly CodeBlock[] | null => {
  const blocksFor = useBlocksRoute();
  const highlightFor = useHighlightRoute();
  const defs = useMemo(
    () => side && { blocks: blocksFor(side, repo), highlight: highlightFor(side, repo) },
    [blocksFor, highlightFor, repo?.repoPath, side?.blob, side?.rev, side?.path],
  );
  const blocks = useAnswer<BlocksPayload>(isHighlighted ? (defs?.blocks ?? null) : null, true);
  // The rows ask for it.
  const highlight = useAnswer<HighlightPayload>(defs?.highlight ?? null, false);
  const targetKey = side ? `${side.blob}\0${side.rev}\0${side.path}` : "";
  return useDeferredArrival(targetKey, side && sideBlocks(side, blocks, highlight));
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
  const ofLeft = useSideBlocks(sides?.left ?? null, highlighted.left !== null, repo);
  const ofRight = useSideBlocks(sides?.right ?? null, highlighted.right !== null, repo);
  // A side the file doesn't have is settled.
  const left = sides && !sides.left ? NO_BLOCKS : ofLeft;
  const right = sides && !sides.right ? NO_BLOCKS : ofRight;
  return useMemo(() => ({ left, right }), [left, right]);
};

/** Reads both sides' blocks from the cache, without asking for them or hearing of their arrival. */
export const useCachedFileBlocks = (): ((
  file: Pick<DiffFile, "path" | "oldPath" | "oldBlob" | "newBlob">,
  revs: DiffResponse["revs"],
  repo?: HighlightRepoRef | null,
) => SettledBlocks | null) => {
  const queryClient = useQueryClient();
  const blocksFor = useBlocksRoute();
  const highlightFor = useHighlightRoute();
  return useCallback(
    (file, revs, repo) => {
      const cached = (side: HighlightSide | null): readonly CodeBlock[] | null => {
        if (!side) return NO_BLOCKS;
        const blocks = blocksFor(side, repo);
        const highlight = highlightFor(side, repo);
        return sideBlocks(
          side,
          blocks ? queryClient.getQueryState<BlocksPayload>(blocks.queryKey) : undefined,
          highlight ? queryClient.getQueryState<HighlightPayload>(highlight.queryKey) : undefined,
        );
      };
      const { left, right } = highlightSides(revs, file);
      return settledBlocks({ left: cached(left), right: cached(right) });
    },
    [queryClient, blocksFor, highlightFor],
  );
};
