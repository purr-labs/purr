import type { WalkPart, WalkStop } from "@purr/api-types";
import { useRef, useState, type ReactNode } from "react";
import { css, cva } from "styled-system/css";

import { scopeWords } from "../../lib/scope.ts";
import { partOfStop } from "../../lib/walkPath.ts";
import { useUi } from "../../store.ts";
import { useWalkSpot, useWalkView, type WalkView } from "../../walk.ts";
import { PictureToggle, StopPicture, usePicture, useStillCode } from "./StopPicture.tsx";

const headerRecipe = cva({
  base: {
    flex: "none",
    boxSizing: "border-box",
    paddingBlockStart: "5",
    paddingBlockEnd: "4",
    paddingInline: "8",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "hairline",
    background: "bg",
    display: "flex",
    flexDirection: "column",
    gap: "2",
  },
  variants: {
    // Never so much of the pane that the code has no room; the words are short by their own limits.
    hasPicture: { true: { maxHeight: "[58%]" }, false: { maxHeight: "[40%]" } },
  },
});

/** Never lower than the button that can come into it. */
const topClass = css({ display: "flex", minHeight: "[28px]", gap: "4" });

/** What the part is for. It gives way to the title of the stop, which is always in sight. */
const partClass = css({
  flex: "1",
  minWidth: "[0]",
  overflowY: "auto",
  display: "flex",
  flexDirection: "column",
  gap: "1",
});

const titleClass = css({
  fontSize: "heading",
  fontWeight: "semibold",
  lineHeight: "[1.35]",
  letterSpacing: "[-0.01em]",
  overflowWrap: "anywhere",
});

const stopTitleClass = css({
  flex: "none",
  fontSize: "heading",
  fontWeight: "semibold",
  lineHeight: "[1.35]",
  overflowWrap: "anywhere",
});

const problemClass = css({
  fontSize: "title",
  lineHeight: "[1.45]",
  maxWidth: "[900px]",
  color: "text",
  overflowWrap: "anywhere",
});

/** What the stops after the parts are about: purr made them, and nobody wrote a word on them. */
const OWN_STOPS: Partial<Record<WalkStop["kind"], string>> = {
  outstanding: "You reviewed these lines before, and a later push changed them.",
  new: "These lines came with a push after the walkthrough was written.",
  unplaced: "The walkthrough says nothing about these changes. They are here so none is missed.",
};

const DOES = {
  "this pull request": "This pull request does",
  "this commit": "This commit does",
  "these commits": "These commits do",
} as const;

const Header = ({
  view,
  stop: id,
  panelId,
}: {
  view: WalkView;
  stop: string;
  panelId: string;
}): ReactNode => {
  const { walk } = view;
  const { isAtEnd } = useWalkSpot(view);
  // How many there are is known once all is written. Said from then on only, or the code would be
  // pushed down under whoever reads it.
  const [isCounted] = useState(
    walk.isWriting !== true &&
      walk.parts.length > 1 &&
      walk.parts[0]?.stops.some((one) => one.id === id),
  );
  const part = partOfStop(walk, id);
  const own = walk.last.find((stop) => stop.id === id);
  if (isAtEnd || (part === null && own === undefined)) return null;
  return (
    <StopHeader view={view} id={id} part={part} own={own} isCounted={isCounted} panelId={panelId} />
  );
};

const StopHeader = ({
  view,
  id,
  part,
  own,
  isCounted,
  panelId,
}: {
  view: WalkView;
  id: string;
  part: WalkPart | null;
  own: WalkStop | undefined;
  isCounted: boolean | undefined;
  panelId: string;
}): ReactNode => {
  const stop = part?.stops.find((one) => one.id === id);
  const problem = part === null ? (own?.rule ?? OWN_STOPS[own?.kind ?? "rest"]) : part.problem;
  const header = useRef<HTMLElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const over = usePicture(view, id, panelId, header, words);
  useStillCode(header, panelId, id);
  return (
    <header
      ref={header}
      data-walk-header=""
      className={headerRecipe({ hasPicture: over.isOpen })}
      style={over.cut === null ? undefined : { maxHeight: over.cut.header }}
    >
      <div className={topClass}>
        <div ref={words} className={partClass}>
          <h2 className={titleClass}>
            {isCounted &&
              `${DOES[scopeWords(view.scope)]} ${String(view.walk.parts.length)} separate things. First: `}
            {part?.title ?? own?.title}
          </h2>
          {problem !== undefined && problem !== "" && <p className={problemClass}>{problem}</p>}
        </div>
        <PictureToggle {...over} />
      </div>
      <StopPicture view={view} stop={id} panelId={panelId} over={over} />
      {stop !== undefined && stop.title !== part?.title && (
        <h3 className={stopTitleClass}>{stop.title}</h3>
      )}
    </header>
  );
};

/** What the stops on the page are for, above the code while the reader is in them. */
export const WalkHeader = ({ panelId }: { panelId: string }): ReactNode => {
  const stop = useUi((state) => state.panels.panels.find(({ id }) => id === panelId)?.stop);
  return stop === undefined ? null : <HeaderOf stop={stop} panelId={panelId} />;
};

const HeaderOf = ({ stop, panelId }: { stop: string; panelId: string }): ReactNode => {
  const walk = useWalkView();
  return walk === null ? null : (
    <Header
      key={`${walk.view.walk.conversation}\0${stop}`}
      view={walk.view}
      stop={stop}
      panelId={panelId}
    />
  );
};
