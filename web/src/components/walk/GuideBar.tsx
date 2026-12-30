// The bar under the page of a walkthrough: where the reader is, what the button marks, where that
// leads, and the way back once they left the path.
import { useLayoutEffect, type ReactNode } from "react";
import { css, cva } from "styled-system/css";

import { Button, Kbd, Spacer } from "@/ui";
import { keepFocus } from "../../lib/keepFocus.ts";
import { usePress } from "../../lib/usePress.ts";
import { shortcutText } from "../../lib/shortcuts.ts";
import { isYetToBePlaced, nameIn, stopAt, type WalkStep } from "../../lib/walkPath.ts";
import { useCommitsLoading, useRoutedPr } from "../../queries/session.ts";
import { stopOfPanel } from "../../shownStop.ts";
import { useUi } from "../../store.ts";
import {
  backToPlace,
  goToPreviousStep,
  isSaid,
  markableFile,
  markSaid,
  nextNews,
  noteDrawn,
  saidAt,
  setSidebarMode,
  skipStep,
  useGuide,
  useIsWalking,
  useKeptScope,
  useWalkSpot,
  useWalkView,
  type Said,
  type WalkView,
} from "../../walk.ts";
import { besideIn, closeBeside, useBeside } from "../../walkPictures.ts";

const barRecipe = cva({
  base: {
    flex: "none",
    containerType: "inline-size",
    boxSizing: "border-box",
    minHeight: "[46px]",
    borderTopWidth: "1px",
    borderTopStyle: "solid",
    borderTopColor: "hairline",
    background: "bg.sunken",
  },
  variants: {
    isOffPath: {
      true: { background: "[color-mix(in srgb, {colors.yellow} 14%, {colors.bg.sunken})]" },
      false: {},
    },
  },
});

const rowClass = css({
  display: "flex",
  alignItems: "center",
  // The name of what is marked is never cut: what does not fit beside it goes over it.
  flexWrap: "wrap",
  columnGap: "4.5",
  rowGap: "2",
  paddingBlock: "3.5",
  paddingInlineStart: "8",
  paddingInlineEnd: "5",
  whiteSpace: "nowrap",
});

const placeClass = css({
  flex: "none",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
  "& b": { color: "text", fontWeight: "semibold" },
});

/** The first to give way when room is short: the reader gets there either way. */
const nextClass = css({
  flex: "[0 1 auto]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  color: "text.muted",
  "@container (max-width: 700px)": { display: "none" },
});

const besideClass = css({
  flex: "[0 1 auto]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  fontWeight: "medium",
});

const markClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "3",
  minWidth: "[0]",
  overflowWrap: "anywhere",
  whiteSpace: "normal",
  textAlign: "start",
  "& kbd": {
    color: "inherit",
    background: "transparent",
    borderColor: "[color-mix(in srgb, {colors.accent.fg} 45%, transparent)]",
  },
});

/** What floats at the bottom of the window goes above the bar, however high its names make it. */
const reportHeight = (bar: HTMLElement | null): (() => void) | undefined => {
  if (bar === null || typeof ResizeObserver === "undefined") return undefined;
  const observer = new ResizeObserver(([entry]) => {
    const height = entry?.borderBoxSize[0]?.blockSize ?? 0;
    if (useUi.getState().guideBarHeight !== height) useUi.setState({ guideBarHeight: height });
  });
  observer.observe(bar, { box: "border-box" });
  return () => {
    observer.disconnect();
    useUi.setState({ guideBarHeight: 0 });
  };
};

const Bar = ({
  isOffPath = false,
  children,
}: {
  isOffPath?: boolean;
  children: ReactNode;
}): ReactNode => (
  <div
    ref={reportHeight}
    onMouseDown={keepFocus}
    role="group"
    aria-label="Walkthrough"
    data-guide-bar=""
    data-off-path={isOffPath ? "" : undefined}
    className={barRecipe({ isOffPath })}
  >
    <div className={rowClass}>{children}</div>
  </div>
);

export const BackToPlace = ({ disabled = false }: { disabled?: boolean }): ReactNode => (
  <Button disabled={disabled} onClick={backToPlace}>
    Back to your place <Kbd variant="subtle">{shortcutText("pr.backToPlace")}</Kbd>
  </Button>
);

/** What a primary button that `r` presses says. */
export const WithKey = ({ words }: { words: string }): ReactNode => (
  <span className={markClass}>
    {words} <Kbd variant="subtle">{shortcutText("pr.toggleReviewed")}</Kbd>
  </span>
);

/** Marks what it says: once that is something else, a press that is under way is not for it. */
const MainButton = ({
  words,
  said,
  disabled,
}: {
  words: string;
  said: Said;
  disabled: boolean;
}): ReactNode => {
  const { props, isAsSaid } = usePress(said, isSaid);
  return (
    <Button
      variant="primary"
      disabled={disabled}
      {...props}
      onClick={() => {
        if (isAsSaid()) markSaid(said);
      }}
    >
      <WithKey words={words} />
    </Button>
  );
};

const WalkBar = ({ view, isCurrent }: { view: WalkView; isCurrent: boolean }): ReactNode => {
  const spot = useWalkSpot(view);
  const { state, step, isOnStop, isAtEnd, isOffPath } = spot;
  const guide = useGuide(view, spot);
  useLayoutEffect(() => noteDrawn(view), [view]);
  // The file open off the path; the bar is drawn again with every change of it.
  useUi(({ path }) => path);
  const said = saidAt(view, spot);
  // Its lines are of the version before: where they are now is known once all commits are.
  const isWaiting = useCommitsLoading(useRoutedPr()) && !isCurrent;
  if (state.mode === "files" && !isOnStop) {
    return state.path === null ? null : (
      <Bar>
        <span className={placeClass}>All files</span>
        <Button onClick={() => setSidebarMode("walk")}>Back to the walkthrough</Button>
      </Bar>
    );
  }
  const at = stopOfPanel();
  // The page of a stop that is there no more says what became of it, with all there is to do.
  if (!isAtEnd && at !== undefined && stopAt(view.walk, at) === null) return null;
  // So does the page of the end.
  if (view.steps.length === 0 || isAtEnd) return null;
  const kept = view.steps.find(({ id }) => id === state.place?.step);

  if (isOffPath) {
    const file = isOnStop ? null : markableFile(view);
    const ofFile = file === null ? null : `Mark ${nameIn(view.walk, file)} reviewed`;
    const mark = guide === null ? ofFile : guide.mark;
    const news = nextNews(view, spot);
    const nameOf = ({ path, stop }: WalkStep, isFile: boolean): string =>
      isFile && path !== null ? nameIn(view.walk, path) : stop.title;
    const back = kept === undefined ? null : nameOf(kept, true);
    const to =
      news === null
        ? back
        : news === "wait"
          ? "the stop that is being written"
          : nameOf(news, news.stop.id === step?.stop.id);
    return (
      <Bar isOffPath>
        <span className={placeClass}>You left the path</span>
        {state.place === null ? (
          <Button onClick={backToPlace}>Back to the walkthrough</Button>
        ) : (
          <BackToPlace />
        )}
        <Spacer />
        {mark !== null && to !== null && (
          <span className={nextClass}>
            {news === null ? "then back to" : "then on to"} <b>{to}</b>
          </span>
        )}
        {mark !== null && (
          <MainButton words={mark} said={said} disabled={!isCurrent || guide?.canMark === false} />
        )}
      </Bar>
    );
  }

  // The filter hides the file the reader was at, or more is written and this may get a stop.
  if (step === null || guide === null) {
    const isYetToCome = at !== undefined && isYetToBePlaced(view.walk, at.id);
    const { path } = useUi.getState();
    const isHidden = path !== null && !view.isShown(path);
    return (
      <Bar>
        <span className={placeClass}>
          {isYetToCome
            ? "These changes have no stop yet"
            : isHidden
              ? "The filter hides this file"
              : "This file is not in this stop any more"}
        </span>
        <Spacer />
        <MainButton words="Go on" said={said} disabled={!isCurrent} />
      </Bar>
    );
  }
  const [number, of] = guide.position.split(" of ");
  const isDone = guide.mark === null;
  return (
    <Bar>
      <Button variant="ghost" disabled={view.steps[0]?.id === step.id} onClick={goToPreviousStep}>
        Back
      </Button>
      <span className={placeClass}>
        <b>{number}</b> of {of}
      </span>
      {state.place !== null ? (
        <BackToPlace />
      ) : (
        !isDone &&
        guide.next !== null && (
          <Button variant="ghost" onClick={skipStep}>
            Skip for now
          </Button>
        )
      )}
      <Spacer />
      {isWaiting ? (
        <span className={nextClass}>The change is still loading…</span>
      ) : (
        guide.next !== null && <span className={nextClass}>{guide.next}</span>
      )}
      <MainButton
        words={guide.mark ?? (guide.next === null ? "Finish" : "Go on")}
        said={said}
        disabled={!isCurrent || !guide.canMark}
      />
    </Bar>
  );
};

/** While something is over the page: nothing can be marked, and the page is as it was left. */
const BesideBar = ({ title }: { title: string }): ReactNode => (
  <Bar isOffPath>
    <span className={besideClass} title={title}>
      {title}
    </span>
    <Spacer />
    <Button onClick={closeBeside}>
      Back to your place <Kbd variant="subtle">{shortcutText("pr.backToPlace")}</Kbd>
    </Button>
  </Bar>
);

/** The bar of the walkthrough on screen, or the way back to one the reader left for another view. */
export const GuideBar = (): ReactNode => {
  const walk = useWalkView();
  const isWalking = useIsWalking();
  const keptScope = useKeptScope();
  const scope = useUi((state) => state.scope);
  const isInCommit = useUi((state) => state.activeCommit !== null);
  const beside = useBeside();
  if (isInCommit) return null;
  const now = beside === null || walk === null ? null : besideIn(walk.view.walk, beside);
  if (now !== null) return <BesideBar title={now.title} />;
  if (keptScope !== null && keptScope !== scope && !isWalking) {
    return (
      <Bar isOffPath>
        <span className={placeClass}>You left the path</span>
        <BackToPlace />
      </Bar>
    );
  }
  return walk === null ? null : <WalkBar view={walk.view} isCurrent={walk.isCurrent} />;
};
