import type { DefaultError } from "@tanstack/react-query";
import type {
  HighlightSnippetResult,
  HighlightSnippetsBody,
  HighlightSnippetsPayload,
  PrRefPayload,
} from "@purr/api-types";
import { api, DiscardedResponseError, getAccountRevision } from "../api.ts";
import { prPath } from "../lib/prRef.ts";
import { getClientEpoch } from "./clientEpoch.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { highlightSnippetKey } from "./keys.ts";

export type CachedHighlightSnippet = Exclude<HighlightSnippetResult, { status: "busy" }>;

export type HighlightSnippetsTarget =
  | { kind: "pr"; pr: PrRefPayload }
  | { kind: "repo"; owner: string; repo: string };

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
    ? `${prPath(target.pr)}/highlight/snippets`
    : `/api/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/highlight/snippets`;

export const highlightSnippetQuery = (
  target: HighlightSnippetsTarget,
  language: string,
  text: string,
  enabled: boolean = true,
): QueryDef<CachedHighlightSnippet, DefaultError, ReturnType<typeof highlightSnippetKey>> => {
  const path = highlightSnippetsPath(target);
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
      const epoch = getClientEpoch();
      const account = getAccountRevision();
      const body: HighlightSnippetsBody = {
        snippets: [{ language, text }],
      };
      const batch = await api<HighlightSnippetsPayload>(path, {
        method: "POST",
        body: JSON.stringify(body),
        signal,
      });
      if (epoch !== getClientEpoch() || account !== getAccountRevision()) {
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
