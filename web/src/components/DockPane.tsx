import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { css } from "styled-system/css";

import { holdPanes } from "../lib/paneHolds.ts";
import { usePaneResize } from "../lib/usePaneResize.ts";
import type { PlaceHold } from "../lib/useReaderPlace.ts";

/** What stays of the window above and below a docked pane at its tallest. */
const VIEWPORT_RESERVE = 120;

const paneClass = css({
  position: "relative",
  flexShrink: "0",
  display: "flex",
  flexDirection: "column",
  height: "[var(--dock-height)]",
  minHeight: "[180px]",
  maxHeight: "[calc(100vh - 120px)]",
  background: "bg",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
});

const handleClass = css({
  height: "[5px]",
  flexShrink: "0",
  cursor: "row-resize",
  background: "transparent",
  "&:hover, &:active": {
    background: "[color-mix(in srgb, {colors.accent} 28%, transparent)]",
  },
});

const windowHeight = (): number => window.innerHeight || 900;

export interface DockPaneProps extends Omit<HTMLAttributes<HTMLElement>, "className" | "style"> {
  readonly "aria-label": string;
  readonly resizeLabel: string;
  readonly height: number;
  readonly onHeight: (height: number) => void;
  readonly defaultHeight: number;
  readonly minHeight: number;
  readonly children: ReactNode;
}

/** A pane docked below the diff, resized by its top edge. The diff keeps its place meanwhile. */
export const DockPane = ({
  resizeLabel,
  height,
  onHeight,
  defaultHeight,
  minHeight,
  children,
  ...rest
}: DockPaneProps): ReactNode => {
  const [viewportHeight, setViewportHeight] = useState(windowHeight);
  useEffect(() => {
    const onResize = (): void => setViewportHeight(windowHeight());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const paneRef = useRef<HTMLElement | null>(null);
  const hold = useRef<PlaceHold | null>(null);
  const resize = usePaneResize({
    axis: "row",
    direction: "reverse",
    stored: height,
    persist: (value) => {
      // A release can commit a height no frame has written yet.
      hold.current?.extend();
      onHeight(Math.round(value));
    },
    defaultValue: defaultHeight,
    min: minHeight,
    max: Math.max(minHeight + 40, viewportHeight - VIEWPORT_RESERVE),
    targetRef: paneRef,
    fromPointer: (clientY, rect) => rect.bottom - clientY,
    onStart: () => {
      hold.current = holdPanes();
    },
    onLive: (value) => {
      hold.current?.extend();
      paneRef.current?.style.setProperty("--dock-height", `${Math.round(value)}px`);
    },
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a custom property, which CSSProperties can't name
  const style = { "--dock-height": `${Math.round(resize.value)}px` } as CSSProperties;

  return (
    <section ref={paneRef} className={paneClass} style={style} {...rest}>
      <div
        className={handleClass}
        aria-label={resizeLabel}
        title="Drag to resize (double-click to reset)"
        {...resize.handleProps}
      />
      {children}
    </section>
  );
};
