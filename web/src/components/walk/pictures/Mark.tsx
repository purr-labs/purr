import type { ReactNode, Ref } from "react";
import type { WalkPlace } from "@purr/api-types";
import { PictureButton, PictureText, type PictureMarkLook } from "@/ui";
import {
  onlyPlaceOf,
  placeWords,
  type MarkState,
  type PictureMark,
} from "../../../lib/walkPicture.ts";

/** What the drawings of all kinds of picture share. */
export interface MarksProps {
  stateOf: (mark: PictureMark) => MarkState;
  onOpen: (places: WalkPlace[], mark: PictureMark) => void;
  /** Given the mark the reader is at, or that of what their test checks, while there is one. */
  hereRef?: Ref<HTMLButtonElement> | undefined;
}

export interface MarkProps extends MarksProps {
  mark: PictureMark;
  shape: PictureMarkLook["shape"];
  /** What its place says on screen, such as its lane; first in what a screen reader says. */
  context?: string | undefined;
  /** Its words, when it has none of its own on screen. */
  name?: string | undefined;
  /** Shown in the mark, where its place does not say it. */
  when?: PictureMarkLook["when"];
  /** Shown under its words. */
  note?: string | undefined;
  flagAt?: PictureMarkLook["flagAt"];
}

const STATES = {
  here: "you are here",
  tested: "checked by this test",
  inFile: "in this file",
  done: "reviewed",
  none: null,
};

const listOf = (parts: readonly (string | null | undefined)[]): string =>
  parts.filter(Boolean).join(", ");

/** One part of a picture: a button when it opens code, else only its words. */
export const Mark = ({
  mark,
  shape,
  context,
  name,
  when,
  note,
  flagAt,
  stateOf,
  onOpen,
  hereRef,
}: MarkProps): ReactNode => {
  const { at } = mark;
  const tone = "tone" in mark ? mark.tone : undefined;
  const isOld = "isOld" in mark && mark.isOld === true;
  const isOutside = "isOutside" in mark && mark.isOutside === true;
  const state = at ? stateOf(mark) : "none";
  // One that opens code always has something to read and to click.
  const text = mark.text?.trim() || (at && !name ? "Open code" : "");
  const look = {
    shape,
    text,
    tone,
    when,
    isOutside,
    flagAt,
    notes: [note, isOld ? "changed since" : undefined].filter((it) => it !== undefined),
  };
  const place = listOf([context, when]);
  const before = place === "" ? "" : `${place}: `;
  // An arrow with one place opens no two ends, whatever it is drawn between.
  const only = onlyPlaceOf(mark);
  const opens = only && `opens ${placeWords(only)}`;
  const said = listOf([
    tone,
    isOutside ? "outside the repository" : null,
    isOutside && at ? "opens the line that uses it" : null,
    isOld ? "changed since" : null,
    STATES[state],
    opens,
  ]);
  const after = said === "" ? "" : `, ${said}`;

  if (!at) return <PictureText {...look} before={before} after={after} />;
  return (
    <PictureButton
      {...look}
      ref={state === "here" || state === "tested" ? hereRef : undefined}
      state={state}
      aria-label={`${before}${name ?? text}${after}`}
      title={
        isOutside
          ? "Outside the repository. Opens the line that uses it."
          : opens === null
            ? name
            : `O${opens.slice(1)}`
      }
      onClick={() => onOpen(at, mark)}
    />
  );
};
