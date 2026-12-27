// The Inspector's Explain tab: the last question asked about this change, and how to ask one, or
// to set AI up, while there is none.
import type { ReactNode } from "react";
import { sva } from "styled-system/css";
import type { AiAskSubject, AiConversation, AiView } from "@purr/api-types";
import { z } from "zod";

import { Button, EmptyState, Flex, Kbd, Notice } from "@/ui";
import { refresh } from "../../actions.ts";
import { ASK } from "../../ask.ts";
import { viewStateOf } from "../../lib/aiPlaces.ts";
import { pageSecret } from "../../lib/pageSecret.ts";
import type { PrTab } from "../../lib/prRef.ts";
import { HEAD_SCOPE } from "../../lib/scope.ts";
import { shortcutText } from "../../lib/shortcuts.ts";
import { useSession } from "../../queries.ts";
import { usePrIncarnation } from "../../queries/acting.ts";
import {
  aiErrorText,
  dismissAiStart,
  isViewChanged,
  startAiConversation,
  useAiConversation,
  useAiConversations,
  useAiProvider,
  useLastAiStart,
  type AiOwner,
  type AiStart,
  type AiStartState,
} from "../../queries/ai.ts";
import { jump } from "../../reviewNavigation.ts";
import { openExclusiveModal } from "../../store.ts";
import { LoadingLine } from "../Spinner.tsx";
import { AiConversationView } from "./AiConversation.tsx";

const panelRecipe = sva({
  slots: ["panel", "header", "title", "place"],
  base: {
    panel: {
      display: "flex",
      flexDirection: "column",
      flex: "[1]",
      minHeight: "[0]",
    },
    header: {
      flex: "none",
      paddingTop: "4.5",
      paddingBottom: "3",
      paddingInline: "5",
      display: "flex",
      flexDirection: "column",
      gap: "1",
    },
    title: {
      fontSize: "body",
      fontWeight: "semibold",
    },
    place: {
      alignSelf: "flex-start",
      maxWidth: "full",
      padding: "0",
      border: "none",
      background: "transparent",
      font: "[inherit]",
      fontFamily: "mono",
      fontSize: "small",
      color: "text.muted",
      textAlign: "left",
      overflowWrap: "anywhere",
      cursor: "pointer",
      "&:hover:not(:disabled)": { color: "accent" },
      "&:disabled": { cursor: "default" },
    },
  },
});

const classes = panelRecipe();

const lines = z.object({ from: z.number(), to: z.number() });

const subjectSchema: z.ZodType<AiAskSubject> = z.object({
  places: z.array(z.object({ path: z.string(), left: lines.optional(), right: lines.optional() })),
});

/** The first lines asked about, which lead back to them while the view they are in is still there. */
const Place = ({ subject, view }: { subject: unknown; view: AiView | null }): ReactNode => {
  const session = useSession().data;
  const [place] = subjectSchema.safeParse(subject).data?.places ?? [];
  const shown = place?.right ?? place?.left;
  if (place === undefined || shown === undefined) return null;
  const { path } = place;
  const { from, to } = shown;
  const side = place.right === undefined ? "LEFT" : "RIGHT";
  const reachable = view !== null && session !== undefined && viewStateOf(session, view) === "same";
  return (
    <button
      type="button"
      className={classes.place}
      disabled={!reachable}
      onClick={() =>
        void jump(() => ({
          kind: "diff",
          path,
          scope: view?.scope ?? HEAD_SCOPE,
          target: { kind: "line", side, line: from },
          widenContext: true,
        }))
      }
    >
      {path}:{from === to ? from : `${String(from)}-${String(to)}`}
      {side === "LEFT" && " (before the change)"}
    </button>
  );
};

const NotSetUp = (): ReactNode => {
  if (pageSecret() === null) {
    return (
      <EmptyState compact>
        To use AI, open purr from the app, or at the link it shows in the terminal.
      </EmptyState>
    );
  }
  return (
    <EmptyState compact>
      <span>
        purr can ask AI to explain lines of a pull request, with an agent you have installed or your
        own API key.
      </span>
      <Button
        variant="primary"
        onClick={() => openExclusiveModal("settings", { settingsSection: "ai" })}
      >
        Set up in Settings
      </Button>
    </EmptyState>
  );
};

const NothingAsked = (): ReactNode => (
  <EmptyState compact>
    <span>
      Select lines in the diff and press <Kbd>{shortcutText("pr.explainLines")}</Kbd>, or choose
      Explain above a hunk.
    </span>
  </EmptyState>
);

const Loaded = ({ owner, id }: { owner: AiOwner; id: string }): ReactNode => {
  const { data, error, refetch } = useAiConversation(owner, id);
  // One that is gone leaves the list too; what was read of it stays until then.
  if (data === undefined) {
    if (error === null) return <LoadingLine text="Loading…" size="sm" inline inset="sm" />;
    return (
      <EmptyState compact>
        <span>{aiErrorText(error)}</span>
        <Button onClick={() => void refetch()}>Try again</Button>
      </EmptyState>
    );
  }
  return (
    <>
      <Shown owner={owner} conversation={data} />
      {error !== null && (
        <Notice role="alert">
          {aiErrorText(error)} <Button onClick={() => void refetch()}>Try again</Button>
        </Notice>
      )}
    </>
  );
};

const Shown = ({
  owner,
  conversation,
}: {
  owner: AiOwner;
  conversation: AiConversation;
}): ReactNode => (
  <>
    <div className={classes.header}>
      <div className={classes.title}>Explain</div>
      <Place subject={conversation.subject} view={conversation} />
    </div>
    <AiConversationView owner={owner} conversation={conversation} />
  </>
);

/**
 * Why nothing was asked. The very same start is what is sent again, so that one whose answer was
 * lost is paid once; on a view that changed those line numbers can be other code, so there the
 * reader picks the lines anew.
 */
const NotAsked = ({
  owner,
  start,
  error,
}: {
  owner: AiOwner;
  start: AiStart;
  error: Error;
}): ReactNode => {
  const dismiss = (): void => dismissAiStart(owner, ASK);
  const changed = isViewChanged(error);
  return (
    <EmptyState compact>
      <span role="alert">
        {changed
          ? "The change was refreshed meanwhile, so nothing was asked. Refresh, then select the lines again."
          : aiErrorText(error)}
      </span>
      <Flex css={{ gap: "2" }}>
        {changed ? (
          <Button
            onClick={() => {
              dismiss();
              void refresh();
            }}
          >
            Refresh
          </Button>
        ) : (
          <Button onClick={() => startAiConversation(start)}>Try again</Button>
        )}
        <Button variant="ghost" onClick={dismiss}>
          Dismiss
        </Button>
      </Flex>
    </EmptyState>
  );
};

const Asking = ({ owner, last }: { owner: AiOwner; last: AiStartState }): ReactNode => (
  <>
    <div className={classes.header}>
      <div className={classes.title}>Explain</div>
      <Place subject={last.start?.body.subject} view={null} />
    </div>
    {last.error !== null && last.start !== undefined ? (
      <NotAsked owner={owner} start={last.start} error={last.error} />
    ) : (
      <LoadingLine text="Asking…" size="sm" inline inset="sm" />
    )}
  </>
);

const Conversations = ({ owner }: { owner: AiOwner }): ReactNode => {
  const { data, error, refetch, isFetching } = useAiConversations(owner);
  const last = useLastAiStart(owner, ASK);
  const provider = useAiProvider().data;
  if (last !== null && last.status !== "success") return <Asking owner={owner} last={last} />;
  // The one just started, until the list was read since and says which there are.
  const started = last?.started?.conversation;
  const unlisted =
    (isFetching || error !== null) && !data?.conversations.some(({ id }) => id === started);
  const shown =
    started !== undefined && unlisted
      ? started
      : data?.conversations.findLast(({ feature }) => feature === ASK)?.id;
  if (shown !== undefined) return <Loaded key={shown} owner={owner} id={shown} />;
  if (provider?.provider === null) return <NotSetUp />;
  if (data !== undefined) return <NothingAsked />;
  if (error === null) return <LoadingLine text="Loading…" size="sm" inline inset="sm" />;
  return (
    <EmptyState compact>
      <span>{aiErrorText(error)}</span>
      <Button onClick={() => void refetch()}>Try again</Button>
    </EmptyState>
  );
};

export const AskPanel = ({ pr }: { pr: PrTab }): ReactNode => {
  const incarnation = usePrIncarnation(pr);
  let body: ReactNode = null;
  if (pageSecret() === null) body = <NotSetUp />;
  else if (incarnation !== undefined) body = <Conversations owner={{ ref: pr, incarnation }} />;
  return (
    <div className={classes.panel} data-ask-panel="">
      {body}
    </div>
  );
};
