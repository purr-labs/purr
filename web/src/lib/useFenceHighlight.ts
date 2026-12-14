import {
  createElement,
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { escapeHtml } from "@purr/highlight";
import { useQuery } from "@tanstack/react-query";
import { MermaidDiagram } from "../components/MermaidDiagram.tsx";
import type { MarkdownFence } from "../markdown.ts";
import {
  highlightSnippetQuery,
  type HighlightSnippetsTarget,
} from "../queries/highlightSnippets.ts";
import { sanitizeHtml } from "./sanitizeHtml.ts";
import {
  isHighlightableSnippet,
  useHighlightSnippetsTarget,
  useSnippetSettled,
  type UseSnippetHighlightOptions,
} from "./useSnippetHighlight.ts";

export type UseFenceHighlightOptions = UseSnippetHighlightOptions;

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
        element.innerHTML = sanitizeHtml(escapeHtml(text));
      }
    };
  }, [element, verifiedHtml, text]);

  return null;
};

interface MermaidFenceHostProps {
  element: HTMLElement;
  text: string;
  enabled: boolean;
}

/**
 * Mounts a `MermaidDiagram` portal directly before a fenced `<pre>` block and
 * hides the original `<pre>` while in Diagram mode, leaving `pre > code.hl-fence`
 * intact in the DOM so `verifyFenceDom` stays stable across re-renders and
 * toggling Source reveals the original `<pre>` with zero re-parsing.
 */
const MermaidFenceHost = ({ element, text, enabled }: MermaidFenceHostProps): ReactNode => {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [showSource, setShowSource] = useState(false);

  useLayoutEffect(() => {
    const pre = element.parentElement;
    if (!pre || pre.tagName.toLowerCase() !== "pre" || !pre.parentNode) return undefined;
    const container = document.createElement("div");
    container.dataset.mermaidFenceHost = "";
    pre.parentNode.insertBefore(container, pre);
    setHost(container);
    return () => {
      pre.hidden = false;
      container.remove();
      setHost(null);
    };
  }, [element]);

  useLayoutEffect(() => {
    const pre = element.parentElement;
    if (!pre || pre.tagName.toLowerCase() !== "pre") return;
    pre.hidden = !showSource;
  }, [element, showSource]);

  const handleSourceVisibilityChange = useCallback((visible: boolean) => {
    setShowSource(visible);
  }, []);

  if (!host) return null;
  return createPortal(
    createElement(MermaidDiagram, {
      source: text,
      enabled,
      externalSource: true,
      onSourceVisibilityChange: handleSourceVisibilityChange,
    }),
    host,
  );
};

export const useFenceHighlight = (
  containerRef: RefObject<HTMLElement | null>,
  fences: readonly MarkdownFence[],
  html?: { readonly __html: string } | string,
  options?: UseFenceHighlightOptions,
): ReactNode => {
  const target = useHighlightSnippetsTarget(options?.repoPath);
  const enabled = useSnippetSettled(fences, options?.delayMs);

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

  if (elements.length === 0 || elements.length !== fences.length) {
    return null;
  }

  const items: ReactNode[] = [];
  for (let i = 0; i < fences.length; i++) {
    const fence = fences[i]!;
    const element = elements[i]!;
    if (fence.mermaid) {
      items.push(
        createElement(MermaidFenceHost, {
          key: `mermaid:${i}:${fence.text}`,
          element,
          text: fence.text,
          enabled,
        }),
      );
      continue;
    }
    if (!target || !isHighlightableSnippet(fence.language, fence.text)) {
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
  return items.length > 0 ? items : null;
};
