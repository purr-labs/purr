import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { markdown } from "../markdown.ts";
import { goToFileLine, openPrFromText } from "../actions.ts";
import {
  resolveCommentLink,
  type CommentLinkContext,
  type CommentLinkTarget,
} from "../lib/commentLinkTarget.ts";
import { PlaceKeeperContext, type PlaceKeeper } from "../lib/placeKeeper.ts";
import { footnoteHrefTarget } from "../lib/sanitizeHtml.ts";
import { toggleTaskLine } from "../lib/taskList.ts";
import { useFenceHighlight } from "../lib/useFenceHighlight.ts";
import { useCommentLinkContext, useCommentRepo, useMentionUrlResolver } from "../queries.ts";
import { useMintedRender } from "../queries/assetUrls.ts";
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
  }
};

/**
 * Sends a click on a GitHub link inside a comment body to the place purr can
 * show it, when there is one.
 *
 * The anchor keeps its real href throughout — this only ever calls
 * `preventDefault` when `resolveCommentLink` returns a target it can honour.
 * Every other case (another host, an unparseable URL, another repository, a
 * revision outside this PR, a file not in the diff, no routed PR at all) simply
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

  if (target.kind === "file") {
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

/**
 * Takes a click on a footnote reference or backlink inside `container` to its
 * target, within this rendered block only. The anchor has no `target`, so left
 * alone the browser would set `location.hash`, which the router reads as a
 * route to no PR and closes the one being read. Never touches the hash or
 * history. Returns whether the click was a footnote link.
 */
const followFootnoteLink = (
  event: React.MouseEvent<HTMLElement>,
  container: HTMLElement | null,
  keeper: PlaceKeeper,
): boolean => {
  if (event.button !== 0 || container === null) return false;
  const anchor = event.target instanceof HTMLElement ? event.target.closest("a") : null;
  if (!anchor || !container.contains(anchor)) return false;
  const id = footnoteHrefTarget(anchor.getAttribute("href") ?? "");
  if (id === null) return false;
  event.preventDefault();
  // Ids contain `:`, so compare rather than build a selector.
  const target = [...container.querySelectorAll("[id]")].find((node) => node.id === id);
  // Through the pane's place keeper, so the move is not a drift the keeper has not seen.
  if (target) keeper.revealInPane(target, { block: "center" });
  return true;
};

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
  containerRef,
  onToggleTask,
  ...rest
}: {
  text: string;
  /** The binding incarnation `text` was read under (`ContentIncarnation`). */
  incarnation: string | null | undefined;
  containerRef: MentionHovercards["containerRef"];
  /** Saves `text` with one task ticked or unticked; answers whether it saved. */
  onToggleTask?: ((next: string) => Promise<boolean>) | undefined;
} & Omit<ComponentPropsWithoutRef<"div">, "ref" | "dangerouslySetInnerHTML">): ReactNode => {
  const resolveMentionUrl = useMentionUrlResolver();
  const repo = useCommentRepo();
  const webUrl = useWebUrl();
  // Per mounted block, so its footnote ids never collide with another block's on the page.
  const footnoteDocId = useId();
  const { rendered, retryImage } = useMintedRender(
    (resolveImageUrl) =>
      markdown(text, resolveMentionUrl, resolveImageUrl, repo, webUrl, footnoteDocId),
    [text, resolveMentionUrl, repo, webUrl, footnoteDocId],
    incarnation,
  );
  const retryImageRef = useRef(retryImage);
  retryImageRef.current = retryImage;
  const html = useMemo(() => ({ __html: rendered.html }), [rendered.html]);
  const localRef = useRef<HTMLDivElement | null>(null);
  const fenceHighlighters = useFenceHighlight(localRef, rendered.fences, html);

  useEffect(() => {
    const el = localRef.current;
    if (!el) return undefined;
    const handleError = (e: Event): void => {
      const target = e.target;
      if (target instanceof HTMLImageElement && target.classList.contains("comment-image")) {
        // A minted image is asked for once more before it shows as failed.
        if (retryImageRef.current(target.getAttribute("src") ?? "")) return;
        if (!target.dataset.hasError) {
          target.dataset.hasError = "true";
          const altText = target.alt ? ` "${target.alt}"` : "";
          const errorBox = document.createElement("div");
          errorBox.className = "comment-image-error-box";
          // A DOM attribute reads back decoded, so `alt` must only ever reach
          // the DOM as text. The warning icon is the box's own `::before`
          // (conversation.css) — this box is built outside React.
          const message = document.createElement("span");
          message.textContent = `Failed to load image${altText}`;
          errorBox.append(message);
          target.parentNode?.insertBefore(errorBox, target.nextSibling);
          target.style.display = "none";
        }
      }
    };
    el.addEventListener("error", handleError, true);
    return () => el.removeEventListener("error", handleError, true);
  }, []);

  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      localRef.current = node;
      if (containerRef) containerRef(node);
    },
    [containerRef],
  );

  const keeper = useContext(PlaceKeeperContext);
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
      if (followFootnoteLink(event, localRef.current, keeper)) return;
      handleCommentLinkClick(event, linkContext);
      handleMarkdownImageClick(event);
    },
    [linkContext, keeper],
  );

  return (
    <>
      <div ref={setRefs} dangerouslySetInnerHTML={html} onClick={onClick} {...rest} />
      {fenceHighlighters}
    </>
  );
};
