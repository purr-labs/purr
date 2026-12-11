import { prApiPath } from "@purr/api-types";
import type { DefaultError } from "@tanstack/react-query";
import type {
  HighlightSnippetResult,
  HighlightSnippetsBody,
  HighlightSnippetsPayload,
  PrLocated,
} from "@purr/api-types";
import { api, DiscardedResponseError } from "../api.ts";
import { captureAccountFence } from "./clientEpoch.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { highlightSnippetKey, prKey } from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { repoReadPath, type ReadScope } from "../lib/prRef.ts";

export type CachedHighlightSnippet = Exclude<HighlightSnippetResult, { status: "busy" }>;

export type HighlightSnippetsTarget =
  | { kind: "pr"; pr: PrLocated }
  | { kind: "repo"; scope: ReadScope; repoPath: string };

export class SnippetBusyError extends Error {
  constructor() {
    super("Highlight snippet queue busy");
    this.name = "SnippetBusyError";
  }
}

/** Initial attempt + 2 retries = 3 total attempts under persistent `busy`. */
export const SNIPPET_BUSY_RETRIES = 2;
export const snippetBusyRetryDelay = (failures: number): number => 250 * 2 ** failures;

export const highlightSnippetsPath = (target: HighlightSnippetsTarget): string =>
  target.kind === "pr"
    ? `${prApiPath(target.pr)}/highlight/snippets`
    : `${repoReadPath(target.scope, target.repoPath)}/highlight/snippets`;

export const highlightSnippetQuery = (
  target: HighlightSnippetsTarget,
  language: string,
  text: string,
  enabled: boolean = true,
): QueryDef<CachedHighlightSnippet, DefaultError, ReturnType<typeof highlightSnippetKey>> => {
  const path = highlightSnippetsPath(target);
  // The PR whose reset fences the answer; none for a global repo's snippets.
  const fencedPr =
    target.kind === "pr"
      ? prKey(target.pr)
      : target.scope.kind === "pr"
        ? prKey(target.scope.pr)
        : undefined;
  // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- fencedPr names the same PR as `path`, which the key holds
  return defineQuery({
    class: "snapshot",
    account: "local",
    route: "POST highlight/snippets",
    queryKey: highlightSnippetKey(path, language, text),
    enabled,
    retry: (failures: number, error: unknown): boolean =>
      error instanceof SnippetBusyError && failures < SNIPPET_BUSY_RETRIES,
    retryDelay: snippetBusyRetryDelay,
    queryFn: async ({ signal }): Promise<CachedHighlightSnippet> => {
      const current = captureAccountFence(fencedPr);
      const body: HighlightSnippetsBody = {
        snippets: [{ language, text }],
      };
      const init: RequestInit = {
        method: "POST",
        body: JSON.stringify(body),
        signal,
      };
      const batch =
        target.kind === "pr"
          ? await api<HighlightSnippetsPayload>(path, init)
          : await scopedRepoApi<HighlightSnippetsPayload>(
              target.scope,
              target.repoPath,
              "/highlight/snippets",
              init,
            );
      if (!current()) {
        throw new DiscardedResponseError();
      }
      const result = batch.snippets[0] ?? { status: "plain" };
      if (result.status === "busy") {
        throw new SnippetBusyError();
      }
      return result;
    },
  });
};
