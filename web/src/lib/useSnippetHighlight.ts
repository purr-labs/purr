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

export interface UseSnippetHighlightOptions {
  delayMs?: number;
  repo?: { owner: string; repo: string };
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

export const useHighlightSnippetsTarget = (repo?: {
  owner: string;
  repo: string;
}): HighlightSnippetsTarget | null => {
  const pr = useUi((state) => (state.routeSettled ? state.pr : null));
  const activeCommit = useUi((state) => state.activeCommit);
  const commentRepo = useCommentRepo();

  return useMemo((): HighlightSnippetsTarget | null => {
    if (
      pr !== null &&
      pr.number > 0 &&
      (activeCommit === null ||
        (activeCommit.owner === pr.owner && activeCommit.repo === pr.repo)) &&
      (!repo || (repo.owner === pr.owner && repo.repo === pr.repo))
    ) {
      return { kind: "pr", pr };
    }
    const owner = repo?.owner ?? activeCommit?.owner ?? commentRepo?.owner ?? pr?.owner;
    const repoName = repo?.repo ?? activeCommit?.repo ?? commentRepo?.repo ?? pr?.repo;
    if (owner && repoName) {
      return { kind: "repo", owner, repo: repoName };
    }
    return null;
  }, [pr, activeCommit, repo, commentRepo?.owner, commentRepo?.repo]);
};

export const useSnippetHighlight = (
  language: string | null,
  text: string,
  options?: UseSnippetHighlightOptions,
): readonly string[] | null => {
  const target = useHighlightSnippetsTarget(options?.repo);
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
