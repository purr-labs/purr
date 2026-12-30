import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { css, cva } from "styled-system/css";
import { Words } from "@/ui";
import {
  FLOW_SCROLLED,
  FLOW_SIZES,
  flowLayout,
  type FlowLayout,
  type PlacedArrow,
  type Rect,
} from "../../../lib/walkFlow.ts";
import { flowInOrder, type FlowDrawing } from "../../../lib/walkPicture.ts";
import { Mark, type MarksProps } from "./Mark.tsx";

const rootRecipe = cva({
  base: { display: "flex", minWidth: "[min-content]" },
  variants: { isTurned: { true: { flexDirection: "column" }, false: {} } },
});

const namesRecipe = cva({
  base: { flex: "none", background: "bg" },
  variants: {
    isTurned: {
      true: { position: "relative" },
      false: { position: "sticky", left: "0", zIndex: "canvasCard" },
    },
  },
});

const nameRecipe = cva({
  base: {
    position: "absolute",
    display: "flex",
    alignItems: "center",
    background: "bg.sunken",
    fontSize: "caption",
    lineHeight: "[16px]",
    color: "text.muted",
  },
  variants: {
    isTurned: {
      true: {
        insetBlock: "0",
        justifyContent: "center",
        textAlign: "center",
        borderTopLeftRadius: "card",
        borderTopRightRadius: "card",
      },
      false: {
        insetInline: "0",
        paddingInlineStart: "4.5",
        paddingInlineEnd: "2",
        borderTopLeftRadius: "card",
        borderBottomLeftRadius: "card",
      },
    },
  },
});

const canvasClass = css({
  position: "relative",
  flex: "auto",
  listStyle: "none",
  padding: "0",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- a list has margins of its own
  margin: "0",
});

const bandRecipe = cva({
  base: { position: "absolute", background: "bg.sunken" },
  variants: {
    isTurned: {
      true: {
        insetBlock: "0",
        borderBottomLeftRadius: "card",
        borderBottomRightRadius: "card",
      },
      false: {
        insetInline: "0",
        borderTopRightRadius: "card",
        borderBottomRightRadius: "card",
      },
    },
  },
});

const boxClass = css({ position: "absolute", zIndex: "local" });

const drawingClass = css({
  position: "absolute",
  top: "0",
  left: "0",
  overflow: "visible",
  pointerEvents: "none",
});

const arrowRecipe = cva({
  base: {
    "& path[data-line]": {
      stroke: "text.muted/75",
      strokeWidth: "[1.5px]",
      fill: "transparent",
    },
    "& path[data-tip]": {
      stroke: "transparent",
      fill: "text.muted/75",
    },
  },
  variants: {
    opens: {
      true: {
        "&:hover path[data-line], &:focus-within path[data-line]": {
          stroke: "accent",
          strokeWidth: "[2.5px]",
        },
        "&:hover path[data-tip], &:focus-within path[data-tip]": { fill: "accent" },
      },
      false: {},
    },
    isHere: {
      true: {
        "& path[data-line]": { stroke: "accent", strokeWidth: "[2.5px]" },
        "& path[data-tip]": { fill: "accent" },
      },
      false: {},
    },
    /** Between boxes that are gone, so it is too. */
    isGone: { true: { "& path[data-line]": { strokeDasharray: "[4 3]" } }, false: {} },
  },
});

const at = ({ x, y, width, height }: Rect) => ({ left: x, top: y, width, height });

/** The place of a lane, along the side the lanes are beside each other on. */
const laneAt = ({ isTurned }: FlowLayout, { start, size }: FlowLayout["lanes"][number]) =>
  isTurned ? { left: start, width: size } : { top: start, height: size };

/**
 * The layout to draw: the first of all sizes that fits, else one that scrolls. While the pane is
 * dragged this changes only when another one fits, never with each frame.
 */
const useLayoutThatFits = (drawing: FlowDrawing) => {
  const ref = useRef<HTMLDivElement>(null);
  // Each is worked out when it is first asked for: most are never needed.
  const layoutAt = useMemo(() => {
    const layouts: FlowLayout[] = [];
    return (size: number): FlowLayout => (layouts[size] ??= flowLayout(drawing, FLOW_SIZES[size]!));
  }, [drawing]);
  const [size, setSize] = useState(FLOW_SCROLLED);
  const drawn = useRef(size);
  useLayoutEffect(() => {
    const scroller = ref.current?.parentElement;
    if (!scroller) return undefined;
    const fitTo = (room: number): void => {
      const first = FLOW_SIZES.findIndex((_, index) => {
        const { width, names, isTurned } = layoutAt(index);
        return width + (isTurned ? 0 : names) <= room;
      });
      const next = first === -1 ? FLOW_SCROLLED : first;
      if (next === drawn.current) return;
      drawn.current = next;
      setSize(next);
    };
    fitTo(scroller.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) fitTo(entry.contentRect.width);
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [layoutAt]);
  return { ref, layout: layoutAt(size) };
};

export const FlowPicture = ({
  drawing,
  ...marks
}: { drawing: FlowDrawing } & MarksProps): ReactNode => {
  const gaps = useId();
  const { ref, layout } = useLayoutThatFits(drawing);
  const { isTurned } = layout;
  const boxOf = new Map(layout.boxes.map((it) => [it.key, it]));
  const arrowOf = new Map(layout.arrows.map((it) => [it.key, it]));
  const textOf = new Map(drawing.boxes.map(({ id, text }) => [id, text]));
  const whenOf = new Map(drawing.boxes.map(({ id, when }) => [id, when]));

  const arrowItem = ({ key, arrow, line, tip, label }: PlacedArrow): ReactNode => {
    const ends = `${textOf.get(arrow.from) ?? ""} to ${textOf.get(arrow.to) ?? ""}`;
    const isGone = whenOf.get(arrow.from) === "before" || whenOf.get(arrow.to) === "before";
    return (
      <li
        key={key}
        className={arrowRecipe({
          opens: arrow.at !== undefined,
          isHere: arrow.at !== undefined && marks.stateOf(arrow) === "here",
          isGone,
        })}
      >
        <svg
          className={drawingClass}
          width={layout.width}
          height={layout.height}
          role={label ? undefined : "img"}
          aria-label={label ? undefined : ends}
          aria-hidden={label ? "true" : undefined}
        >
          <g mask={`url(#${gaps})`}>
            <path d={line} data-line="" />
          </g>
          <path d={tip} data-tip="" />
        </svg>
        {label && (
          <div className={boxClass} style={at(label)} data-label="">
            <Mark
              mark={arrow}
              shape={arrow.text === undefined ? "dot" : "chip"}
              context={arrow.text === undefined ? undefined : ends}
              name={arrow.text === undefined ? ends : undefined}
              {...marks}
            />
          </div>
        )}
      </li>
    );
  };

  return (
    <div ref={ref} className={rootRecipe({ isTurned })}>
      <div
        aria-hidden="true"
        data-stays={isTurned ? undefined : ""}
        className={namesRecipe({ isTurned })}
        style={isTurned ? { height: layout.names } : { width: layout.names }}
      >
        {layout.lanes.map((lane) => (
          <div
            key={lane.start}
            data-name=""
            className={nameRecipe({ isTurned })}
            style={laneAt(layout, lane)}
          >
            <span>
              <Words>{lane.name}</Words>
            </span>
          </div>
        ))}
      </div>
      <ul
        role="list"
        className={canvasClass}
        style={{ minWidth: layout.width, height: layout.height }}
      >
        <li aria-hidden="true">
          {layout.lanes.map((lane) => (
            <div
              key={lane.start}
              className={bandRecipe({ isTurned })}
              style={laneAt(layout, lane)}
            />
          ))}
          {/* The lines have a gap where words stand, whatever is behind them. */}
          <svg className={drawingClass} width={layout.width} height={layout.height}>
            <mask
              id={gaps}
              maskUnits="userSpaceOnUse"
              x={0}
              y={0}
              width={layout.width}
              height={layout.height}
            >
              <rect width={layout.width} height={layout.height} fill="white" />
              {layout.arrows.map(
                ({ key, label }) =>
                  label && (
                    <rect
                      key={key}
                      x={label.x}
                      y={label.y}
                      width={label.width}
                      height={label.height}
                      rx={6}
                      fill="black"
                    />
                  ),
              )}
            </mask>
          </svg>
        </li>
        {flowInOrder(drawing).flatMap(({ key, box, arrows }) => {
          const placed = boxOf.get(key)!;
          return [
            <li key={key} className={boxClass} style={at(placed)}>
              <Mark
                mark={box}
                shape="centered"
                context={drawing.lanes[box.lane]}
                when={box.when === "both" ? undefined : box.when}
                {...marks}
              />
            </li>,
            ...arrows.flatMap((it) => {
              const arrow = arrowOf.get(it.key);
              return arrow ? [arrowItem(arrow)] : [];
            }),
          ];
        })}
      </ul>
    </div>
  );
};
