import type { ReactNode } from "react";
import { css } from "styled-system/css";

import { Button, HStack } from "@/ui";
import { COMMAND_HANDLERS } from "../../lib/commandPalette.ts";
import { sessionOffers } from "../../actions.ts";
import { baseName } from "../../lib/fileName.ts";
import { scopeWords } from "../../lib/scope.ts";
import type { WalkStep } from "../../lib/walkPath.ts";
import {
  goToOpenAtEnd,
  goToPreviousStep,
  goToStep,
  openAtEnd,
  showAllFiles,
  stepsLeft,
  useWalkSpot,
  type WalkView,
} from "../../walk.ts";
import { WithKey } from "./GuideBar.tsx";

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
  const { state } = useWalkSpot(view);
  const next = openAtEnd(view, state);
  if (next !== null) return <GoToOpen view={view} step={next} />;
  return view.walk.isWriting === true ? <MoreToCome /> : <AllReviewed view={view} />;
};

/** The reader went through all there was, and something is open again or was written since. */
const GoToOpen = ({ view, step }: { view: WalkView; step: WalkStep }): ReactNode => (
  <div data-walk-end="" className={endClass}>
    <h2 className={titleClass}>
      {step.part === null ? "There is more to review" : "The next stop is ready"}
    </h2>
    <p className={wordsClass}>{step.stop.title}</p>
    <HStack gap="3">
      <Button variant="primary" onClick={() => goToOpenAtEnd(view)}>
        <WithKey words="Go on" />
      </Button>
    </HStack>
  </div>
);

const MoreToCome = (): ReactNode => (
  <div data-walk-end="" className={endClass}>
    <h2 className={titleClass}>You are through what is written so far</h2>
    <p className={wordsClass}>The next stop shows up here as soon as it is ready.</p>
    <HStack gap="3">
      <Button variant="ghost" onClick={goToPreviousStep}>
        Back to the last stop
      </Button>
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
                  {path === null ? "Look at it" : `Look at ${baseName(path)}`}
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
        {view.steps.length > 0 && (
          <Button variant="ghost" onClick={goToPreviousStep}>
            Back to the last stop
          </Button>
        )}
      </HStack>
    </div>
  );
};
