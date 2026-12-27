// Settings → AI: who answers the questions a reader asks about code. Nothing here runs or is
// looked for until the sheet is open, and nobody has to set any of it up.
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { css } from "styled-system/css";
import type {
  AiAgentInfo,
  AiApiInfo,
  AiChoice,
  AiDeletedPayload,
  AiOption,
  AiProviderInfo,
  AiSettingsPayload,
  AiTestBody,
} from "@purr/api-types";

import { Button, Flex, ListRow, Spacer, Stack, Text, TextInput } from "@/ui";
import { useDismissible } from "../lib/dismissStack.ts";
import { pageSecret } from "../lib/pageSecret.ts";
import {
  isRefused,
  takenOnce,
  useAiOptions,
  useAiSettings,
  useChangeAiSettings,
  useDeleteEverySavedQuestion,
  useLookAgain,
  useTestAiProvider,
} from "../queries/ai.ts";
import { useUi } from "../store.ts";
import { ButtonProgress, LoadingLine } from "./Spinner.tsx";

const sectionTitleClass = css({
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const sectionClass = css({
  // Clear of the sheet's sticky head when it is scrolled to.
  // oxlint-disable-next-line @pandacss/prefer-token -- the height of that head
  scrollMarginTop: "[56px]",
});

const linkClass = css({ color: "accent" });

const chevronClass = css({
  flex: "none",
  color: "text.muted",
  "[aria-expanded='true'] > &": { transform: "[rotate(90deg)]" },
});

const detailClass = css({
  overflowWrap: "anywhere",
  display: "flex",
  flexDirection: "column",
  gap: "4",
  paddingTop: "3",
  paddingBottom: "5",
  paddingInlineStart: "8",
  paddingInlineEnd: "4",
});

const fieldClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
});

const rowClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "3",
});

/** Tests a provider as it is shown. What came of it says nothing of another choice. */
const TryIt = (asked: AiTestBody): ReactNode => (
  <TryShown key={JSON.stringify(asked)} asked={asked} />
);

const TryShown = ({ asked }: { asked: AiTestBody }): ReactNode => {
  const test = useTestAiProvider();
  const problem = test.error?.message ?? (test.data?.ok === false ? test.data.message : null);
  return (
    <>
      <Button disabled={test.isPending} onClick={() => test.mutate(asked)}>
        <ButtonProgress busy={test.isPending} idleLabel="Test" busyLabel="Testing…" />
      </Button>
      {test.data?.ok === true && (
        <Text size="caption" tone="success" role="status">
          It answered.
        </Text>
      )}
      {problem !== null && (
        <Text size="caption" tone="danger" role="alert">
          {problem}
        </Text>
      )}
    </>
  );
};

const Problem = ({ error }: { error: Error | null }): ReactNode =>
  error && (
    <Text as="div" size="caption" tone="danger" role="alert">
      {error.message}
    </Text>
  );

const picksClass = css({
  display: "grid",
  gridTemplateColumns: "[repeat(auto-fit, minmax(160px, 1fr))]",
  gap: "3",
});

const pickClass = css({
  width: "full",
  height: "controlMd",
  minWidth: "[0]",
  maxWidth: "full",
  paddingInline: "3",
  font: "[inherit]",
  fontSize: "body",
  color: "text",
  background: "bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "control",
  "&:focus-visible": { borderColor: "accent", outline: "[none]" },
  "&:disabled": { opacity: "[0.5]" },
});

/** One of what a provider offers, if it offers any; null chosen is its `own` setting. */
const Pick = ({
  label,
  own,
  chosen,
  offered,
  disabled,
  onPick,
}: {
  label: string;
  own: string;
  chosen: string | null;
  /** Null while it is not known. */
  offered: readonly AiOption[] | null;
  disabled: boolean;
  onPick: (id: string | null) => void;
}): ReactNode => {
  const field = useId();
  const missing = chosen !== null && !offered?.some(({ id }) => id === chosen);
  if (offered?.length === 0 && !missing) return null;
  return (
    <div className={fieldClass}>
      <Text as="label" size="caption" htmlFor={field}>
        {label}
      </Text>
      <select
        id={field}
        className={pickClass}
        value={chosen ?? ""}
        disabled={disabled || offered === null}
        onChange={(event) => onPick(event.target.value || null)}
      >
        {(offered !== null || chosen === null) && <option value="">{own}</option>}
        {missing && (
          <option value={chosen}>
            {offered === null ? chosen : `${chosen} (no longer offered)`}
          </option>
        )}
        {offered?.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </div>
  );
};

/** `whose` setting, and which that is where it is known. */
const ownText = (whose: string, name: string | null | undefined): string =>
  name === null || name === undefined ? whose : `${whose} (${name})`;

/** The model and effort of an agent, which is started to say what it has. */
const AgentChoice = ({ info }: { info: AiAgentInfo }): ReactNode => {
  const { id, name, command, model, effort } = info;
  const asked = { provider: id, command, model };
  const { data, error, isFetching, isPlaceholderData, refetch } = useAiOptions(asked);
  const again = useLookAgain(id, command);
  const change = useChangeAiSettings();
  const pick = (choice: AiChoice): void =>
    change.mutate({
      kind: "settings",
      // The names are this command's.
      body: { choices: { [id]: choice }, agents: { [id]: { expected: command } } },
    });
  const busy = change.isPending || again.isPending;
  const looking = isFetching || again.isPending;
  const problem = error ?? again.error ?? change.error;
  const whose = `${name}'s own setting`;
  const none = data?.models.length === 0 && data.efforts.length === 0;
  if (none && model === null && effort === null) {
    return (
      <Text as="div" size="caption" tone="muted">
        {name} does not tell purr which models it has. To use another than its own, set that in{" "}
        {name} or in its command.
      </Text>
    );
  }
  return (
    <>
      <div className={picksClass}>
        <Pick
          label="Model"
          own={ownText(whose, data?.own.model)}
          chosen={model}
          offered={data?.models ?? null}
          disabled={busy}
          onPick={(picked) => pick({ model: picked })}
        />
        <Pick
          label="Effort"
          // What it told is about its own model.
          own={ownText(whose, model === null ? data?.own.effort : null)}
          chosen={effort}
          offered={isPlaceholderData ? null : (data?.efforts ?? null)}
          disabled={busy}
          onPick={(picked) => pick({ effort: picked })}
        />
      </div>
      {looking ? (
        <LoadingLine text={`Asking ${name} which models it has…`} size="sm" inline />
      ) : (
        <div className={rowClass}>
          <Problem error={problem} />
          {error === null ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={change.isPending}
              onClick={() => again.mutate(asked)}
            >
              Look again
            </Button>
          ) : (
            <Button size="sm" onClick={() => void refetch()}>
              Try again
            </Button>
          )}
        </div>
      )}
    </>
  );
};

/** Instead of the model and effort where a later purr chose them in a way this one cannot read. */
const LaterChoice = ({ info }: { info: AiProviderInfo }): ReactNode => {
  const { id, name } = info;
  const change = useChangeAiSettings();
  const agents = info.kind === "agent" ? { agents: { [id]: { expected: info.command } } } : {};
  const body = { choices: { [id]: { model: null, effort: null } }, ...agents };
  return (
    <>
      <Text as="div" size="caption" tone="muted">
        A later version of purr chose the model for {name}, in a way this one cannot read. {name}{" "}
        does not answer here until you forget that choice.
      </Text>
      <div className={rowClass}>
        <Button
          disabled={change.isPending}
          onClick={() => change.mutate({ kind: "settings", body })}
        >
          Forget that choice
        </Button>
      </div>
      <Problem error={change.error} />
    </>
  );
};

/** The effort of a model over an API. */
const ApiEffort = ({ info }: { info: AiApiInfo }): ReactNode => {
  const { data, error } = useAiOptions({ provider: info.id, command: null, model: null });
  const change = useChangeAiSettings();
  return (
    <>
      <Pick
        label="Effort"
        own={ownText("purr's own choice", data?.own.effort)}
        chosen={info.effort}
        offered={data?.efforts ?? null}
        disabled={change.isPending}
        onPick={(effort) =>
          change.mutate({ kind: "settings", body: { choices: { [info.id]: { effort } } } })
        }
      />
      <Problem error={error ?? change.error} />
    </>
  );
};

const AgentDetail = ({ info, inUse }: { info: AiAgentInfo; inUse: boolean }): ReactNode => {
  const { id, name, command, defaultCommand, installed, restricted, checkedWith } = info;
  const { model, effort, choiceKnown } = info;
  const change = useChangeAiSettings();
  const [draft, setDraft] = useState(command);
  const field = useId();
  const typed = draft.trim() === "" ? defaultCommand : draft.trim();
  const edited = typed !== command;
  const mayStart = !edited && (restricted || info.confirmed);
  return (
    <div className={detailClass}>
      <div className={fieldClass}>
        <Text as="label" size="caption" htmlFor={field}>
          Command that starts it
        </Text>
        <TextInput
          id={field}
          mono
          fullWidth
          noAutocorrect
          value={draft}
          placeholder={defaultCommand === "" ? "my-agent acp" : defaultCommand}
          onChange={(event) => setDraft(event.target.value)}
        />
        {id === "custom" && (
          <Text as="div" size="caption" tone="muted">
            Any agent that speaks the Agent Client Protocol over its standard input and output. purr
            runs the command without a shell.
          </Text>
        )}
      </div>
      {command === "" && defaultCommand !== "" && (
        <Text as="div" size="caption" tone="muted">
          A later version of purr set this command, in a way this one cannot read. {name} does not
          answer here until you set it again.
        </Text>
      )}
      {!installed && !edited && command !== "" && (
        <Text as="div" size="caption" tone="muted">
          purr did not find this on your computer.
        </Text>
      )}
      {restricted && !edited ? (
        <Text as="div" size="caption" tone="muted">
          purr gives {name} only its own tools, which read this pull request's repository.
          {checkedWith !== null &&
            ` This was tried with version ${checkedWith}; a later one could behave differently.`}
        </Text>
      ) : (
        <Text as="div" size="caption" tone="warning">
          purr cannot limit what this command does. Text in a pull request could talk the agent into
          reading your files or running commands as you.
          {!mayStart && typed !== "" && (
            // In full, however long: this is what is allowed.
            <Text as="div" size="caption" mono data-ai-command="">
              {typed}
            </Text>
          )}
        </Text>
      )}
      {!choiceKnown && command !== "" && <LaterChoice info={info} />}
      {mayStart && installed && choiceKnown && <AgentChoice info={info} />}
      <div className={rowClass}>
        {mayStart ? (
          <>
            {!inUse && choiceKnown && (
              <Button
                variant="primary"
                disabled={change.isPending || !installed}
                onClick={() =>
                  change.mutate({
                    kind: "settings",
                    body: { provider: id, agents: { [id]: { expected: command } } },
                  })
                }
              >
                Use {name}
              </Button>
            )}
            {installed && choiceKnown && <TryIt provider={id} shown={{ command, model, effort }} />}
          </>
        ) : (
          <Button
            variant="primary"
            disabled={change.isPending || typed === ""}
            onClick={() =>
              change.mutate({
                kind: "settings",
                body: { provider: id, agents: { [id]: { command: draft, confirmed: typed } } },
              })
            }
          >
            Allow this command and use it
          </Button>
        )}
        {command !== defaultCommand && (
          <Button
            variant="ghost"
            disabled={change.isPending}
            onClick={() =>
              change.mutate({ kind: "settings", body: { agents: { [id]: { command: "" } } } })
            }
          >
            {defaultCommand === "" ? "Remove the command" : "Back to purr's own command"}
          </Button>
        )}
        {inUse && <TurnOff />}
      </div>
      <Problem error={change.error} />
    </div>
  );
};

const TurnOff = (): ReactNode => {
  const change = useChangeAiSettings();
  return (
    <>
      <Button
        disabled={change.isPending}
        onClick={() => change.mutate({ kind: "settings", body: { provider: null } })}
      >
        Turn off
      </Button>
      <Problem error={change.error} />
    </>
  );
};

const ApiDetail = ({
  info,
  inUse,
  keyStorage,
}: {
  info: AiApiInfo;
  inUse: boolean;
  keyStorage: AiSettingsPayload["keyStorage"];
}): ReactNode => {
  const { id, name, keySet, models, choiceKnown } = info;
  const model = info.model ?? models[0] ?? "";
  const change = useChangeAiSettings();
  const [draft, setDraft] = useState(model);
  const keyField = useId();
  const modelField = useId();
  const modelList = useId();
  const saveKey = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const form = event.currentTarget;
    const key = new FormData(form).get("key");
    if (typeof key !== "string" || key.trim() === "") return;
    change.mutate(
      { kind: "key", provider: id, take: takenOnce(key) },
      {
        // One that was refused can be corrected. Any other may be saved by now, so it goes.
        onSettled: (_, error) => {
          if (error === null || !isRefused(error)) form.reset();
        },
      },
    );
  };
  const saveModel = (event: FormEvent): void => {
    event.preventDefault();
    change.mutate({
      kind: "settings",
      body: { choices: { [id]: { model: draft.trim() || null } } },
    });
  };
  return (
    <div className={detailClass}>
      <form className={fieldClass} onSubmit={saveKey}>
        <Text as="label" size="caption" htmlFor={keyField}>
          {keySet ? "Replace the API key" : "API key"}
        </Text>
        <div className={rowClass}>
          <TextInput
            id={keyField}
            name="key"
            type="password"
            mono
            noAutocorrect
            autoComplete="off"
            required
            // What is typed meanwhile would go with the key that was sent.
            readOnly={change.isPending}
          />
          <Button
            type="submit"
            variant={keySet ? "default" : "primary"}
            disabled={change.isPending}
          >
            Save key
          </Button>
          {keySet && (
            <Button
              disabled={change.isPending}
              onClick={() => change.mutate({ kind: "remove-key", provider: id })}
            >
              Remove key
            </Button>
          )}
        </div>
        <Text as="div" size="caption" tone="muted">
          {keyStorage === "keychain"
            ? "Kept in your system's keychain."
            : "This system has no keychain purr can use, so it is kept in a file only your account can read."}{" "}
          {name} bills you for what you ask.
        </Text>
      </form>
      {!choiceKnown && <LaterChoice info={info} />}
      {choiceKnown && (
        <>
          <form className={fieldClass} onSubmit={saveModel}>
            <Text as="label" size="caption" htmlFor={modelField}>
              Model
            </Text>
            <div className={rowClass}>
              <TextInput
                id={modelField}
                list={modelList}
                mono
                noAutocorrect
                value={draft}
                placeholder={models[0]}
                onChange={(event) => setDraft(event.target.value)}
              />
              <datalist id={modelList}>
                {models.map((suggested) => (
                  <option key={suggested} value={suggested} />
                ))}
              </datalist>
              <Button type="submit" disabled={change.isPending || draft.trim() === model}>
                Save model
              </Button>
            </div>
          </form>
          <ApiEffort info={info} />
        </>
      )}
      {keySet && (
        <div className={rowClass}>
          {inUse ? (
            <TurnOff />
          ) : (
            choiceKnown && (
              <Button
                variant="primary"
                disabled={change.isPending}
                onClick={() => change.mutate({ kind: "settings", body: { provider: id } })}
              >
                Use {name}
              </Button>
            )
          )}
          {/* What is tested is what is saved. */}
          {choiceKnown && draft.trim() === model && (
            <TryIt
              provider={id}
              shown={{ command: null, model: info.model, effort: info.effort }}
            />
          )}
        </div>
      )}
      <Problem error={change.error} />
    </div>
  );
};

const stateOf = (info: AiProviderInfo, inUse: boolean): string => {
  if (info.kind === "api" && !info.keySet) return "Needs an API key";
  if (info.kind === "agent" && info.command === "") return "";
  if (!info.choiceKnown) return "Needs a model";
  if (inUse) return "In use";
  if (info.kind === "api") return "Key saved";
  return info.installed ? "Installed" : "Not found";
};

const ProviderRow = ({
  info,
  settings,
}: {
  info: AiProviderInfo;
  settings: AiSettingsPayload;
}): ReactNode => {
  const [open, setOpen] = useState(false);
  const inUse = settings.provider === info.id;
  return (
    <div role="listitem">
      <ListRow aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} className={chevronClass} aria-hidden="true" />
        <Text>{info.name}</Text>
        <Spacer />
        <Text size="caption" tone={inUse ? "success" : "muted"}>
          {stateOf(info, inUse)}
        </Text>
      </ListRow>
      {/* Keyed by what is saved, so that a field starts from it again once it changes. */}
      {open &&
        (info.kind === "agent" ? (
          <AgentDetail key={info.command} info={info} inUse={inUse} />
        ) : (
          <ApiDetail
            key={info.model ?? ""}
            info={info}
            inUse={inUse}
            keyStorage={settings.keyStorage}
          />
        ))}
    </div>
  );
};

const Providers = (): ReactNode => {
  const { data, error, refetch } = useAiSettings();
  if (data === undefined) {
    if (error === null) return <LoadingLine text="Loading…" size="sm" inline />;
    return (
      <Flex css={{ alignItems: "center", gap: "3" }}>
        <Problem error={error} />
        <Button onClick={() => void refetch()}>Try again</Button>
      </Flex>
    );
  }
  return (
    <div role="list" aria-label="Who answers">
      {data.providers.map((info) => (
        <ProviderRow key={info.id} info={info} settings={data} />
      ))}
    </div>
  );
};

const changes = (count: number): string =>
  `Questions of ${String(count)} pull request${count === 1 ? "" : "s"}`;

/** What came of deleting every saved question. */
const deletedText = ({ left, unread }: AiDeletedPayload): string => {
  if (left === 0 && unread === 0) return "All saved questions were deleted.";
  const kept = ["The others were deleted."];
  if (left > 0) kept.push(`${changes(left)} open in another purr were kept.`);
  if (unread > 0) {
    kept.push(
      `${changes(unread)} were kept until you open it, since purr cannot tell which it is.`,
    );
  }
  return kept.join(" ");
};

const SavedQuestions = (): ReactNode => {
  const remove = useDeleteEverySavedQuestion();
  const [isAsking, setIsAsking] = useState(false);
  useDismissible(isAsking, () => setIsAsking(false));
  return (
    <div className={fieldClass}>
      <Text as="div" size="caption" tone="muted">
        Questions and answers are kept on this computer until about a week after you close their
        pull request.
      </Text>
      <div className={rowClass}>
        {isAsking ? (
          <>
            <Text size="caption">Delete the questions of every pull request?</Text>
            <Button variant="ghost" onClick={() => setIsAsking(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={remove.isPending}
              onClick={() => remove.mutate(undefined, { onSettled: () => setIsAsking(false) })}
            >
              <ButtonProgress
                busy={remove.isPending}
                idleLabel="Delete all"
                busyLabel="Deleting…"
              />
            </Button>
          </>
        ) : (
          <Button onClick={() => setIsAsking(true)}>Delete all saved questions</Button>
        )}
      </div>
      {remove.data && !isAsking && (
        <Text as="div" size="caption" tone="muted" role="status">
          {deletedText(remove.data)}
        </Text>
      )}
      <Problem error={remove.error} />
    </div>
  );
};

export const SettingsAi = (): ReactNode => {
  const root = useRef<HTMLDivElement>(null);
  const asked = useUi((state) => state.settingsSection === "ai");
  useEffect(() => {
    if (asked) root.current?.scrollIntoView({ block: "start" });
  }, [asked]);
  return (
    <div ref={root} className={sectionClass} data-settings-ai="">
      <Stack gap="4">
        <div role="heading" aria-level={3} className={sectionTitleClass}>
          AI
        </div>
        <Text as="div" size="caption" tone="muted">
          Ask about lines of a pull request, answered by an agent you have installed or over an API
          with your own key. Off until you choose one. A conversation goes on with the one it
          started with, whatever you choose later.
        </Text>
        {pageSecret() === null ? (
          <Text as="div" size="caption" tone="muted">
            To set it up, open purr from the app, or at the link it shows in the terminal.
          </Text>
        ) : (
          <>
            <Providers />
            <SavedQuestions />
          </>
        )}
        <Text as="div" size="caption" tone="muted">
          Your questions, the lines they are about, the pull request's title and description, and
          what is read to answer go to the one you choose. purr itself receives none of it.{" "}
          <a href="/legal/PRIVACY.md" target="_blank" rel="noreferrer" className={linkClass}>
            What this means
          </a>
        </Text>
      </Stack>
    </div>
  );
};
