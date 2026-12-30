import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { css, cva } from "styled-system/css";
import { FLOW_SIZES, flowLayout, type PlacedArrow, type Rect } from "../../../lib/walkFlow.ts";
import { flowInOrder, type FlowDrawing } from "../../../lib/walkPicture.ts";
import { Mark, type MarksProps } from "./Mark.tsx";

const rootClass = css({ display: "flex", minWidth: "[min-content]" });

const namesClass = css({
  position: "sticky",
  left: "0",
  zIndex: "canvasCard",
  flex: "none",
  background: "bg",
});

const nameClass = css({
  position: "absolute",
  insetInline: "0",
  display: "flex",
  alignItems: "center",
  paddingInlineStart: "4.5",
  paddingInlineEnd: "2",
  borderTopLeftRadius: "card",
  borderBottomLeftRadius: "card",
  background: "bg.sunken",
  fontSize: "caption",
  lineHeight: "[16px]",
  color: "text.muted",
});

const canvasClass = css({
  position: "relative",
  flex: "1",
  listStyle: "none",
  padding: "0",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- a list has margins of its own
  margin: "0",
});

const bandClass = css({
  position: "absolute",
  insetInline: "0",
  borderTopRightRadius: "card",
  borderBottomRightRadius: "card",
  background: "bg.sunken",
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

/**
 * Which size to draw it in: the widest that fits, else the narrowest, which then scrolls. While
 * the pane is dragged this changes only when another size fits, never with each frame.
 */
const useFit = (widths: readonly number[]) => {
  const ref = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(widths.length - 1);
  useLayoutEffect(() => {
    const scroller = ref.current?.parentElement;
    if (!scroller) return undefined;
    const fitTo = (room: number): void => {
      const first = widths.findIndex((width) => width <= room);
      setFit(first === -1 ? widths.length - 1 : first);
    };
    fitTo(scroller.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) fitTo(entry.contentRect.width);
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [widths]);
  return { ref, fit };
};

export const FlowPicture = ({
  drawing,
  ...marks
}: { drawing: FlowDrawing } & MarksProps): ReactNode => {
  const gaps = useId();
  const layouts = useMemo(() => FLOW_SIZES.map((size) => flowLayout(drawing, size)), [drawing]);
  const widths = useMemo(() => layouts.map((it) => it.width + it.namesWidth), [layouts]);
  const { ref, fit } = useFit(widths);
  const layout = layouts[fit]!;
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
    <div ref={ref} className={rootClass}>
      <div aria-hidden="true" className={namesClass} style={{ width: layout.namesWidth }}>
        {layout.lanes.map(({ name, y, height }) => (
          <div key={y} data-name="" className={nameClass} style={{ top: y, height }}>
            {name}
          </div>
        ))}
      </div>
      <ul
        role="list"
        className={canvasClass}
        style={{ minWidth: layout.width, height: layout.height }}
      >
        <li aria-hidden="true">
          {layout.lanes.map(({ y, height }) => (
            <div key={y} className={bandClass} style={{ top: y, height }} />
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
                when={box.when}
                hasWhen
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
