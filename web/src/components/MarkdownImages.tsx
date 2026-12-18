/**
 * The images of a rendered Markdown block, after the HTML is in the DOM: a notice in place of each
 * held image (its mark's offered key, in `byKey`) offering Load, or Retry when the block's
 * dispositions could not be read,
 * and recovery for an image that fails to load (one re-mint, then a failure box). Shared by every
 * surface that renders Markdown through `useMintedRender`.
 */
import {
  createContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { ImageOff } from "lucide-react";
import { css } from "styled-system/css";
import { Button, Text } from "@/ui";
import { IMAGE_KEY_ATTR, offeredKeyOf } from "../lib/heldImage.ts";
import type { BlockImages, MintedRender } from "../queries/assetUrls.ts";

// Fills its slot (`.comment-image-held`, prose.css): the unresolved image's box, so one line.
const noticeClass = css({
  boxSizing: "border-box",
  display: "flex",
  alignItems: "center",
  gap: "3",
  height: "imagePlaceholderH",
  paddingInline: "4",
  overflow: "hidden",
  background: "bg.sunken",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "md",
  color: "text.muted",
  maxWidth: "full",
});

const iconClass = css({ flex: "none" });

/** Runs `act` for a click inside rendered Markdown, which may sit inside a link. */
const inside =
  (act: () => void) =>
  (event: React.MouseEvent): void => {
    // Never the link's navigation, nor the block's own click handling (lightbox, links).
    event.preventDefault();
    event.stopPropagation();
    act();
  };

/** In place of a held image: the host it would load from, or that it is unavailable. */
export const HeldImageNotice = ({
  host,
  alt,
  onLoad,
  onRetry,
}: {
  /** The host the image loads from; null when its disposition could not be read. */
  host: string | null;
  alt: string;
  onLoad: () => void;
  onRetry: () => void;
}): ReactNode => (
  <span className={noticeClass} data-held-image-notice="">
    <ImageOff size={14} aria-hidden="true" className={iconClass} />
    <Text size="caption" tone="muted">
      {host === null ? "Image unavailable" : `Image from ${host}`}
    </Text>
    {alt !== "" && (
      <Text size="caption" tone="muted" truncate>
        {alt}
      </Text>
    )}
    <Button size="sm" onClick={inside(host === null ? onRetry : onLoad)}>
      {host === null ? "Retry" : "Load"}
    </Button>
  </span>
);

interface HeldSlot {
  readonly slot: HTMLElement;
  readonly key: string;
  readonly host: string | null;
  readonly alt: string;
}

const NO_HELD: readonly HeldSlot[] = [];

/** A failed camo image's failure box: where its Load goes, and the key that Load offers. */
interface FallbackSlot {
  readonly slot: HTMLElement;
  readonly key: string;
}
const NO_FALLBACKS: readonly FallbackSlot[] = [];

/** A block's images, for the parts of it that own their own HTML (the rendered diff's rows). */
export const BlockImagesContext = createContext<BlockImages | null>(null);

/**
 * Marks a block's container: its images are its own. A block rendered inside another's container
 * (a review thread inside the rendered diff) owns its images, and the outer block leaves them be.
 */
const OWNER_ATTR = "data-markdown-images";

/** `img` belongs to the block whose container is the nearest marked one around `container`. */
const ownedBy = (img: Element, container: Element): boolean =>
  img.closest(`[${OWNER_ATTR}]`) === container.closest(`[${OWNER_ATTR}]`);

/**
 * Notices for the held images in `containerRef`'s HTML. `html` is the value whose change means
 * that HTML was replaced (React re-sets it whenever its `{ __html }` object changes, so callers
 * memoize it). The returned portals go anywhere in the caller's tree.
 */
export const useHeldNotices = (
  containerRef: RefObject<HTMLElement | null>,
  html: unknown,
  images: BlockImages | null,
): ReactNode => {
  // A slot right after each held image this block knows (its mark's offered key is in `byKey`),
  // the image hidden while its notice stands in.
  const [held, setHeld] = useState(NO_HELD);
  const byKey = images?.byKey;
  useLayoutEffect(() => {
    const container = containerRef.current;
    const made: { slot: HeldSlot; img: HTMLImageElement }[] = [];
    for (const img of container?.querySelectorAll<HTMLImageElement>(`img[${IMAGE_KEY_ATTR}]`) ??
      []) {
      // The URL its Load offers: the mark's second key.
      const key = offeredKeyOf(img.getAttribute(IMAGE_KEY_ATTR) ?? "");
      const image = key === null ? undefined : byKey?.get(key);
      if (key === null || image === undefined || !ownedBy(img, container!)) continue;
      const slot = document.createElement("span");
      slot.className = "comment-image-held";
      img.after(slot);
      img.hidden = true;
      made.push({ slot: { slot, key, host: image.host, alt: img.alt }, img });
    }
    setHeld(made.length === 0 ? NO_HELD : made.map((m) => m.slot));
    return () => {
      for (const { slot, img } of made) {
        slot.slot.remove();
        img.hidden = false;
      }
    };
  }, [containerRef, html, byKey]);
  if (images === null || held.length === 0) return null;
  return held.map(({ slot, key, host, alt }, at) =>
    createPortal(
      <HeldImageNotice
        host={host}
        alt={alt}
        onLoad={() => images.load(key)}
        onRetry={images.retryDispositions}
      />,
      slot,
      `held:${at}`,
    ),
  );
};

/**
 * Recovery for a block's failed images, owning the images in `containerRef` (all but those of a
 * block nested in it). A failed image is asked for once more, then loads again once before it
 * shows as failed. A re-mint under the same binding answers the same URL (signing is
 * deterministic), so the HTML doesn't change: the image loads again in a new element (an
 * unchanged source asks the browser for nothing). The mark rides on the element and lives as
 * long as this HTML; new HTML (a new binding's sources) starts over.
 */
export const useImageRecovery = (
  containerRef: RefObject<HTMLElement | null>,
  html: unknown,
  minted: Pick<MintedRender<unknown>, "images" | "retryImage">,
): ReactNode => {
  const latest = useRef(minted);
  latest.current = minted;
  const { images } = minted;
  // Before any notice scan of this commit (a component's layout effects run in order).
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    el.setAttribute(OWNER_ATTR, "");
    return () => el.removeAttribute(OWNER_ATTR);
  }, [containerRef, html]);
  const [fallbacks, setFallbacks] = useState<{ html: unknown; slots: readonly FallbackSlot[] }>({
    html,
    slots: NO_FALLBACKS,
  });
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const handleError = (e: Event): void => {
      const target = e.target;
      if (
        !(target instanceof HTMLImageElement) ||
        !target.classList.contains("comment-image") ||
        target.closest(`[${OWNER_ATTR}]`) !== el
      ) {
        return;
      }
      const src = target.getAttribute("src") ?? "";
      if (!target.dataset.reloaded && latest.current.retryImage(src)) {
        const again = target.cloneNode(false);
        if (again instanceof HTMLImageElement) {
          again.dataset.reloaded = "true";
          target.replaceWith(again);
        }
        return;
      }
      if (target.dataset.hasError) return;
      target.dataset.hasError = "true";
      const altText = target.alt ? ` "${target.alt}"` : "";
      const errorBox = document.createElement("div");
      errorBox.className = "comment-image-error-box";
      // A DOM attribute reads back decoded, so `alt` must only ever reach the DOM as text. The
      // warning icon is the box's own `::before` (prose.css): this box is built outside React.
      const message = document.createElement("span");
      message.textContent = `Failed to load image${altText}`;
      errorBox.append(message);
      // An image purr read through camo may be loaded as written instead, on the reader's Load.
      const key = latest.current.images.fallbackOf(src);
      if (key !== null) {
        const slot = document.createElement("span");
        errorBox.append(slot);
        setFallbacks((prior) => ({
          html,
          slots: prior.html === html ? [...prior.slots, { slot, key }] : [{ slot, key }],
        }));
      }
      target.parentNode?.insertBefore(errorBox, target.nextSibling);
      target.style.display = "none";
    };
    el.addEventListener("error", handleError, true);
    return () => el.removeEventListener("error", handleError, true);
  }, [containerRef, html]);
  if (fallbacks.html !== html || fallbacks.slots.length === 0) return null;
  return fallbacks.slots.map(({ slot, key }, at) =>
    createPortal(
      <Button size="sm" onClick={inside(() => images.load(key))}>
        Load
      </Button>,
      slot,
      `fallback:${at}`,
    ),
  );
};

/**
 * One block's images, where its container holds all its HTML: recovery and held notices. The
 * returned node goes right after the container, like `useFenceHighlight`'s.
 */
export const useMarkdownImages = (
  containerRef: RefObject<HTMLElement | null>,
  html: unknown,
  minted: Pick<MintedRender<unknown>, "images" | "retryImage">,
): ReactNode => {
  const recovery = useImageRecovery(containerRef, html, minted);
  const notices = useHeldNotices(containerRef, html, minted.images);
  return recovery === null && notices === null ? null : (
    <>
      {notices}
      {recovery}
    </>
  );
};
