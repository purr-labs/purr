// Settings → AI: who answers the questions a reader asks about code. Nothing here runs or is
// looked for until the sheet is open, and nobody has to set any of it up.
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { css } from "styled-system/css";
import type {
  AiAgentInfo,
  AiApiInfo,
  AiProviderBody,
  AiProviderInfo,
  AiSettingsPayload,
} from "@purr/api-types";

import { Button, Flex, ListRow, Spacer, Stack, Text, TextInput } from "@/ui";
import { pageSecret } from "../lib/pageSecret.ts";
import {
  isRefused,
  takenOnce,
  useAiSettings,
  useChangeAiSettings,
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

const TryIt = ({ asked }: { asked: AiProviderBody }): ReactNode => {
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

const AgentDetail = ({ info, inUse }: { info: AiAgentInfo; inUse: boolean }): ReactNode => {
  const { id, name, command, defaultCommand, installed, restricted, checkedWith } = info;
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
      <div className={rowClass}>
        {mayStart ? (
          <>
            {!inUse && (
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
            {installed && <TryIt asked={{ provider: id, expected: command }} />}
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
  const { id, name, keySet, models } = info;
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
      {keySet && (
        <div className={rowClass}>
          {inUse ? (
            <TurnOff />
          ) : (
            <Button
              variant="primary"
              disabled={change.isPending}
              onClick={() => change.mutate({ kind: "settings", body: { provider: id } })}
            >
              Use {name}
            </Button>
          )}
          {/* What is tested is what is saved. */}
          {draft.trim() === model && <TryIt asked={{ provider: id, expected: model }} />}
        </div>
      )}
      <Problem error={change.error} />
    </div>
  );
};

const stateOf = (info: AiProviderInfo, inUse: boolean): string => {
  if (inUse) return "In use";
  if (info.kind === "api") return info.keySet ? "Key saved" : "Needs an API key";
  if (info.command === "") return "";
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
          <ApiDetail key={info.model} info={info} inUse={inUse} keyStorage={settings.keyStorage} />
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
          <Providers />
        )}
        <Text as="div" size="caption" tone="muted">
          Your questions, the lines they are about, the pull request's title and the files read to
          answer go to the one you choose. purr itself receives none of it.{" "}
          <a href="/legal/PRIVACY.md" target="_blank" rel="noreferrer" className={linkClass}>
            What this means
          </a>
        </Text>
      </Stack>
    </div>
  );
};
