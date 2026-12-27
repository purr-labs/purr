// The Inspector's Ask AI tab: the questions asked with a box for a new one, or the one that is open.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type FocusEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { ArrowLeft } from "lucide-react";
import { sva } from "styled-system/css";
import type { AiView } from "@purr/api-types";

import { Button, EmptyState, Flex, IconButton, Notice, Text, Tooltip } from "@/ui";
import { failureToast, refresh } from "../../actions.ts";
import { explainAgain, openQuestion, useAsks } from "../../ask.ts";
import { askedPlacesOf, askSubjectOf, viewStateOf } from "../../lib/aiPlaces.ts";
import { pageSecret } from "../../lib/pageSecret.ts";
import type { PrTab } from "../../lib/prRef.ts";
import { HEAD_SCOPE } from "../../lib/scope.ts";
import { useSession } from "../../queries.ts";
import { usePrIncarnation } from "../../queries/acting.ts";
import {
  aiErrorText,
  dismissAiStart,
  isConversationGone,
  isViewChanged,
  useAiConversation,
  useAiConversations,
  useAiProvider,
  useDeleteAiConversation,
  useLastAiStart,
  type AiOwner,
  type AiStart,
  type AskedState,
} from "../../queries/ai.ts";
import { openExclusiveModal } from "../../store.ts";
import { LoadingLine } from "../Spinner.tsx";
import { AiConversationView } from "./AiConversation.tsx";
import { AskAgain } from "./AskAgain.tsx";
import { Places } from "./Places.tsx";
import { QuestionBox } from "./QuestionBox.tsx";
import { QuestionList } from "./QuestionList.tsx";
import { QuestionMenu } from "./QuestionMenu.tsx";

const panelRecipe = sva({
  slots: ["panel", "header", "menu", "fill"],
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
    menu: { flex: "[1]", display: "flex", justifyContent: "flex-end" },
    fill: { flex: "[1]", minHeight: "[0]", overflowY: "auto" },
  },
});

const classes = panelRecipe();

/** What a question is about, with the way back to the others. */
const Header = ({
  subject,
  view,
  onBack,
  menu,
}: {
  subject: unknown;
  view: AiView | null;
  /** Null while there is no way back: it is being asked. */
  onBack: (() => void) | null;
  menu?: ReactNode;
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
          data-ask-back=""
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
      <div className={classes.menu}>{menu}</div>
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

const DeleteOne = ({
  owner,
  id,
  onDeleted,
}: {
  owner: AiOwner;
  id: string;
  onDeleted: () => void;
}): ReactNode => {
  const remove = useDeleteAiConversation(owner);
  return (
    <QuestionMenu
      label="More about this question"
      item="Delete"
      isBusy={remove.isPending}
      onPick={() =>
        remove.mutate(id, {
          onSuccess: onDeleted,
          onError: (reason) => failureToast("Couldn't delete the question", reason),
        })
      }
    />
  );
};

/** For whoever only asked with a button above a hunk so far, that there is more to ask about. */
const LinesHint = ({ owner }: { owner: AiOwner }): ReactNode => {
  const { data } = useAiConversations(owner.ref, owner.incarnation);
  const isAllHunks = data?.conversations.every(
    ({ subject }) => askSubjectOf(subject).from === "hunk",
  );
  return isAllHunks ? (
    <Text as="div" size="caption" tone="muted">
      To ask about specific lines, click + or drag over them.
    </Text>
  ) : null;
};

const Loaded = ({
  owner,
  pr,
  id,
  boxRef,
}: {
  owner: AiOwner;
  pr: PrTab;
  id: string;
  boxRef: Ref<HTMLTextAreaElement>;
}): ReactNode => {
  const { data, error, refetch } = useAiConversation(owner, id);
  const isGone = isConversationGone(error);
  const toQuestions = (): void => openQuestion(null, pr);
  // Deleted in another window, or since it was last looked at.
  useEffect(() => {
    if (isGone) openQuestion(null, pr);
  }, [isGone, pr]);
  if (isGone) return null;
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
      <Header
        subject={data.subject}
        view={data}
        onBack={toQuestions}
        menu={<DeleteOne owner={owner} id={id} onDeleted={toQuestions} />}
      />
      <AiConversationView
        owner={owner}
        pr={pr}
        conversation={data}
        again={(isOlder) => <AskAgain owner={owner} conversation={data} isOlder={isOlder} />}
        hint={data.last === "done" && <LinesHint owner={owner} />}
        boxRef={boxRef}
      />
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
        {aiErrorText(error)}
        {changed && " Refresh, then select the lines again."}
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

const Failed = ({ error, onAgain }: { error: Error; onAgain: () => void }): ReactNode => (
  <EmptyState compact>
    <span>{aiErrorText(error)}</span>
    <Button onClick={onAgain}>Try again</Button>
  </EmptyState>
);

/** The questions asked, and the box for a new one, which needs no list. */
const Asked = ({
  owner,
  pr,
  scrolled,
}: {
  owner: AiOwner;
  pr: PrTab;
  scrolled: RefObject<number>;
}): ReactNode => {
  const provider = useAiProvider();
  const list = useAiConversations(owner.ref, owner.incarnation);
  const questions = list.data?.conversations ?? [];
  const isSetUp = provider.data !== undefined && provider.data.provider !== null;
  let body: ReactNode;
  if (questions.length > 0) {
    body = <QuestionList owner={owner} questions={questions} scrolled={scrolled} />;
  } else if (list.data === undefined && list.error !== null) {
    body = <Failed error={list.error} onAgain={() => void list.refetch()} />;
  } else if (provider.data === undefined && provider.error !== null) {
    body = <Failed error={provider.error} onAgain={() => void provider.refetch()} />;
  } else if (list.data === undefined || provider.data === undefined) {
    body = <LoadingLine text="Loading…" size="sm" inline inset="sm" />;
  } else {
    body = isSetUp ? <NothingAsked /> : <NotSetUp />;
  }
  return (
    <>
      {questions.length > 0 ? body : <div className={classes.fill}>{body}</div>}
      {isSetUp && <QuestionBox owner={owner} pr={pr} />}
    </>
  );
};

const focusIn = (panel: HTMLElement, selector: string): boolean => {
  const found = panel.querySelector<HTMLElement>(selector);
  found?.focus();
  return found !== null;
};

/**
 * Keeps the keyboard in the panel when what had it is gone, as a question opens, closes or is
 * deleted: keys typed next would act on the diff. A question asked in the box goes on in its own.
 */
const useKeptFocus = (
  open: string | null,
): {
  panel: Ref<HTMLDivElement>;
  boxRef: Ref<HTMLTextAreaElement>;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
} => {
  const panel = useRef<HTMLDivElement>(null);
  /** What has the keyboard; an element that is removed does not say that it lost it. */
  const had = useRef<EventTarget | null>(null);
  const wasOpen = useRef(open);
  const isForBox = useRef(false);
  useLayoutEffect(() => {
    const before = wasOpen.current;
    wasOpen.current = open;
    const root = panel.current;
    if (had.current === null || document.activeElement !== document.body || root === null) return;
    if (open !== null) {
      isForBox.current = had.current instanceof HTMLTextAreaElement;
      focusIn(root, "[data-ask-back]");
    } else if (before === null || !focusIn(root, `[data-question="${CSS.escape(before)}"]`)) {
      if (!focusIn(root, "[data-question]")) focusIn(root, "textarea");
    }
  });
  const boxRef = useCallback((box: HTMLTextAreaElement | null) => {
    if (box === null || !isForBox.current) return;
    isForBox.current = false;
    if (document.activeElement?.matches("[data-ask-back]")) box.focus();
  }, []);
  return {
    panel,
    boxRef,
    onFocus: ({ target }) => {
      had.current = target;
    },
    onBlur: ({ target }) => {
      // It still has it when only the window lost it.
      if (document.activeElement !== target) had.current = null;
    },
  };
};

const Questions = ({ owner, pr }: { owner: AiOwner; pr: PrTab }): ReactNode => {
  const { open } = useAsks(pr);
  const explaining = useLastAiStart(owner, "explain");
  // Read here for the keyboard, which a row that is deleted may have.
  useAiConversations(owner.ref, owner.incarnation);
  const { panel, boxRef, onFocus, onBlur } = useKeptFocus(open);
  const scrolled = useRef(0);
  let body: ReactNode;
  if (open !== null) {
    body = <Loaded key={open} owner={owner} pr={pr} id={open} boxRef={boxRef} />;
  } else if (explaining !== null) body = <Explaining owner={owner} last={explaining} />;
  else body = <Asked owner={owner} pr={pr} scrolled={scrolled} />;
  return (
    <div ref={panel} className={classes.panel} onFocus={onFocus} onBlur={onBlur}>
      {body}
    </div>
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
