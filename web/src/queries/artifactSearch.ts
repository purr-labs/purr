import {
  useMutation,
  useQueryClient,
  type DefaultError,
  type UseMutationResult,
} from "@tanstack/react-query";
import {
  prApiPath,
  type ArtifactSearchBody,
  type ArtifactSearchPayload,
  type PrLocated,
} from "@purr/api-types";
import type { SearchQuerySpec } from "@purr/search-query";
import { api, captureWriteBinding, DiscardedResponseError, post } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { artifactSearchKey, prKey } from "./keys.ts";
import { useRoutedPr } from "./session.ts";

type Versions = ArtifactSearchBody["versions"];

/**
 * A search of the artifact versions purr holds; it never reaches GitHub. A version's text never
 * changes, so an answer is never read again by itself: that could swap one Load completed
 * (`useLoadArtifacts`) for a poorer one. An incomplete answer is asked again only by the reader:
 * Load for versions not held, `refetch` after a timeout.
 */
export const artifactSearchQuery = (
  ref: PrLocated,
  incarnation: string | null,
  versions: Versions,
  spec: SearchQuerySpec,
): QueryDef<ArtifactSearchPayload, DefaultError, ReturnType<typeof artifactSearchKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    queryKey: artifactSearchKey(ref, incarnation, versions, spec),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: ({ signal }) =>
      api<ArtifactSearchPayload>(`${prApiPath(ref)}/artifacts/search`, {
        method: "POST",
        body: JSON.stringify({ versions, query: spec } satisfies ArtifactSearchBody),
        signal,
      }),
  });

/**
 * What **Load** runs: reads the routed PR's artifact list again and searches it, its answer stored
 * under the search query's own key.
 */
export const useLoadArtifacts = (): UseMutationResult<
  ArtifactSearchPayload,
  Error,
  { versions: Versions; spec: SearchQuerySpec }
> => {
  const client = useQueryClient();
  const pr = useRoutedPr();
  return useMutation({
    // purr's server is on this machine: without a network it answers so, rather than the load
    // waiting for one and then running as whichever tab is open.
    networkMode: "always",
    // All of it in one function, not `onSuccess`: the hook's options follow the tab, and a load
    // belongs to the tab and the binding it started in.
    mutationFn: async ({ versions, spec }) => {
      if (pr === null) throw new Error("no pull request is open");
      const binding = captureWriteBinding(prKey(pr));
      const { queryKey } = artifactSearchQuery(pr, binding.incarnation, versions, spec);
      // A search still running would answer without what this loads.
      await client.cancelQueries({ queryKey, exact: true });
      const answer = await post<ArtifactSearchPayload>(
        `${prApiPath(pr)}/artifacts/load`,
        { versions, query: spec } satisfies ArtifactSearchBody,
        binding,
      );
      if (!binding.current()) {
        throw new DiscardedResponseError("Response discarded: the tab's binding changed");
      }
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, answer);
      return answer;
    },
  });
};
