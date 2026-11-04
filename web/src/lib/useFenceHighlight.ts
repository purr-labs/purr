import {
  createElement,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { MAX_HIGHLIGHT_SNIPPET_CHARS } from "@purr/api-types";
import type { MarkdownFence } from "../markdown.ts";
import { useCommentRepo } from "../queries.ts";
import {
  highlightSnippetQuery,
  type HighlightSnippetsTarget,
} from "../queries/highlightSnippets.ts";
import { useUi } from "../store.ts";
import { sanitizeHtml } from "./sanitizeHtml.ts";

export interface UseFenceHighlightOptions {
  delayMs?: number;
  repo?: { owner: string; repo: string };
}

const EMPTY_ELEMENTS: readonly HTMLElement[] = [];

const findFenceNodes = (container: HTMLElement | null): HTMLElement[] => {
  if (!container) return [];
  const nodes: HTMLElement[] = [];
  for (const code of container.querySelectorAll("pre > code")) {
    if (code instanceof HTMLElement && code.classList.contains("hl-fence")) {
      nodes.push(code);
    }
  }
  return nodes;
};

const verifyFenceDom = (
  container: HTMLElement | null,
  fences: readonly MarkdownFence[],
): HTMLElement[] | null => {
  if (!container) return null;
  const nodes = findFenceNodes(container);
  if (nodes.length !== fences.length) return null;
  for (let i = 0; i < fences.length; i++) {
    if (nodes[i]!.textContent !== fences[i]!.text) {
      return null;
    }
  }
  return nodes;
};

const sameElements = (a: readonly HTMLElement[], b: readonly HTMLElement[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const buildFenceHtml = (lines: readonly string[], expectedText: string): string | null => {
  const joined = lines.join("\n") + (expectedText.endsWith("\n") ? "\n" : "");
  const clean = sanitizeHtml(joined);
  const probe = document.createElement("code");
  probe.innerHTML = clean;
  if (probe.textContent !== expectedText) {
    return null;
  }
  return clean;
};

interface FenceHighlighterProps {
  element: HTMLElement;
  language: string;
  text: string;
  target: HighlightSnippetsTarget;
  enabled: boolean;
}

const FenceHighlighter = ({
  element,
  language,
  text,
  target,
  enabled,
}: FenceHighlighterProps): null => {
  const { data } = useQuery(highlightSnippetQuery(target, language, text, enabled));

  const verifiedHtml = useMemo(() => {
    if (data?.status !== "ok") return null;
    return buildFenceHtml(data.lines, text);
  }, [data, text]);

  useLayoutEffect(() => {
    if (verifiedHtml === null) return undefined;
    if (!element.isConnected || element.textContent !== text) return undefined;
    element.innerHTML = verifiedHtml;
    return () => {
      if (element.isConnected && element.textContent === text) {
        element.textContent = text;
      }
    };
  }, [element, verifiedHtml, text]);

  return null;
};

export const useFenceHighlight = (
  containerRef: RefObject<HTMLElement | null>,
  fences: readonly MarkdownFence[],
  html?: { readonly __html: string } | string,
  options?: UseFenceHighlightOptions,
): ReactNode => {
  const pr = useUi((state) => (state.routeSettled ? state.pr : null));
  const activeCommit = useUi((state) => state.activeCommit);
  const commentRepo = useCommentRepo();
  const delayMs = options?.delayMs ?? 0;

  const target = useMemo((): HighlightSnippetsTarget | null => {
    if (
      pr !== null &&
      pr.number > 0 &&
      (activeCommit === null ||
        (activeCommit.owner === pr.owner && activeCommit.repo === pr.repo)) &&
      (!options?.repo || (options.repo.owner === pr.owner && options.repo.repo === pr.repo))
    ) {
      return { kind: "pr", pr };
    }
    const owner = options?.repo?.owner ?? activeCommit?.owner ?? commentRepo?.owner ?? pr?.owner;
    const repo = options?.repo?.repo ?? activeCommit?.repo ?? commentRepo?.repo ?? pr?.repo;
    if (owner && repo) {
      return { kind: "repo", owner, repo };
    }
    return null;
  }, [pr, activeCommit, options?.repo, commentRepo?.owner, commentRepo?.repo]);

  const [settledFences, setSettledFences] = useState<readonly MarkdownFence[] | null>(() =>
    delayMs > 0 ? null : fences,
  );
  useEffect(() => {
    if (delayMs <= 0) return undefined;
    setSettledFences(null);
    const timer = setTimeout(() => {
      setSettledFences(fences);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [fences, delayMs]);

  const enabled = delayMs <= 0 || settledFences === fences;

  const [elements, setElements] = useState<readonly HTMLElement[]>(EMPTY_ELEMENTS);

  useLayoutEffect(() => {
    if (fences.length === 0) {
      setElements((prev) => (prev.length === 0 ? prev : EMPTY_ELEMENTS));
      return;
    }
    const nodes = verifyFenceDom(containerRef.current, fences);
    if (!nodes) {
      setElements((prev) => (prev.length === 0 ? prev : EMPTY_ELEMENTS));
      return;
    }
    setElements((prev) => (sameElements(prev, nodes) ? prev : nodes));
  }, [containerRef, fences, html]);

  if (!target || elements.length === 0 || elements.length !== fences.length) {
    return null;
  }

  const items: ReactNode[] = [];
  for (let i = 0; i < fences.length; i++) {
    const fence = fences[i]!;
    const element = elements[i]!;
    if (
      !fence.language ||
      fence.text.length === 0 ||
      fence.text.length > MAX_HIGHLIGHT_SNIPPET_CHARS
    ) {
      continue;
    }
    items.push(
      createElement(FenceHighlighter, {
        key: `${i}:${fence.language}:${fence.text}`,
        element,
        language: fence.language,
        text: fence.text,
        target,
        enabled,
      }),
    );
  }
  return items;
};
