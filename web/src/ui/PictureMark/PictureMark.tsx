import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Check, ThumbsDown, ThumbsUp } from "lucide-react";
import { css, cva } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";
import { breaksIn, type MarkState } from "../../lib/walkPicture.ts";
import { Words } from "./Words.tsx";

/**
 * A mark never changes its size with its state, so nothing around it moves: what a state adds is
 * drawn over its edge. The routes of a flow (lib/walkFlow.ts) count on the sizes here.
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
      tested: { borderColor: "accent", boxShadow: "accentRing" },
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
    { opens: true, state: ["tested", "inFile"], css: { borderColor: "accent" } },
    { isOutside: true, state: ["tested", "inFile"], css: { boxShadow: "none" } },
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
    // Its dashes would not be seen in the color they are on.
    { isOutside: true, state: "here", css: { borderColor: "accent.fg" } },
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

/** The sign stays with what comes after it. */
const besideSignClass = css({ whiteSpace: "nowrap" });

const noteRecipe = cva({
  base: { display: "block", fontSize: "small", lineHeight: "[13px]", color: "text.muted" },
  variants: {
    when: { before: { color: "red" }, now: { color: "green" }, none: {} },
    isHere: { true: { color: "accent.fg" }, false: {} },
  },
});

const flagRecipe = cva({
  base: {
    position: "absolute",
    zIndex: "local",
    height: "[14px]",
    borderRadius: "full",
    fontSize: "xs",
    fontWeight: "semibold",
    lineHeight: "[14px]",
    whiteSpace: "nowrap",
    pointerEvents: "none",
  },
  variants: {
    at: {
      end: { insetInlineEnd: "0" },
      corner: { insetInlineEnd: "-1" },
      /** Over words that can be narrower than it is, so that it stands out as far on both sides. */
      middle: {
        // oxlint-disable-next-line @pandacss/prefer-token -- the middle, not a space
        left: "[50%]",
        transform: "[translateX(-50%)]",
      },
      /** A dot has nothing to read: the flag stands in its place. */
      dot: {},
    },
    edge: { top: { top: "-5" }, bottom: { bottom: "-5" }, none: {} },
    of: {
      here: { paddingInline: "3", background: "text", color: "bg" },
      done: {
        display: "grid",
        placeItems: "center",
        width: "[14px]",
        borderRadius: "smAlt",
        background: "commentPin.bg",
        color: "commentPin.fg",
      },
    },
  },
  compoundVariants: [{ at: "dot", of: "here", css: { background: "accent", color: "accent.fg" } }],
});

const dotClass = css({
  width: "[6px]",
  height: "[6px]",
  borderRadius: "full",
  background: "current",
});

const SIGNS = { good: ThumbsUp, bad: ThumbsDown };

/** How a part of a picture looks. Its place and size are those of what it stands in. */
export interface PictureMarkLook {
  /** `cell` stands in a table, `chip` and `dot` on an arrow, a dot without words. */
  shape: "box" | "centered" | "cell" | "chip" | "dot";
  text: string;
  tone?: "good" | "bad" | undefined;
  /** Over its words, where nothing beside it says so. */
  when?: "before" | "now" | undefined;
  /** Under its words, a line each. */
  notes?: readonly string[];
  isOutside?: boolean;
  /** The edge that what a state adds stands on: the top, unless that would hide something there. */
  flagAt?: "top" | "bottom" | undefined;
}

const lookOf = (look: PictureMarkLook, opens: boolean, state: MarkState): string =>
  markRecipe({
    shape: look.shape,
    tone: look.tone ?? "none",
    opens,
    isOutside: look.isOutside ?? false,
    isGone: look.when === "before",
    state,
  });

/** What is in a mark. The notes are said in words of their own, not as they stand. */
const Content = ({
  shape,
  text,
  tone,
  when,
  notes = [],
  isHere,
}: PictureMarkLook & { isHere: boolean }): ReactNode => {
  if (shape === "dot") return <span className={dotClass} />;
  const Sign = tone && SIGNS[tone];
  const besideSign = tone ? (/^\S*/.exec(breaksIn(text)[0]!)?.[0] ?? "") : "";
  return (
    <>
      {when && (
        <span aria-hidden="true" className={noteRecipe({ when, isHere })}>
          {when}
        </span>
      )}
      <span data-words="">
        {tone && Sign && (
          <span className={besideSignClass}>
            <Sign size={12} aria-hidden="true" className={signRecipe({ tone, isHere })} />{" "}
            {besideSign}
          </span>
        )}
        {besideSign !== "" && <wbr />}
        <Words>{text.slice(besideSign.length)}</Words>
      </span>
      {notes.map((note) => (
        <span key={note} aria-hidden="true" className={noteRecipe({ when: "none", isHere })}>
          {note}
        </span>
      ))}
    </>
  );
};

export interface PictureTextProps extends PictureMarkLook {
  /** Said before and after its words to who cannot see where it stands and how it looks. */
  before?: string;
  after?: string;
}

/** A part of a picture that opens nothing. */
export function PictureText({ before = "", after = "", ...look }: PictureTextProps) {
  return (
    <div className={lookOf(look, false, "none")} data-mark="">
      {before !== "" && <span className={visuallyHidden()}>{before}</span>}
      <Content {...look} isHere={false} />
      {after !== "" && <span className={visuallyHidden()}>{after}</span>}
    </div>
  );
}

export interface PictureButtonProps
  extends
    PictureMarkLook,
    Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "style" | "children" | "type"> {
  /** Where the reader is: at it, elsewhere in its file, or done with it. */
  state: MarkState;
  /** All of what it says: its words alone do not tell its place and state. */
  "aria-label": string;
  /** React 19 passes ref as a prop; `...rest` hands it to the <button>. */
  ref?: Ref<HTMLButtonElement> | undefined;
}

/** A part of a picture that opens code. */
export function PictureButton({
  shape,
  text,
  tone,
  when,
  notes,
  isOutside,
  flagAt = "top",
  state,
  ...rest
}: PictureButtonProps) {
  const look = { shape, text, tone, when, notes, isOutside };
  const isHere = state === "here";
  const edge = shape === "dot" ? "none" : flagAt;
  return (
    <button
      type="button"
      data-mark=""
      data-state={state}
      aria-current={isHere || undefined}
      {...rest}
      className={lookOf(look, true, state)}
    >
      <Content {...look} isHere={isHere} />
      {isHere && (
        <span
          data-flag=""
          className={flagRecipe({
            of: "here",
            edge,
            at: shape === "dot" ? "dot" : shape === "chip" ? "middle" : "end",
          })}
        >
          you are here
        </span>
      )}
      {state === "done" && (
        <span
          data-flag=""
          className={flagRecipe({ of: "done", edge, at: shape === "dot" ? "dot" : "corner" })}
        >
          <Check size={11} strokeWidth={3} aria-hidden="true" />
        </span>
      )}
    </button>
  );
}
