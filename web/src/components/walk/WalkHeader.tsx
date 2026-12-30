import type { WalkPart, WalkStop } from "@purr/api-types";
import { useRef, useState, type ReactNode } from "react";
import { css, cva } from "styled-system/css";

import { Text } from "@/ui";
import { scopeWords } from "../../lib/scope.ts";
import { partOfStop } from "../../lib/walkPath.ts";
import { useUi } from "../../store.ts";
import { useWalkSpot, useWalkView, type WalkView } from "../../walk.ts";
import { MoveStatusMark } from "../MoveMarkers.tsx";
import { ScrolledWords } from "./ScrolledWords.tsx";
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
    overflow: "hidden",
  },
  variants: {
    // Never so much of the pane that the code has no room; the words are short by their own limits.
    hasPicture: { true: { maxHeight: "[58%]" }, false: { maxHeight: "[40%]" } },
  },
});

const topRecipe = cva({
  // Never lower than the button that can come into it.
  base: { display: "flex", minHeight: "[28px]", gap: "4" },
  variants: {
    // The title of the stop is always in sight. All other words give way to it, and scroll.
    has: { part: {}, title: { flex: "none" } },
  },
});

const partClass = css({ display: "flex", flexDirection: "column", gap: "1" });

const titleClass = css({
  flex: "1",
  minWidth: "[0]",
  fontSize: "heading",
  fontWeight: "semibold",
  lineHeight: "[1.35]",
  letterSpacing: "[-0.01em]",
  overflowWrap: "anywhere",
});

const stopRowClass = css({ flex: "none", display: "flex", gap: "4" });

const stopTitleClass = css({
  flex: "1",
  minWidth: "[0]",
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

/** The title of `part`; null while it has none, and is called what its first stop is. */
const titleOf = (part: WalkPart, stop: WalkStop | undefined): string | null =>
  part.title === stop?.title ? null : part.title;

const PartWords = ({
  view: { scope, walk },
  part: { problem },
  title,
  isCounted,
}: {
  view: WalkView;
  part: WalkPart;
  title: string | null;
  isCounted: boolean | undefined;
}): ReactNode => (
  <div className={partClass}>
    {(isCounted || title !== null) && (
      <h2 className={titleClass}>
        {isCounted &&
          `${DOES[scopeWords(scope)]} ${String(walk.parts.length)} separate things.${title === null ? "" : " First: "}`}
        {title}
      </h2>
    )}
    {problem !== "" && <p className={problemClass}>{problem}</p>}
    {/* What it says later takes this room. */}
    {title === null && problem === "" && walk.isWriting === true && (
      <Text as="p" tone="muted">
        What this part is for is still being written
      </Text>
    )}
  </div>
);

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
  const about = part === null ? (own?.rule ?? OWN_STOPS[own?.kind ?? "rest"]) : undefined;
  const header = useRef<HTMLElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const over = usePicture(view, id, panelId, header, words);
  useStillCode(header, panelId, id);
  return (
    <header
      ref={header}
      data-walk-header=""
      className={headerRecipe({ hasPicture: over.isOpen })}
      style={{ maxHeight: over.most ?? undefined }}
    >
      <div className={topRecipe({ has: part === null ? "title" : "part" })}>
        {part === null ? (
          <>
            <h2 className={titleClass}>{own?.title}</h2>
            {own?.kind !== "outstanding" && <MoveStatusMark />}
          </>
        ) : (
          <ScrolledWords box={words} of="part" label="What this part is for">
            <PartWords view={view} part={part} title={titleOf(part, stop)} isCounted={isCounted} />
          </ScrolledWords>
        )}
        <PictureToggle {...over} />
      </div>
      {about !== undefined && (
        <ScrolledWords box={words} of="stop" label="What this stop is about">
          <p className={problemClass}>{about}</p>
        </ScrolledWords>
      )}
      <StopPicture view={view} stop={id} panelId={panelId} over={over} />
      {stop !== undefined && (
        <div className={stopRowClass}>
          <h3 className={stopTitleClass}>{stop.title}</h3>
          <MoveStatusMark />
        </div>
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
