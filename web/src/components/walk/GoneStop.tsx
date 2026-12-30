// The page of a stop that the walkthrough does not have any more: what a push brought is in one stop
// until it is told, and its reader is there while the lines are put into stops of their own.
import type { ReactNode } from "react";

import { Button, EmptyState, HStack } from "@/ui";
import { openFolderView } from "../../actions.ts";
import { useCommitsLoading, useRoutedPr } from "../../queries/session.ts";
import {
  backToPath,
  goInstead,
  insteadOf,
  useHasPathBack,
  useWalkSpot,
  useWalkView,
  type Instead,
  type WalkView,
} from "../../walk.ts";
import { showWriting, useWritings } from "../../walkWriting.ts";
import { KrakenLoadingLine } from "../KrakenLoader.tsx";
import { BackToPlace, WithKey } from "./GuideBar.tsx";

const WORDS: Readonly<Record<Instead["kind"], string>> = {
  told: "What is new has its stops now",
  hidden: "What is new has its stops now, but your filter hides all of them",
  coming: "What is new is being put into stops…",
  none: "What is new got no stops",
};

export const GoneStop = ({ view }: { view: WalkView }): ReactNode => {
  const { kind } = insteadOf(view);
  const { place } = useWalkSpot(view).state;
  const hasPathBack = useHasPathBack(view);
  const { own } = useWritings();
  const isCurrent = useWalkView()?.isCurrent === true;
  const isLoading = useCommitsLoading(useRoutedPr());
  // What there is in the versions that are read now is not known yet.
  if (!isCurrent) {
    return (
      <EmptyState>
        <div data-walk-gone="loading">
          <KrakenLoadingLine text={isLoading ? "The change is still loading…" : "Loading…"} />
        </div>
      </EmptyState>
    );
  }
  return (
    <EmptyState>
      <div data-walk-gone={kind}>
        {kind === "coming" ? (
          <KrakenLoadingLine text={WORDS[kind]} />
        ) : (
          <span role="status">{WORDS[kind]}</span>
        )}
      </div>
      <HStack gap="3">
        {(kind === "told" || kind === "hidden") && (
          <Button variant="primary" onClick={goInstead}>
            <WithKey words={kind === "told" ? "Go to it" : "Show all files"} />
          </Button>
        )}
        {kind === "none" && own.kind === "early" && (
          <Button onClick={() => showWriting(own.its)}>See why</Button>
        )}
        {place !== null ? (
          <BackToPlace />
        ) : hasPathBack ? (
          <Button onClick={backToPath}>Back to the walkthrough</Button>
        ) : (
          kind !== "hidden" && <Button onClick={() => openFolderView("")}>Show all files</Button>
        )}
      </HStack>
    </EmptyState>
  );
};
