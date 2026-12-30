// One turn of an AI conversation, whatever the feature: the question, what the model looked at and
// said, in order, and how it ended. While it is being written only its last block changes, so
// nothing above it moves.
import { memo, useDeferredValue, useMemo, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { css } from "styled-system/css";
import type { AiConversation, AiOutcome, AiTurn } from "@purr/api-types";

import { Button, Flex, Stack, Text } from "@/ui";
import { keepGoing } from "../../ask.ts";
import { destinationOf } from "../../lib/aiPlaces.ts";
import type { AiActivity, AiEntry, AiUsage } from "../../lib/aiTranscript.ts";
import { markdownBlocks } from "../../markdown.ts";
import { useSession } from "../../queries.ts";
import { aiErrorText, useAiTurn, useStopAiTurn, type AiOwner } from "../../queries/ai.ts";
import { jump } from "../../reviewNavigation.ts";
import { useUi } from "../../store.ts";
import { failureToast } from "../../actions.ts";
import { RenderedMarkdown } from "../RenderedMarkdown.tsx";
import { LoadingLine } from "../Spinner.tsx";
import { AskOn } from "./AskOn.tsx";

type CodeLinks = ReadonlyMap<string, () => void>;

/** What purr's tools do, for the reader; an agent's own tools say it themselves. */
const DONE = new Map<string, (label: string) => string>([
  ["read_file", (path) => `Read ${path}`],
  ["grep", (pattern) => `Searched for ${pattern}`],
  ["list_dir", (path) => `Listed ${path === "" ? "the repository's root" : path}`],
  ["read_diff", (path) => `Read the diff of ${path}`],
  ["changed_files", (path) => `Listed the changed files${path && ` in ${path}`}`],
  ["read_comments", () => "Read the comments"],
  ["read_review_threads", (path) => `Read the review comments${path && ` on ${path}`}`],
  ["read_commits", () => "Read the commit messages"],
  [
    "read_stacked_pr",
    (label) => (label === "" ? "Listed the stack" : `Read ${label} of the stack`),
  ],
  // Which pieces it asked for says nothing to the reader, and it can get fewer.
  ["read_pieces", () => "Read more of the diff"],
  ["list_unplaced", () => "Checked which changes have no stop yet"],
  ["read_artifact", (title) => (title === "" ? "Listed the artifacts" : `Read “${title}”`)],
]);

const activityText = ({ tool, label }: AiActivity): string =>
  DONE.get(tool)?.(label) ?? (label === "" ? tool : label);

const questionClass = css({
  alignSelf: "flex-end",
  maxWidth: "[85%]",
  paddingBlock: "3",
  paddingInline: "4",
  borderRadius: "card",
  background: "control.bg",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
});

const answerClass = css({
  minWidth: "[0]",
  overflowWrap: "anywhere",
});

const lookedClass = css({
  fontSize: "caption",
  color: "text.muted",
  "& summary": {
    display: "flex",
    alignItems: "center",
    gap: "1",
    cursor: "pointer",
    listStyle: "none",
  },
  "& summary::-webkit-details-marker": { display: "none" },
  "&[open] summary svg": { transform: "[rotate(90deg)]" },
});

const placesClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  paddingTop: "2",
  paddingInlineStart: "6",
  overflowWrap: "anywhere",
});

const Block = memo(function Block({
  text,
  unfinished,
  incarnation,
  codeLinks,
}: {
  text: string;
  unfinished: boolean;
  incarnation: string | null;
  codeLinks: CodeLinks;
}): ReactNode {
  return (
    <RenderedMarkdown
      className="comment-body"
      source="unpublished"
      text={text}
      unfinished={unfinished}
      incarnation={incarnation}
      codeLinks={codeLinks}
    />
  );
});

const Said = ({
  text,
  whole,
  incarnation,
  codeLinks,
}: {
  text: string;
  whole: boolean;
  incarnation: string | null;
  codeLinks: CodeLinks;
}): ReactNode => {
  // As one, so that what is shown is not taken for all of it before the rest is there.
  const said = useMemo(() => ({ text, whole }), [text, whole]);
  const shown = useDeferredValue(said);
  const blocks = useMemo(() => markdownBlocks(shown.text, shown.whole), [shown]);
  return blocks.map((block, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- blocks are only ever added at the end
    <Block key={index} {...block} incarnation={incarnation} codeLinks={codeLinks} />
  ));
};

/** What the model looked at between two things it said. */
const Looked = ({ activities }: { activities: readonly AiActivity[] }): ReactNode => {
  const [only] = activities;
  if (activities.length === 1 && only) {
    return (
      <Text size="caption" tone="muted" as="div">
        {activityText(only)}
        {only.state === "failed" && " · failed"}
      </Text>
    );
  }
  return (
    <details className={lookedClass}>
      <summary>
        <ChevronRight size={12} aria-hidden="true" />
        Looked at {activities.length} places
      </summary>
      <div role="list" className={placesClass}>
        {activities.map((activity) => (
          <div role="listitem" key={activity.id}>
            {activityText(activity)}
            {activity.state === "failed" && " · failed"}
          </div>
        ))}
      </div>
    </details>
  );
};

type Section =
  | { kind: "text"; text: string }
  | { kind: "looked"; activities: AiActivity[] }
  | { kind: "error"; message: string };

/** The entries as they are shown: what was looked at in a row is one line. */
const sectionsOf = (entries: readonly AiEntry[]): Section[] => {
  const sections: Section[] = [];
  for (const entry of entries) {
    const last = sections.at(-1);
    if (entry.kind === "activity") {
      if (last?.kind === "looked") last.activities.push(entry);
      else sections.push({ kind: "looked", activities: [entry] });
    } else if (entry.kind !== "result") {
      sections.push(entry);
    }
  }
  return sections;
};

/** Why an answer is not whole, where nothing in it says so already. */
const ENDED: Readonly<Record<AiOutcome, string | null>> = {
  done: null,
  stopped: "Stopped",
  unwatched: "Stopped, since nobody was reading it",
  limit: null,
  failed: null,
  cut: "Cut off, since purr was closed",
};

const tokens = ({ inputTokens, outputTokens }: AiUsage): string =>
  `${(inputTokens + outputTokens).toLocaleString("en-US")} tokens`;

export const AiTurnView = ({
  owner,
  conversation,
  turn,
  canGoOn,
}: {
  owner: AiOwner;
  conversation: AiConversation;
  turn: AiTurn;
  /** Whether this is the last answer, and the server says that it can go on. */
  canGoOn: boolean;
}): ReactNode => {
  const { transcript, error, followAgain } = useAiTurn(owner, conversation.id, turn);
  const stop = useStopAiTurn(owner, conversation.id);
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const { entries, places, usage, outcome } = transcript;
  const codeLinks = useMemo<CodeLinks>(
    () =>
      new Map(
        places.flatMap((place) => {
          const to = session ? destinationOf(place, conversation, session, scope) : null;
          return to === null ? [] : [[place.text, () => void jump(() => to)] as const];
        }),
      ),
    [places, conversation, session, scope],
  );
  const sections = useMemo(() => sectionsOf(entries), [entries]);
  const running = outcome === null && turn.state !== "ended";
  const stopping = running && (stop.isPending || stop.isSuccess || turn.state === "stopping");
  const doing = entries.findLast((entry) => entry.kind === "activity" && entry.state === "running");
  const ended = outcome === null ? null : ENDED[outcome];
  const { name, modelName, effortName } = turn.answeredBy;
  const stopButton = (
    <Button
      size="sm"
      disabled={stopping}
      onClick={() =>
        stop.mutate(turn.id, {
          onError: (reason) => failureToast("Couldn't stop the answer", reason),
        })
      }
    >
      Stop
    </Button>
  );
  return (
    <Stack gap="4">
      {turn.question !== null && <div className={questionClass}>{turn.question}</div>}
      {sections.map((section, index) => {
        // oxlint-disable react/no-array-index-key -- sections are only ever added at the end
        if (section.kind === "text") {
          return (
            <Stack key={index} gap="4" className={answerClass}>
              <Said
                text={section.text}
                whole={!running || index < sections.length - 1}
                incarnation={owner.incarnation}
                codeLinks={codeLinks}
              />
            </Stack>
          );
        }
        if (section.kind === "looked") {
          return <Looked key={index} activities={section.activities} />;
        }
        return (
          <Text key={index} as="div" size="caption" tone="danger" role="alert">
            {section.message}
          </Text>
        );
        // oxlint-enable react/no-array-index-key
      })}
      {running && error === null && (
        <Flex css={{ alignItems: "center", justifyContent: "space-between", gap: "3" }}>
          <LoadingLine
            text={
              stopping
                ? "Stopping…"
                : doing?.kind === "activity"
                  ? `${activityText(doing)}…`
                  : `${turn.answeredBy.name} is answering…`
            }
            size="sm"
            inline
          />
          {stopButton}
        </Flex>
      )}
      {running && error !== null && (
        <Flex css={{ alignItems: "center", justifyContent: "space-between", gap: "3" }}>
          <Text size="caption" tone="danger" role="alert">
            {aiErrorText(error)}
          </Text>
          <Flex css={{ gap: "2" }}>
            <Button size="sm" onClick={followAgain}>
              Try again
            </Button>
            {stopButton}
          </Flex>
        </Flex>
      )}
      {!running && (
        <Text as="div" size="caption" tone="muted">
          {[ended, name, modelName, effortName, usage && tokens(usage)].filter(Boolean).join(" · ")}
        </Text>
      )}
      {!running && canGoOn && (
        <AskOn
          label="Keep going"
          note={
            conversation.goesOnUnlimited
              ? "It can go on without a limit on steps, time or tokens."
              : "It goes on where it stopped, with the same limits."
          }
          ask={() => keepGoing(conversation.id, turn.id)}
        />
      )}
    </Stack>
  );
};
