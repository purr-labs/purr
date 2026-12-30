import type { ReactNode } from "react";
import { css } from "styled-system/css";

import { Button, HStack } from "@/ui";
import { COMMAND_HANDLERS } from "../../lib/commandPalette.ts";
import { sessionOffers } from "../../actions.ts";
import { scopeWords } from "../../lib/scope.ts";
import { nameIn, type WalkStep } from "../../lib/walkPath.ts";
import {
  goToOpenAtEnd,
  goToPreviousStep,
  goToStep,
  openAtEnd,
  showAllFiles,
  stepsLeft,
  useWalkSpot,
  useWalkView,
  type WalkView,
} from "../../walk.ts";
import { useTelling } from "../../walkWriting.ts";
import { BackToPlace, WithKey } from "./GuideBar.tsx";
import { WhyShort } from "./WhyShort.tsx";

const endClass = css({
  boxSizing: "border-box",
  paddingBlock: "8",
  paddingInline: "8",
  maxWidth: "[620px]",
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

const titleClass = css({ fontSize: "heading", fontWeight: "semibold", lineHeight: "[1.3]" });

const wordsClass = css({
  fontSize: "title",
  lineHeight: "[1.45]",
  color: "text.muted",
});

const leftClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
  "& > li": { display: "flex", alignItems: "center", gap: "4" },
});

const leftNameClass = css({
  minWidth: "[0]",
  overflowWrap: "anywhere",
  fontFamily: "mono",
  fontSize: "code",
});

/** After the last step there is: more to go to, more to come, or the end. */
export const WalkEnd = ({ view }: { view: WalkView }): ReactNode => {
  const spot = useWalkSpot(view);
  const next = openAtEnd(view, spot);
  const isOfNews = spot.state.place !== null;
  if (next !== null) return <GoToOpen view={view} step={next} isOfNews={isOfNews} />;
  if (view.walk.isWriting === true) return <MoreToCome isOfNews={isOfNews} />;
  return isOfNews ? <NewsRead /> : <AllReviewed view={view} />;
};

/** The reader went through all there was, and something is open again or was written since. */
const GoToOpen = ({
  view,
  step,
  isOfNews,
}: {
  view: WalkView;
  step: WalkStep;
  isOfNews: boolean;
}): ReactNode => (
  <div data-walk-end="" className={endClass}>
    <h2 className={titleClass}>
      {step.part === null ? "There is more to review" : "The next stop is ready"}
    </h2>
    <p className={wordsClass}>{step.stop.title}</p>
    <HStack gap="3">
      <Button
        variant="primary"
        // Where it is in the versions that are read now is not known yet.
        disabled={useWalkView()?.isCurrent !== true}
        onClick={() => goToOpenAtEnd(view)}
      >
        <WithKey words="Go on" />
      </Button>
      {isOfNews && <BackToKept />}
    </HStack>
  </div>
);

/**
 * To the place that was kept, from the end of what is new: here whatever the filter shows, as this
 * page is not there without it, and the bar has it not.
 */
const BackToKept = (): ReactNode => <BackToPlace disabled={useWalkView()?.isCurrent !== true} />;

/** No more is told of what a push brought. Who waited for the rest is told when it does not come. */
const NewsRead = (): ReactNode => (
  <div data-walk-end="" className={endClass}>
    <h2 className={titleClass}>
      {useTelling().short === null
        ? "You are through what is new"
        : "Not all that is new could be told"}
    </h2>
    <p className={wordsClass}>Go back to your place to read on from there.</p>
    <HStack gap="3">
      <BackToKept />
      <WhyShort />
    </HStack>
  </div>
);

/** Nothing can be gone to before what there is in the versions that are read now is known. */
const BackToLast = (): ReactNode => (
  <Button variant="ghost" disabled={useWalkView()?.isCurrent !== true} onClick={goToPreviousStep}>
    Back to the last stop
  </Button>
);

const MoreToCome = ({ isOfNews }: { isOfNews: boolean }): ReactNode => (
  <div data-walk-end="" className={endClass}>
    <h2 className={titleClass}>
      {isOfNews ? "You are through what is new so far" : "You are through what is written so far"}
    </h2>
    <p className={wordsClass}>The next stop shows up here as soon as it is ready.</p>
    <HStack gap="3">
      {isOfNews && <BackToKept />}
      <BackToLast />
    </HStack>
  </div>
);

/** What was reviewed, what was not, and the way out. */
const AllReviewed = ({ view }: { view: WalkView }): ReactNode => {
  const { left } = view.hidden;
  const isAll = left === 0;
  const stuck = stepsLeft(view);
  const hasStuck = stuck.length > 0;
  return (
    <div data-walk-end="" className={endClass}>
      <h2 className={titleClass}>
        {hasStuck
          ? "Everything else is reviewed"
          : isAll
            ? "Everything is reviewed"
            : "Everything shown is reviewed"}
      </h2>
      {hasStuck && (
        <>
          <p className={wordsClass}>
            These are still open since your last review. The lines you reviewed are gone, and no
            diff of today shows them, so they cannot be marked here.
          </p>
          <ul className={leftClass}>
            {stuck.map(({ id, path, stop }) => (
              <li key={id}>
                <span className={leftNameClass}>{path ?? stop.title}</span>
                <Button size="sm" onClick={() => goToStep(id)}>
                  {path === null ? "Look at it" : `Look at ${nameIn(view.walk, path)}`}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      {(!hasStuck || !isAll) && (
        <p className={wordsClass}>
          {isAll
            ? `You have been through every change of ${scopeWords(view.scope)}.`
            : left === 1
              ? "1 file is hidden by your filter, and not reviewed."
              : `${String(left)} files are hidden by your filter, and not reviewed.`}
        </p>
      )}
      <HStack gap="3">
        {!isAll && (
          <Button variant="primary" onClick={showAllFiles}>
            Show them
          </Button>
        )}
        {sessionOffers("batchedReview") && (
          <Button
            variant={isAll ? "primary" : "default"}
            onClick={() => void COMMAND_HANDLERS["pr.openReviewBar"].run()}
          >
            Submit review
          </Button>
        )}
        {view.steps.length > 0 && <BackToLast />}
      </HStack>
    </div>
  );
};
