// The right side of the docked search panel, for every mode: a heading over text that scrolls
// on its own, hidden while the panel is too narrow for two columns.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { SearchResultKind } from "@purr/api-types";
import { css, cva } from "styled-system/css";

const previewClass = css({
  display: "flex",
  flexDirection: "column",
  flex: "[1.2 1 0]",
  minWidth: "[0]",
  borderLeftWidth: "1px",
  borderLeftStyle: "solid",
  borderLeftColor: "hairline",
  "@container search-panel (width < 720px)": { display: "none" },
});

const previewHeadingRecipe = cva({
  base: {
    flexShrink: "0",
    paddingInline: "4",
    paddingBlockEnd: "2",
    fontSize: "small",
    fontVariantNumeric: "tabular-nums",
    color: "text.muted",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  variants: {
    code: {
      true: { fontFamily: "mono" },
      false: {},
    },
  },
});

const previewBodyRecipe = cva({
  base: { flex: "[1]", minHeight: "[0]", overflowY: "auto", paddingBlockEnd: "4" },
  variants: {
    code: {
      true: { fontFamily: "mono", fontSize: "caption", lineHeight: "[20px]" },
      false: { paddingInline: "4" },
    },
  },
});

const previewRowRecipe = cva({
  base: { display: "flex", alignItems: "stretch" },
  variants: {
    match: {
      none: {},
      add: { background: "add.bg" },
      del: { background: "del.bg" },
      context: { background: "bg.sunken" },
      repo: { background: "bg.sunken" },
    },
  },
});

const previewNumberClass = css({
  flexShrink: "0",
  minWidth: "[4em]",
  paddingInlineEnd: "3",
  textAlign: "right",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
  userSelect: "none",
});

/** Wrapped, so the match is in view however far along its line it is. */
const previewTextClass = css({
  flex: "[1]",
  minWidth: "[0]",
  paddingInlineEnd: "3",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
});

/** Whether the element has a size: a container query hides it in a narrow panel. */
export const useShown = (): [RefObject<HTMLElement | null>, boolean] => {
  const ref = useRef<HTMLElement | null>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (element === null) return undefined;
    // Setting the same value commits nothing, so a resize only renders when this flips.
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(-1);
      if (entry) setShown(entry.contentRect.width > 0);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, shown];
};

/** Scrolls `scroller`, and nothing around it, so that `target` is in its middle. */
export const centreIn = (scroller: Element, target: Element | Range): void => {
  const view = scroller.getBoundingClientRect();
  const box = target.getBoundingClientRect();
  scroller.scrollTop += box.top - view.top - (view.height - box.height) / 2;
};

export const PreviewPane = ({
  paneRef,
  scrollRef,
  heading,
  label,
  code = false,
  children,
}: {
  /** From `useShown`: render the contents only while it says shown. */
  paneRef: RefObject<HTMLElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  heading: ReactNode;
  /** Names the scrolled text. */
  label: string;
  /** Shows source lines, under their location. */
  code?: boolean;
  children: ReactNode;
}): ReactNode => (
  <section ref={paneRef} className={previewClass} aria-label="Preview" data-search-preview="">
    <div className={previewHeadingRecipe({ code })}>{heading}</div>
    {/* Focusable, so its keys scroll it and Escape still closes the panel. */}
    <div
      ref={scrollRef}
      className={previewBodyRecipe({ code })}
      tabIndex={0}
      role="group"
      aria-label={label}
      data-preview-scroller=""
    >
      {children}
    </div>
  </section>
);

/** A numbered source line; `match` is how the matched one reads, null for the lines around it. */
export const PreviewLine = ({
  line,
  match,
  children,
}: {
  line: number;
  match: SearchResultKind | null;
  children: ReactNode;
}): ReactNode => (
  <div
    data-preview-line={line}
    data-preview-match={match === null ? undefined : ""}
    className={previewRowRecipe({ match: match ?? "none" })}
  >
    <span className={previewNumberClass}>{line}</span>
    <span className={previewTextClass}>{children}</span>
  </div>
);
