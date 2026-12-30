import type { ReactNode } from "react";
import { css } from "styled-system/css";

import { Button, HStack } from "@/ui";
import { COMMAND_HANDLERS } from "../../lib/commandPalette.ts";
import { sessionOffers } from "../../actions.ts";
import { goToPreviousStep, showAllFiles, type WalkView } from "../../walk.ts";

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

/** After the last step: what was reviewed, what was not, and the way out. */
export const WalkEnd = ({ view }: { view: WalkView }): ReactNode => {
  const { left } = view.hidden;
  const isAll = left === 0;
  return (
    <div data-walk-end="" className={endClass}>
      <h2 className={titleClass}>
        {isAll ? "Everything is reviewed" : "Everything shown is reviewed"}
      </h2>
      <p className={wordsClass}>
        {isAll
          ? "You have been through every change of this pull request."
          : left === 1
            ? "1 file is hidden by your filter, and not reviewed."
            : `${String(left)} files are hidden by your filter, and not reviewed.`}
      </p>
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
        <Button variant="ghost" onClick={goToPreviousStep}>
          Back to the last stop
        </Button>
      </HStack>
    </div>
  );
};
