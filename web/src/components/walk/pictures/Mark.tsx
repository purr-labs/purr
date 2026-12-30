import { Fragment, type ReactNode, type Ref } from "react";
import type { WalkPlace, WalkWhen } from "@purr/api-types";
import { Check, ThumbsDown, ThumbsUp } from "lucide-react";
import { css, cva } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";
import type { MarkState, PictureMark } from "../../../lib/walkPicture.ts";

/** What the drawings of all kinds of picture share. */
export interface MarksProps {
  stateOf: (mark: PictureMark) => MarkState;
  onOpen: (places: WalkPlace[], mark: PictureMark) => void;
  /** Given the mark the reader is at, while there is one. */
  hereRef?: Ref<HTMLButtonElement> | undefined;
}

/**
 * A mark never changes its size with its state, so nothing around it moves: what a state adds is
 * drawn over its edge. The routes of a flow (walkFlow.ts) count on the sizes here.
 */
const markRecipe = cva({
  base: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    boxSizing: "border-box",
    width: "full",
    height: "full",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "transparent",
    borderRadius: "control",
    paddingBlock: "3.5",
    paddingInline: "4.5",
    font: "[inherit]",
    fontSize: "caption",
    lineHeight: "[16px]",
    textAlign: "start",
    color: "text",
    overflowWrap: "break-word",
  },
  variants: {
    shape: {
      box: { background: "border.muted", textWrap: "balance" },
      centered: { background: "border.muted", textAlign: "center", textWrap: "balance" },
      cell: { background: "transparent", paddingBlock: "1.5" },
      /** The words on an arrow. */
      chip: {
        paddingBlock: "1",
        paddingInline: "3",
        fontSize: "small",
        lineHeight: "[13px]",
        textAlign: "center",
        color: "text.muted",
        background: "transparent",
      },
      dot: {
        paddingBlock: "0",
        paddingInline: "0",
        borderRadius: "full",
        alignItems: "center",
      },
    },
    tone: { good: {}, bad: {}, none: {} },
    opens: {
      true: {
        cursor: "pointer",
        color: "text",
        background: "bg.raised",
        borderColor: "text.muted/60",
        "&:hover": { borderColor: "text", background: "border.muted" },
        "&:focus-visible": {
          outlineWidth: "2px",
          outlineStyle: "solid",
          outlineColor: "accent",
          outlineOffset: "1",
        },
      },
      false: {},
    },
    isOutside: { true: { borderStyle: "dashed" }, false: {} },
    isGone: { true: { color: "text.muted" }, false: {} },
    state: {
      here: {},
      inFile: { borderColor: "accent", boxShadow: "accentRing" },
      done: {},
      none: {},
    },
  },
  compoundVariants: [
    { shape: ["box", "centered"], tone: "good", css: { background: "add.bg" } },
    { shape: ["box", "centered"], tone: "bad", css: { background: "del.bg" } },
    {
      opens: true,
      tone: "good",
      css: {
        background: "add.bg",
        borderColor: "green/60",
        "&:hover": { background: "add.gutter", borderColor: "green" },
      },
    },
    {
      opens: true,
      tone: "bad",
      css: {
        background: "del.bg",
        borderColor: "red/60",
        "&:hover": { background: "del.gutter", borderColor: "red" },
      },
    },
    { opens: true, state: "inFile", css: { borderColor: "accent" } },
    { isOutside: true, state: "inFile", css: { boxShadow: "none" } },
    {
      opens: true,
      state: "here",
      css: {
        background: "accent",
        borderColor: "accent",
        color: "accent.fg",
        "&:hover": { background: "accent", borderColor: "text" },
      },
    },
    // The words stand in the place of the dot.
    {
      shape: "dot",
      opens: true,
      state: "here",
      css: { background: "transparent", borderColor: "transparent", color: "transparent" },
    },
  ],
});

const signRecipe = cva({
  base: { display: "inline-block", verticalAlign: "[-2px]" },
  variants: {
    tone: { good: { color: "green" }, bad: { color: "red" } },
    isHere: { true: { color: "accent.fg" }, false: {} },
  },
});

/** A path may wrap after each of its slashes, where browsers do not agree by themselves. */
const breakable = (text: string): ReactNode =>
  text.split(/(?<=\/)/).map((part, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- parts of one text, never moved
    <Fragment key={index}>
      {index > 0 && <wbr />}
      {part}
    </Fragment>
  ));

/** The sign stays with the word after it. */
const firstWordClass = css({ whiteSpace: "nowrap" });

const noteRecipe = cva({
  base: { display: "block", fontSize: "small", lineHeight: "[13px]", color: "text.muted" },
  variants: { isHere: { true: { color: "accent.fg" }, false: {} } },
});

const hereClass = css({
  position: "absolute",
  top: "-5",
  insetInlineEnd: "0",
  zIndex: "local",
  height: "[14px]",
  paddingInline: "3",
  borderRadius: "full",
  background: "text",
  color: "bg",
  fontSize: "xs",
  fontWeight: "semibold",
  lineHeight: "[14px]",
  whiteSpace: "nowrap",
  pointerEvents: "none",
});

/** On a dot there is nothing to read below it: the words stand in its place. */
const hereOnDotClass = css({
  position: "absolute",
  zIndex: "local",
  height: "[14px]",
  paddingInline: "3",
  borderRadius: "full",
  background: "accent",
  color: "accent.fg",
  fontSize: "xs",
  fontWeight: "semibold",
  lineHeight: "[14px]",
  whiteSpace: "nowrap",
});

const doneClass = css({
  position: "absolute",
  top: "-5",
  insetInlineEnd: "-1",
  zIndex: "local",
  display: "grid",
  placeItems: "center",
  width: "[14px]",
  height: "[14px]",
  borderRadius: "smAlt",
  background: "commentPin.bg",
  color: "commentPin.fg",
  pointerEvents: "none",
});

const dotClass = css({
  width: "[6px]",
  height: "[6px]",
  borderRadius: "full",
  background: "current",
});

const SIGNS = { good: ThumbsUp, bad: ThumbsDown };

export interface MarkProps extends MarksProps {
  mark: PictureMark;
  shape: "box" | "centered" | "cell" | "chip" | "dot";
  /** What is not beside its words on screen, such as its lane; first in what a screen reader says. */
  context?: string | undefined;
  /** Its words, when it has none of its own on screen. */
  name?: string | undefined;
  when?: WalkWhen;
  /** Says before or now in the mark, where no row or strip says it. */
  hasWhen?: boolean;
}

/** One part of a picture: a button when it opens code, else only its words. */
export const Mark = ({
  mark,
  shape,
  context,
  name,
  when = "both",
  hasWhen = false,
  stateOf,
  onOpen,
  hereRef,
}: MarkProps): ReactNode => {
  const { at, text } = mark;
  const tone = "tone" in mark ? mark.tone : undefined;
  const isOld = "isOld" in mark && mark.isOld === true;
  const isOutside = "isOutside" in mark && mark.isOutside === true;
  const state = at ? stateOf(mark) : "none";
  const isHere = state === "here";
  const isGone = when === "before" && hasWhen;
  const Sign = tone && SIGNS[tone];
  const [firstWord = "", rest = ""] = (text ?? "").split(/(?=\s)([^]*)/);

  const before = [context, when === "both" ? null : when].filter(Boolean).join(", ");
  const after = [
    tone,
    isOutside ? "outside the repository, opens the line that uses it" : null,
    isOld ? "changed since" : null,
    { here: "you are here", inFile: "in this file", done: "reviewed", none: null }[state],
  ]
    .filter(Boolean)
    .join(", ");

  const className = markRecipe({
    shape,
    tone: tone ?? "none",
    opens: at !== undefined,
    isOutside,
    isGone,
    state,
  });
  const words = (
    <>
      {hasWhen && when !== "both" && <span className={noteRecipe({ isHere })}>{when}</span>}
      {shape === "dot" ? (
        <span className={dotClass} />
      ) : (
        <span data-words="">
          {tone && Sign ? (
            <>
              <span className={firstWordClass}>
                <Sign size={12} aria-hidden="true" className={signRecipe({ tone, isHere })} />{" "}
                {breakable(firstWord)}
              </span>
              {breakable(rest)}
            </>
          ) : (
            breakable(text ?? "")
          )}
        </span>
      )}
      {isOld && <span className={noteRecipe({ isHere })}>changed since</span>}
    </>
  );

  if (!at) {
    return (
      <div className={className} data-mark="">
        {before !== "" && <span className={visuallyHidden()}>{`${before}: `}</span>}
        {words}
        {after !== "" && <span className={visuallyHidden()}>{`, ${after}`}</span>}
      </div>
    );
  }
  const label = `${before === "" ? "" : `${before}: `}${name ?? text ?? ""}${after === "" ? "" : `, ${after}`}`;
  return (
    <button
      type="button"
      ref={isHere ? hereRef : undefined}
      className={className}
      data-mark=""
      data-state={state}
      aria-label={label}
      aria-current={isHere || undefined}
      title={isOutside ? "Outside the repository. Opens the line that uses it." : name}
      onClick={() => onOpen(at, mark)}
    >
      {words}
      {isHere && (
        <span className={shape === "dot" ? hereOnDotClass : hereClass} data-flag="">
          you are here
        </span>
      )}
      {state === "done" && (
        <span className={doneClass} data-flag="">
          <Check size={11} strokeWidth={3} aria-hidden="true" />
        </span>
      )}
    </button>
  );
};
