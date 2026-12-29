import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { markdownBlock, type MarkdownFence, type MarkdownRendered } from "../markdown.ts";
import type { ContentSource } from "@purr/api-types";
import { useFootnoteBlock } from "../lib/useFootnoteBlock.ts";
import { goToFileLine, openPrFromText, viewFileAtCommit } from "../actions.ts";
import {
  resolveCommentLink,
  type CommentLinkContext,
  type CommentLinkTarget,
} from "../lib/commentLinkTarget.ts";
import { toggleTaskLine } from "../lib/taskList.ts";
import { useFenceHighlight } from "../lib/useFenceHighlight.ts";
import { useCommentLinkContext, useCommentRepo, useMentionUrlResolver } from "../queries.ts";
import { useMintedRender } from "../queries/assetUrls.ts";
import { useMarkdownImages } from "./MarkdownImages.tsx";
import { useWebUrl } from "../queries/auth.ts";
import { openLightbox, toast } from "../store.ts";
import type { MentionHovercards } from "./Hovercard.tsx";

/**
 * The navigation half of `handleCommentLinkClick`: takes the in-app target
 * `resolveCommentLink` found and goes there. `background` opens another PR in a
 * background tab (what a modifier click asks for). A `conversation` target has
 * no in-app action, so it does nothing.
 */
export const followCommentLinkTarget = (
  target: CommentLinkTarget,
  options: { background?: boolean } = {},
): void => {
  if (target.kind === "pr") {
    openPrFromText(target.text, { background: options.background ?? false }).catch(
      (error: unknown) => {
        toast(
          `Couldn't open that pull request: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  } else if (target.kind === "file") {
    goToFileLine(target.path, target.line);
  } else if (target.kind === "blob") {
    viewFileAtCommit(target.path, target.rev, target.line);
  }
};

/**
 * Sends a click on a GitHub link inside a comment body to the place purr can
 * show it, when there is one.
 *
 * The anchor keeps its real href throughout — this only ever calls
 * `preventDefault` when `resolveCommentLink` returns a target it can honour.
 * Every other case (another host, an unparseable URL, another repository, a
 * revision outside this PR and its base, no routed PR at all) simply
 * falls through and the browser follows the link, which is why there is no
 * failure path to design for here.
 *
 * A modifier click is left alone entirely: ⌘/Ctrl/shift/middle-click mean
 * "open this elsewhere", and a reader who asks for a new browser tab should get
 * GitHub — except for another PR, where purr has a real background-tab
 * equivalent and uses it.
 */
export const handleCommentLinkClick = (
  event: React.MouseEvent<HTMLElement>,
  context: CommentLinkContext,
): void => {
  if (event.defaultPrevented || event.button !== 0) return;
  const anchor = event.target instanceof HTMLElement ? event.target.closest("a") : null;
  if (!anchor) return;

  const target = resolveCommentLink(anchor.getAttribute("href") ?? "", context);
  if (!target) return;

  const wantsNewTab = event.metaKey || event.ctrlKey || event.shiftKey;

  if (target.kind === "pr") {
    event.preventDefault();
    followCommentLinkTarget(target, { background: wantsNewTab });
    return;
  }

  if (target.kind === "file" || target.kind === "blob") {
    // A modifier click has no in-app "new tab for a file", so let the browser
    // honour what the reader actually asked for.
    if (wantsNewTab) return;
    event.preventDefault();
    followCommentLinkTarget(target);
    return;
  }

  // `conversation` — a link to the PR being read. purr has no action that
  // focuses the conversation, so rather than invent navigation this falls
  // through to GitHub like any other link.
};

export const handleMarkdownImageClick = (e: React.MouseEvent<HTMLElement>): void => {
  const target = e.target instanceof HTMLElement ? e.target : null;
  if (target instanceof HTMLImageElement && target.classList.contains("comment-image")) {
    if (target.closest("a")) return;
    if (target.src) {
      e.preventDefault();
      openLightbox({
        url: target.src,
        alt: target.alt || undefined,
        title: target.title || undefined,
      });
    }
  }
};

const NO_FENCES: readonly MarkdownFence[] = [];

/**
 * The rendered-markdown element itself, split out so its
 * `dangerouslySetInnerHTML` object is memoized on `text`: an inline
 * `{ __html: ... }` literal is a fresh object every render, and React resets
 * `innerHTML` (tearing down and rebuilding every child node) whenever that
 * object's reference changes — even when the string itself is identical.
 * Left inline, that reset would fire on every render `CommentBody` gets for
 * ANY reason (e.g. its own hovercard's open/close state), destroying and
 * recreating every `a.mention-link` anchor underneath and breaking the
 * hover/focus continuity `useMentionHovercards` depends on.
 */
export const RenderedMarkdown = ({
  text,
  incarnation,
  source,
  containerRef,
  onToggleTask,
  labelVideoLinks = false,
  sourceBlocks = false,
  unfinished = false,
  codeLinks,
  withCompare,
  ...rest
}: {
  text: string;
  /** The binding incarnation `text` was read under (`ContentIncarnation`). */
  incarnation: string | null | undefined;
  /** Whether GitHub already has `text` as shown (`ContentSource`). */
  source: ContentSource;
  containerRef?: MentionHovercards["containerRef"] | undefined;
  /** Saves `text` with one task ticked or unticked; answers whether it saved. */
  onToggleTask?: ((next: string) => Promise<boolean>) | undefined;
  /** Word bare user-attachment videos as links (`MarkdownBlockOptions`); artifacts only. */
  labelVideoLinks?: boolean;
  /** Mark each block with its source lines (`MarkdownBlockOptions`); artifacts only. */
  sourceBlocks?: boolean;
  /** `text` is still being written: its links lead nowhere yet, and its code has no colours. */
  unfinished?: boolean;
  /** Where inline code leads, by its text; code with an entry reads and works as a link. */
  codeLinks?: ReadonlyMap<string, () => void> | undefined;
  /**
   * Artifacts only (spec §5.11): look for a Before/After image pair in this render and lay the
   * block out with it. Gets the rendered block (keep it mounted: it owns the image listeners),
   * the pair with the sources this render gave it, `retryImage` for those sources, and whether
   * the images have their final answers.
   */
  withCompare?: CompareLayout | undefined;
} & Omit<ComponentPropsWithoutRef<"div">, "ref" | "dangerouslySetInnerHTML">): ReactNode => {
  const resolveMentionUrl = useMentionUrlResolver();
  const repo = useCommentRepo();
  const webUrl = useWebUrl();
  // Per mounted block, so its footnote ids never collide with another block's on the page.
  const { footnoteDocId, followFootnote } = useFootnoteBlock();
  const recognizeCompare = withCompare !== undefined;
  const minted = useMintedRender(
    (resolveImageUrl) =>
      markdownBlock(text, footnoteDocId, resolveMentionUrl, resolveImageUrl, repo, webUrl, {
        labelVideoLinks,
        recognizeCompare,
        sourceBlocks,
        unfinished,
      }),
    [
      text,
      resolveMentionUrl,
      repo,
      webUrl,
      footnoteDocId,
      labelVideoLinks,
      recognizeCompare,
      sourceBlocks,
      unfinished,
    ],
    incarnation,
    source,
  );
  const { rendered, retryImage, settled } = minted;
  const html = useMemo(() => ({ __html: rendered.html }), [rendered.html]);
  const localRef = useRef<HTMLDivElement | null>(null);
  const fenceHighlighters = useFenceHighlight(
    localRef,
    // Each piece of it would be asked for in full.
    unfinished ? NO_FENCES : rendered.fences,
    html,
  );
  const imageNotices = useMarkdownImages(localRef, html, minted);

  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      localRef.current = node;
      if (containerRef) containerRef(node);
    },
    [containerRef],
  );

  const linkContext = useCommentLinkContext();

  // Marks the anchors purr will actually claim, so a reader can tell before
  // clicking. Done here rather than inside `markdown()` deliberately: whether a
  // link resolves depends on which commits and files this review covers, and
  // threading that into the renderer would make every comment body re-render
  // whenever the session refetches — and would mean widening the sanitizer's
  // class allowlist for a class the sanitizer never needs to see.
  //
  // Re-runs when the rendered HTML changes (React has replaced the nodes) or
  // when the context does (a link that could not resolve during loading may
  // resolve once the session arrives).
  useEffect(() => {
    const el = localRef.current;
    if (!el) return;
    for (const anchor of el.querySelectorAll("a[href]")) {
      const target = resolveCommentLink(anchor.getAttribute("href") ?? "", linkContext);
      // `conversation` is resolvable but deliberately not acted on, so it must
      // not be advertised as in-app either.
      anchor.classList.toggle("in-purr-link", target !== null && target.kind !== "conversation");
    }
  }, [html, linkContext]);

  // Set on the rendered nodes for the reasons above.
  useEffect(() => {
    if (codeLinks === undefined) return;
    for (const code of localRef.current?.querySelectorAll("code") ?? []) {
      const linked = codeLinks.has(code.textContent) && code.closest("pre, a") === null;
      code.classList.toggle("in-purr-link", linked);
      if (linked) {
        code.setAttribute("role", "link");
        code.tabIndex = 0;
      } else {
        code.removeAttribute("role");
        code.removeAttribute("tabindex");
      }
    }
  }, [html, codeLinks]);
  const followCode = (event: React.SyntheticEvent<HTMLDivElement>): boolean => {
    const { target } = event;
    const code = target instanceof HTMLElement ? target.closest('code[role="link"]') : null;
    const follow = codeLinks?.get(code?.textContent ?? "");
    if (code === null || follow === undefined) return false;
    event.preventDefault();
    follow();
    return true;
  };

  // Task checkboxes: enabled only where the text is editable, and all of them disabled while
  // one tick saves, so the next tick starts from the saved text (as GitHub does). The inputs
  // are raw HTML, so this sets `disabled` on them directly rather than re-rendering the body.
  const [taskSaving, setTaskSaving] = useState(false);
  const taskRef = useRef({ text, onToggleTask });
  taskRef.current = { text, onToggleTask };
  const tasksLive = onToggleTask !== undefined && !taskSaving;
  useLayoutEffect(() => {
    const el = localRef.current;
    if (!el) return;
    for (const box of el.querySelectorAll<HTMLInputElement>("input[data-task-line]")) {
      box.disabled = !tasksLive;
    }
  }, [html, tasksLive]);
  useEffect(() => {
    const el = localRef.current;
    if (!el) return undefined;
    const onChange = (event: Event): void => {
      const box = event.target;
      if (!(box instanceof HTMLInputElement) || !box.hasAttribute("data-task-line")) return;
      const { text: current, onToggleTask: save } = taskRef.current;
      const next = toggleTaskLine(current, Number(box.dataset.taskLine), box.checked);
      if (save === undefined || next === null) {
        box.checked = !box.checked;
        return;
      }
      setTaskSaving(true);
      void save(next)
        .catch(() => false)
        .then((saved) => {
          if (!saved) box.checked = !box.checked;
          setTaskSaving(false);
        });
    };
    el.addEventListener("change", onChange);
    return () => el.removeEventListener("change", onChange);
  }, []);

  const onClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (followFootnote(event, localRef.current)) return;
      handleCommentLinkClick(event, linkContext);
      handleMarkdownImageClick(event);
    },
    [linkContext, followFootnote],
  );

  const block = (
    <>
      <div
        ref={setRefs}
        dangerouslySetInnerHTML={html}
        onClick={(event) => {
          if (!followCode(event)) onClick(event);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") followCode(event);
        }}
        {...rest}
      />
      {fenceHighlighters}
      {imageNotices}
    </>
  );
  return withCompare
    ? withCompare(
        block,
        rendered.compare,
        retryImage,
        rendered.compareFound === true,
        // A pair waiting on the reader's Load has not failed.
        settled && rendered.compareHeld !== true,
      )
    : block;
};

/** Lays a rendered Markdown block out with its Before/After pair (`RenderedMarkdown.withCompare`). */
export type CompareLayout = (
  block: ReactNode,
  compare: MarkdownRendered["compare"],
  retryImage: (src: string) => boolean,
  /** The document holds a pair, `compare` or not (it waits for both images' sources). */
  found: boolean,
  /** Every image has its final answer: a pair still without `compare` is not coming. */
  settled: boolean,
) => ReactNode;
