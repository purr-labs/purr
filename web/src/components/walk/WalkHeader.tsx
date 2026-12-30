import type { Walkthrough, WalkPart, WalkStop } from "@purr/api-types";
import { useState, type ReactNode } from "react";
import { css } from "styled-system/css";

import { scopeWords } from "../../lib/scope.ts";
import { useUi } from "../../store.ts";
import { useWalkSpot, useWalkView, type WalkView } from "../../walk.ts";

const headerClass = css({
  flex: "none",
  boxSizing: "border-box",
  paddingBlockStart: "5",
  paddingBlockEnd: "4",
  paddingInline: "8",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  background: "bg",
  // Never so much of the pane that the code has no room; the words are short by their own limits.
  maxHeight: "[40%]",
  display: "flex",
  flexDirection: "column",
  gap: "2",
});

/** What the part is for. It gives way to the title of the stop, which is always in sight. */
const partClass = css({
  minHeight: "[0]",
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

/** Room for the picture of a part, and for "you are here" in it. */
const WalkPictureSlot = (_props: { part: WalkPart }): ReactNode => null;

const partOfStop = ({ parts }: Walkthrough, id: string): WalkPart | null =>
  parts.find(({ stops }) => stops.some((stop) => stop.id === id)) ?? null;

const Header = ({ view, stop: id }: { view: WalkView; stop: string }): ReactNode => {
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
  const stop = part?.stops.find((one) => one.id === id);
  const problem = part === null ? (own?.rule ?? OWN_STOPS[own?.kind ?? "rest"]) : part.problem;
  return (
    <header data-walk-header="" className={headerClass}>
      <div className={partClass}>
        <h2 className={titleClass}>
          {isCounted &&
            `${DOES[scopeWords(view.scope)]} ${String(walk.parts.length)} separate things. First: `}
          {part?.title ?? own?.title}
        </h2>
        {problem !== undefined && problem !== "" && <p className={problemClass}>{problem}</p>}
        {part !== null && <WalkPictureSlot part={part} />}
      </div>
      {stop !== undefined && stop.title !== part?.title && (
        <h3 className={stopTitleClass}>{stop.title}</h3>
      )}
    </header>
  );
};

/** What the stops on the page are for, above the code while the reader is in them. */
export const WalkHeader = ({ panelId }: { panelId: string }): ReactNode => {
  const stop = useUi((state) => state.panels.panels.find(({ id }) => id === panelId)?.stop);
  return stop === undefined ? null : <HeaderOf stop={stop} />;
};

const HeaderOf = ({ stop }: { stop: string }): ReactNode => {
  const walk = useWalkView();
  return walk === null ? null : (
    <Header key={`${walk.view.walk.conversation}\0${stop}`} view={walk.view} stop={stop} />
  );
};
