import { useEffect, useMemo, useState } from "react";
import { useQuery, type NotifyOnChangeProps, type UseQueryOptions } from "@tanstack/react-query";
import { MAX_HIGHLIGHT_SNIPPET_CHARS } from "@purr/api-types";
import { useCommentRepo } from "../queries.ts";
import { highlightDisabledQuery } from "../queries/highlight.ts";
import {
  highlightSnippetQuery,
  type CachedHighlightSnippet,
  type HighlightSnippetsTarget,
} from "../queries/highlightSnippets.ts";
import { useUi } from "../store.ts";
import { hasDetails, isPrRepo } from "./prRef.ts";
import { commitTabScope, useReadScope } from "./readScope.tsx";

export interface UseSnippetHighlightOptions {
  delayMs?: number;
  /** The repo snippets are read in (`owner/name`), when not the routed PR's. */
  repoPath?: string;
}

const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];
const SNIPPET_NOTIFY_PROPS: NotifyOnChangeProps = ["data"];
const DISABLED_SNIPPET_OPTIONS = {
  ...highlightDisabledQuery(),
  subscribed: false,
  notifyOnChangeProps: NO_NOTIFY_PROPS,
};

export const isHighlightableSnippet = (
  language: string | null | undefined,
  text: string,
): language is string =>
  typeof language === "string" &&
  language !== "" &&
  text.length > 0 &&
  text.length <= MAX_HIGHLIGHT_SNIPPET_CHARS;

export const useSnippetSettled = (value: unknown, delayMs = 0): boolean => {
  const [settled, setSettled] = useState<unknown>(() => (delayMs > 0 ? null : value));
  useEffect(() => {
    if (delayMs <= 0) return undefined;
    setSettled(null);
    const timer = setTimeout(() => {
      setSettled(value);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return delayMs <= 0 || settled === value;
};

export const useHighlightSnippetsTarget = (repoPath?: string): HighlightSnippetsTarget | null => {
  const ctxScope = useReadScope();
  const pr = useUi((state) => (state.routeSettled ? state.pr : null));
  const activeCommit = useUi((state) => state.activeCommit);
  const commentRepo = useCommentRepo();

  return useMemo((): HighlightSnippetsTarget | null => {
    if (
      activeCommit === null &&
      pr !== null &&
      hasDetails(pr) &&
      pr.number > 0 &&
      (!repoPath || isPrRepo(pr, repoPath))
    ) {
      return { kind: "pr", pr };
    }
    const scope = activeCommit !== null ? commitTabScope(activeCommit) : ctxScope;
    const repo = repoPath ?? activeCommit?.repoPath ?? commentRepo ?? pr?.repoPath;
    return repo ? { kind: "repo", scope, repoPath: repo } : null;
  }, [ctxScope, pr, activeCommit, repoPath, commentRepo]);
};

export const useSnippetHighlight = (
  language: string | null,
  text: string,
  options?: UseSnippetHighlightOptions,
): readonly string[] | null => {
  const target = useHighlightSnippetsTarget(options?.repoPath);
  const settled = useSnippetSettled(text, options?.delayMs);
  const valid = target !== null && isHighlightableSnippet(language, text);
  const enabled = valid && settled;

  const queryOptions = useMemo(() => {
    if (!valid || !target || !language) {
      return DISABLED_SNIPPET_OPTIONS;
    }
    return {
      ...highlightSnippetQuery(target, language, text, enabled),
      notifyOnChangeProps: SNIPPET_NOTIFY_PROPS,
    };
  }, [valid, target, language, text, enabled]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const { data } = useQuery(queryOptions as UseQueryOptions<CachedHighlightSnippet | null>);

  return valid && data?.status === "ok" ? data.lines : null;
};
