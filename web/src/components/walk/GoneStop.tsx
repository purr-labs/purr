// The page of a stop that the walkthrough does not have any more. What a push brought is in one stop
// until it is told: its reader is there while the lines are put into stops of their own.
import type { ReactNode } from "react";

import { Button, EmptyState, HStack } from "@/ui";
import { openFolderView } from "../../actions.ts";
import { useUi } from "../../store.ts";
import {
  backToPath,
  goInstead,
  insteadOf,
  useHasPathBack,
  type Instead,
  type WalkView,
} from "../../walk.ts";
import { WithKey } from "./GuideBar.tsx";

const WORDS: Readonly<Record<Instead["kind"], string>> = {
  told: "What is new here has its stops now",
  coming: "What is new here is being put into stops…",
  left: "What is new here got no stop of its own",
  gone: "This stop is not in the walkthrough any more",
};

export const GoneStop = ({
  view,
  stop,
  panelId,
}: {
  view: WalkView;
  stop: string;
  panelId: string | undefined;
}): ReactNode => {
  const path = useUi(
    ({ panels }) => panels.panels.find(({ id }) => id === (panelId ?? panels.active))?.path ?? null,
  );
  const instead = insteadOf(view, stop, path);
  const hasPathBack = useHasPathBack(view);
  const { kind } = instead;
  return (
    <EmptyState>
      <span role="status" data-walk-gone={kind}>
        {WORDS[kind]}
      </span>
      <HStack gap="3">
        {"step" in instead && (
          <Button variant="primary" onClick={goInstead}>
            <WithKey words={kind === "told" ? "Go to it" : `Go to ${instead.step.stop.title}`} />
          </Button>
        )}
        {hasPathBack ? (
          <Button onClick={backToPath}>Back to the walkthrough</Button>
        ) : (
          !("step" in instead) &&
          kind === "gone" && <Button onClick={() => openFolderView("")}>Show all files</Button>
        )}
      </HStack>
    </EmptyState>
  );
};
