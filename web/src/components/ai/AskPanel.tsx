// The Inspector's Ask AI tab: a box for a new question, and the question that is open.
import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { sva } from "styled-system/css";
import type { AiView } from "@purr/api-types";

import { Button, EmptyState, Flex, IconButton, Notice, Text, Tooltip } from "@/ui";
import { refresh } from "../../actions.ts";
import { explainAgain, openQuestion, useAsks } from "../../ask.ts";
import { askedPlacesOf, viewStateOf } from "../../lib/aiPlaces.ts";
import { pageSecret } from "../../lib/pageSecret.ts";
import type { PrTab } from "../../lib/prRef.ts";
import { HEAD_SCOPE } from "../../lib/scope.ts";
import { useSession } from "../../queries.ts";
import { usePrIncarnation } from "../../queries/acting.ts";
import {
  aiErrorText,
  dismissAiStart,
  isViewChanged,
  useAiConversation,
  useAiProvider,
  useLastAiStart,
  type AiOwner,
  type AiStart,
  type AskedState,
} from "../../queries/ai.ts";
import { openExclusiveModal } from "../../store.ts";
import { LoadingLine } from "../Spinner.tsx";
import { AiConversationView } from "./AiConversation.tsx";
import { Places } from "./Places.tsx";
import { QuestionBox } from "./QuestionBox.tsx";

const panelRecipe = sva({
  slots: ["panel", "header", "fill"],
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
      alignItems: "flex-start",
      gap: "3",
    },
    fill: { flex: "[1]", minHeight: "[0]", overflowY: "auto" },
  },
});

const classes = panelRecipe();

/** What a question is about, with the way back to the others. */
const Header = ({
  subject,
  view,
  onBack,
}: {
  subject: unknown;
  view: AiView | null;
  /** Null while there is no way back: it is being asked. */
  onBack: (() => void) | null;
}): ReactNode => {
  const session = useSession().data;
  const places = askedPlacesOf(subject);
  const isThere = view !== null && session !== undefined && viewStateOf(session, view) === "same";
  return (
    <div className={classes.header}>
      <Tooltip content="Back to questions">
        <IconButton
          variant="ghost"
          size="sm"
          icon={<ArrowLeft size={14} aria-hidden="true" />}
          aria-label="Back to questions"
          disabled={onBack === null}
          onClick={() => onBack?.()}
        />
      </Tooltip>
      {places.length === 0 ? (
        <Text size="caption" tone="muted">
          Whole pull request
        </Text>
      ) : (
        <Places
          places={places.map((place) => ({ place }))}
          scope={isThere ? (view.scope ?? HEAD_SCOPE) : null}
        />
      )}
    </div>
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
      Ask about the whole pull request below, or click + beside a line, or drag over several, and
      choose Ask AI.
    </span>
  </EmptyState>
);

const toQuestions = (): void => openQuestion(null);

const Loaded = ({ owner, pr, id }: { owner: AiOwner; pr: PrTab; id: string }): ReactNode => {
  const { data, error, refetch } = useAiConversation(owner, id);
  if (data === undefined) {
    return (
      <>
        <Header subject={null} view={null} onBack={toQuestions} />
        {error === null ? (
          <LoadingLine text="Loading…" size="sm" inline inset="sm" />
        ) : (
          <EmptyState compact>
            <span>{aiErrorText(error)}</span>
            <Button onClick={() => void refetch()}>Try again</Button>
          </EmptyState>
        )}
      </>
    );
  }
  return (
    <>
      <Header subject={data.subject} view={data} onBack={toQuestions} />
      <AiConversationView owner={owner} pr={pr} conversation={data} />
      {error !== null && (
        <Notice role="alert">
          {aiErrorText(error)} <Button onClick={() => void refetch()}>Try again</Button>
        </Notice>
      )}
    </>
  );
};

/**
 * Why nothing was explained. The very same start is what is sent again, so that one whose answer
 * was lost is paid once; on a view that changed the reader picks the lines anew.
 */
const NotExplained = ({
  owner,
  start,
  error,
}: {
  owner: AiOwner;
  start: AiStart;
  error: Error;
}): ReactNode => {
  const dismiss = (): void => dismissAiStart(owner, "explain");
  const changed = isViewChanged(error);
  return (
    <EmptyState compact>
      <span role="alert">
        {changed
          ? "The pull request was refreshed meanwhile, so nothing was asked. Refresh, then select the lines again."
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
          <Button onClick={() => explainAgain(start)}>Try again</Button>
        )}
        <Button variant="ghost" onClick={dismiss}>
          Dismiss
        </Button>
      </Flex>
    </EmptyState>
  );
};

/** An explanation asked for with a button of the diff, which only this tab can say more of. */
const Explaining = ({
  owner,
  last: { asked, error },
}: {
  owner: AiOwner;
  last: AskedState<AiStart>;
}): ReactNode => (
  <>
    <Header
      subject={asked.body.subject}
      view={null}
      onBack={error === null ? null : () => dismissAiStart(owner, "explain")}
    />
    {error === null ? (
      <LoadingLine text="Asking…" size="sm" inline inset="sm" />
    ) : (
      <NotExplained owner={owner} start={asked} error={error} />
    )}
  </>
);

const Questions = ({ owner, pr }: { owner: AiOwner; pr: PrTab }): ReactNode => {
  const { open } = useAsks(pr);
  const explaining = useLastAiStart(owner, "explain");
  const { data, error, refetch } = useAiProvider();
  if (open !== null) return <Loaded key={open} owner={owner} pr={pr} id={open} />;
  if (explaining !== null) return <Explaining owner={owner} last={explaining} />;
  if (data === undefined) {
    if (error === null) return <LoadingLine text="Loading…" size="sm" inline inset="sm" />;
    return (
      <EmptyState compact>
        <span>{aiErrorText(error)}</span>
        <Button onClick={() => void refetch()}>Try again</Button>
      </EmptyState>
    );
  }
  if (data.provider === null) return <NotSetUp />;
  return (
    <>
      <div className={classes.fill}>
        <NothingAsked />
      </div>
      <QuestionBox owner={owner} pr={pr} />
    </>
  );
};

export const AskPanel = ({ pr }: { pr: PrTab }): ReactNode => {
  const incarnation = usePrIncarnation(pr);
  let body: ReactNode = null;
  if (pageSecret() === null) body = <NotSetUp />;
  else if (incarnation !== undefined) body = <Questions owner={{ ref: pr, incarnation }} pr={pr} />;
  return (
    <div className={classes.panel} data-ask-panel="">
      {body}
    </div>
  );
};
