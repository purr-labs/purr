// Who answers in purr: the provider the user chose, with its model or the command that starts it,
// and the API keys. The keys are in a credential store of their own; `ai.json` beside it holds
// everything else, with a random id for each key saved, the name it is stored under. So whether a
// key is there is known without asking the keychain, and a provider made with a key stands for as
// long as the id does, whichever purr replaces or removes it.
//
// What `ai.json` says is what counts: a key is stored before its id is written there, and removed
// after. An id is in `leftover` whenever its key may be stored with nobody using it, so a purr that
// ends between the two leaves nothing that a later one does not remove.
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  AI_EFFORTS,
  AI_VENDORS,
  type AiAgentChange,
  type AiAgentId,
  type AiAnswerer,
  type AiApiInfo,
  type AiApiEffort,
  type AiChoice,
  type AiChosenPayload,
  type AiOptionsBody,
  type AiOptionsPayload,
  type AiProviderId,
  type AiSettingsBody,
  type AiSettingsPayload,
  type AiShown,
  type AiTestBody,
  type AiTestResult,
  type AiVendor,
} from "@purr/api-types";
import { z } from "zod";

import {
  createSecretStore,
  defaultIsServiceUnavailable,
  SecretStoreError,
  systemKeychain,
  type BunSecrets,
} from "../account/secrets.ts";
import { stateDir } from "../hostStorage.ts";
import { createJsonFileStore, type JsonFileSystem } from "../jsonFileStore.ts";
import { BadRequest } from "../scope.ts";
import { wordsOf } from "./agents/command.ts";
import { createIdleAgents } from "./agents/idle.ts";
import {
  AGENT_PRESETS,
  answerBytesOf,
  isInstalled,
  isRestricted,
  launchOf,
  presetOf,
  type AgentPreset,
} from "./agents/presets.ts";
import { programPath } from "./agents/programs.ts";
import { choiceProblem, effortName, isAgent, isProvider, providerId } from "./answerer.ts";
import type { AgentProviderOptions } from "./providers/acp.ts";
import { ProviderError, tryProvider, type AiProvider } from "./providers/provider.ts";
import { AiRefusedError } from "./refusal.ts";
import { traceOf } from "./trace.ts";

export interface AiSettings {
  /** The provider chosen, by name; null when AI is not set up. It starts and looks for nothing. */
  chosen(): AiChosenPayload["provider"];
  payload(): Promise<AiSettingsPayload>;
  update(change: AiSettingsBody): Promise<void>;
  setKey(vendor: AiVendor, key: string): Promise<void>;
  removeKey(vendor: AiVendor): Promise<void>;
  /**
   * Who answers `feature`: its own answerer when it has one, whether or not that can be asked, and
   * else the provider chosen for everything. Null when AI is not set up.
   */
  answerer(feature?: string): AiAnswerer | null;
  /** `answerer`, ready to be asked; null when it cannot be (`whyNot`). */
  provider(answerer: AiAnswerer): Promise<AiProvider | null>;
  /**
   * Why a provider cannot be asked now, for the reader; null when it can. `provider` may be one
   * this purr does not know. It starts and looks for nothing.
   */
  whyNot(provider: string): string | null;
  /** What there is to choose for a provider: its models, and the efforts of one of them. */
  options(asked: AiOptionsBody): Promise<AiOptionsPayload>;
  /** Asks a provider one short question, chosen or not. */
  test(asked: AiTestBody): Promise<AiTestResult>;
}

/** What the user reads of each vendor, and the models to suggest: the first is purr's choice. */
const API_PROVIDERS: Readonly<Record<AiVendor, { name: string; models: string[] }>> = {
  anthropic: {
    name: "Anthropic",
    models: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-fable-5-2"],
  },
  openai: {
    name: "OpenAI",
    models: ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna"],
  },
};

/** How much thought a model over an API gives an answer, unless the user says. */
const API_EFFORT: AiApiEffort = "medium";

const nameOf = (id: AiProviderId): string =>
  isAgent(id) ? presetOf(id).name : API_PROVIDERS[id].name;

const VERSION = 2;

/**
 * What is saved by id. Each entry is read by itself, once it is asked for. One this purr cannot
 * read, as a later one may write, stays in the file until the user sets it anew here, and what it
 * is about is not used meanwhile: to take it for none would start or ask something else. So an
 * entry with anything in it that this purr does not know cannot be read either.
 */
const byId = z.record(z.string(), z.unknown()).catch({});

const savedChoice = z.strictObject({ model: z.string().optional(), effort: z.string().optional() });
/** The user's own command of an agent, and the one they confirmed (`isConfirmed`). */
const savedAgent = z.strictObject({
  command: z.string().optional(),
  confirmed: z.string().optional(),
});
const savedAnswerer = z.strictObject({
  provider: providerId,
  model: z.string().nullable(),
  effort: z.string().nullable(),
});

const savedSettings = z.object({
  version: z.literal(VERSION),
  /** Who answers whatever has no answerer of its own in `features`. */
  provider: z.string().nullable().catch(null),
  /**
   * The `savedChoice` of each provider: the model and effort chosen for it, and its own setting
   * for one left out.
   */
  choices: byId,
  /** Who answers a feature when that is not who answers the rest: a `savedAnswerer`. */
  features: byId,
  /** The id of each vendor's key. */
  keys: byId,
  /** Ids of keys that nobody uses and that may still be stored. */
  leftover: z.array(z.string()).catch([]),
  /** The `savedAgent` of each agent that has one. */
  agents: byId,
});

type Saved = z.infer<typeof savedSettings>;

const nothingSaved = (): Saved => ({
  version: VERSION,
  provider: null,
  choices: {},
  features: {},
  keys: {},
  leftover: [],
  agents: {},
});

/** The provider chosen, if this purr knows it. */
const providerIn = ({ provider }: Saved): AiProviderId | null =>
  provider !== null && isProvider(provider) ? provider : null;

/** What is chosen for a provider; null when this purr cannot read it. */
const choiceIn = ({ choices }: Saved, id: AiProviderId): z.infer<typeof savedChoice> | null =>
  choices[id] === undefined ? {} : (savedChoice.safeParse(choices[id]).data ?? null);

/** What is set of an agent; null when this purr cannot read it. */
const agentIn = ({ agents }: Saved, id: AiAgentId): z.infer<typeof savedAgent> | null =>
  agents[id] === undefined ? {} : (savedAgent.safeParse(agents[id]).data ?? null);

/** The id of `vendor`'s key, when one is saved. */
const keyIn = ({ keys }: Saved, vendor: AiVendor): string | undefined =>
  z.string().safeParse(keys[vendor]).data;

/** What starts the agent; empty when the user is to say. */
const commandOf = (settings: Saved, { id, command }: AgentPreset): string => {
  const agent = agentIn(settings, id);
  return agent === null ? "" : (agent.command ?? command);
};

const isConfirmed = (settings: Saved, preset: AgentPreset): boolean =>
  agentIn(settings, preset.id)?.confirmed === commandOf(settings, preset);

const startsLater = ({ name }: AgentPreset): string =>
  `A later version of purr set the command that starts ${name}. Set it again first.`;

const choseLater = (id: AiProviderId): string =>
  `A later version of purr chose the model for ${nameOf(id)}. Choose it again first.`;

/** Why the agent may not be started as it is set; null when it may. */
const whyNotStart = (settings: Saved, preset: AgentPreset): string | null => {
  if (agentIn(settings, preset.id) === null) return startsLater(preset);
  const command = commandOf(settings, preset);
  if (command === "") return `Enter a command for ${preset.name} first.`;
  return isRestricted(preset, command) || isConfirmed(settings, preset)
    ? null
    : `Confirm the command that starts ${preset.name} first.`;
};

/** Settings no released purr wrote: only the keys they name matter, which are to be removed. */
const firstSettings = z.object({
  version: z.literal(1),
  keys: z.record(z.string(), z.string()).catch({}),
  leftover: z.array(z.string()).catch([]),
});

/** The file's settings, or `newer` when a later purr wrote them. */
const decode = (raw: unknown): Saved | "newer" => {
  const parsed = savedSettings.safeParse(raw);
  if (parsed.success) return parsed.data;
  const first = firstSettings.safeParse(raw);
  if (first.success) {
    const { keys, leftover } = first.data;
    return { ...nothingSaved(), leftover: [...leftover, ...Object.values(keys)] };
  }
  const later = z.object({ version: z.number().gt(VERSION) }).safeParse(raw);
  return later.success ? "newer" : nothingSaved();
};

/** What is saved of a choice once `change` is made to it. */
const choiceAfter = (
  settings: Saved,
  id: AiProviderId,
  change: AiChoice,
): { model?: string; effort?: string } => {
  const known = choiceIn(settings, id);
  // An effort alone would leave out which model it is for.
  if (known === null && change.model === undefined) throw new BadRequest(choseLater(id));
  const before = known ?? {};
  const { model = before.model } = change;
  // Another model of an agent may not have the effort chosen for the one before.
  const kept = isAgent(id) && (model ?? undefined) !== before.model ? null : before.effort;
  const { effort = kept } = change;
  return {
    ...(typeof model === "string" ? { model } : {}),
    ...(typeof effort === "string" ? { effort } : {}),
  };
};

/** Why `key`, trimmed, cannot be one of `vendor`'s; never with the key in it. */
const keyProblem = (vendor: AiVendor, key: string): string | null => {
  if (key.startsWith("sk-ant-oat")) {
    return "This is a Claude subscription's token, not an API key.";
  }
  // Each vendor would otherwise be sent the other's key. Every key of Anthropic's says so; OpenAI's
  // are the other ones that start this way.
  const anthropics = key.startsWith("sk-ant-");
  if (vendor === "openai" && anthropics) return "This is an Anthropic key.";
  if (vendor === "anthropic" && key.startsWith("sk-") && !anthropics) {
    return "This is not an Anthropic key: it may be OpenAI's.";
  }
  if (!/^[\x21-\x7e]{16,500}$/.test(key)) return "This is not an API key.";
  return null;
};

const MAX_COMMAND_CHARS = 4000;

const changedElsewhere = (what: keyof AiShown): string =>
  `The ${what} was changed in another window. Look at it again first.`;

/** What is saved of an agent once `change` is made to it. */
const agentAfter = (
  settings: Saved,
  preset: AgentPreset,
  change: AiAgentChange,
): { command?: string; confirmed?: string } => {
  const before = agentIn(settings, preset.id);
  if (change.expected !== undefined && change.expected !== commandOf(settings, preset)) {
    throw new BadRequest(changedElsewhere("command"));
  }
  if (before === null && change.command === undefined) throw new BadRequest(startsLater(preset));
  const typed = change.command?.trim() ?? before?.command ?? "";
  if (typed.length > MAX_COMMAND_CHARS || wordsOf(typed) === null) {
    throw new BadRequest(
      "This is not a command: it has a quote that is not closed, or several lines.",
    );
  }
  const command = typed === "" ? preset.command : typed;
  // What the user read and agreed to, which another window may have changed since.
  if (change.confirmed !== undefined && change.confirmed !== command) {
    throw new BadRequest("The command confirmed is not the one that is set.");
  }
  const confirmed = change.confirmed ?? before?.confirmed;
  return {
    ...(command === preset.command ? {} : { command }),
    ...(confirmed === undefined ? {} : { confirmed }),
  };
};

/** What `wait` answers, not waited for once `signal` aborts. */
const unlessOver = async <T>(wait: Promise<T>, signal: AbortSignal): Promise<T> => {
  const over = Promise.withResolvers<never>();
  const fail = (): void => over.reject(signal.reason);
  signal.addEventListener("abort", fail, { once: true });
  if (signal.aborted) fail();
  try {
    return await Promise.race([wait, over.promise]);
  } finally {
    signal.removeEventListener("abort", fail);
  }
};

export const createAiSettings = (
  options: {
    /** Where the settings and keys are; by default purr's own state directory. */
    dir?: string;
    /** By default the system's; null, a file only the user can read. */
    keychain?: BunSecrets | null;
    /** For tests: how providers send their requests. */
    fetch?: typeof fetch;
    /** Whether the desktop app started purr, which then has not the PATH of the user's terminal. */
    desktop?: boolean;
    /** For tests: where agents are looked for. */
    path?: () => Promise<string>;
    /** For tests: how `ai.json` is read and written. */
    fs?: JsonFileSystem;
  } = {},
): AiSettings => {
  const dir = options.dir ?? join(stateDir(), "ai");
  const file = createJsonFileStore(join(dir, "ai.json"), {
    decode,
    empty: nothingSaved,
    ...(options.fs ? { fs: options.fs } : {}),
  });
  const secrets = createSecretStore({
    secrets: options.keychain === undefined ? systemKeychain() : options.keychain,
    fallbackPath: join(dir, "credentials.json"),
    keychainLockPath: join(dir, "credentials.lock"),
    isServiceUnavailable: defaultIsServiceUnavailable,
  });

  const saved = (): Saved => {
    const data = file.get();
    return data === "newer" ? nothingSaved() : data;
  };

  /** The provider chosen, unless it is an agent whose command is still to be confirmed. */
  const chosenOf = (settings: Saved): AiProviderId | null => {
    const provider = providerIn(settings);
    if (provider === null || !isAgent(provider)) return provider;
    return whyNotStart(settings, presetOf(provider)) === null ? provider : null;
  };

  /** The provider with the model and effort chosen for it, as far as this purr can read them. */
  const choiceOf = (settings: Saved, provider: AiProviderId): AiAnswerer => {
    const { model = null, effort = null } = choiceIn(settings, provider) ?? {};
    return { provider, model, effort };
  };

  /** An API has no settings of its own, so purr's take the place of what is not chosen. */
  const filled = ({ provider, model, effort }: AiAnswerer): AiAnswerer =>
    isAgent(provider)
      ? { provider, model, effort }
      : {
          provider,
          model: model ?? API_PROVIDERS[provider].models[0] ?? null,
          effort: effort ?? API_EFFORT,
        };

  const answererOf = (settings: Saved, feature?: string): AiAnswerer | null => {
    const own = feature === undefined ? undefined : settings.features[feature];
    if (own !== undefined) {
      // Nobody answers in the place of one this purr does not know.
      const named = savedAnswerer.safeParse(own).data;
      return named === undefined ? null : filled(named);
    }
    const provider = chosenOf(settings);
    if (provider === null || choiceIn(settings, provider) === null) return null;
    return filled(choiceOf(settings, provider));
  };

  /** Why `id` cannot be asked as `settings` are. */
  const whyNotAsk = (settings: Saved, id: AiProviderId): string | null => {
    if (isAgent(id)) {
      const problem = whyNotStart(settings, presetOf(id));
      if (problem !== null) return problem;
    } else if (keyIn(settings, id) === undefined) {
      return `No API key is saved for ${API_PROVIDERS[id].name}.`;
    }
    return choiceIn(settings, id) === null ? choseLater(id) : null;
  };

  /** Runs `use` on the key store. The user asked for it, so one it refused before is asked again. */
  const withKeys = async <T>(use: () => Promise<T>): Promise<T> => {
    secrets.allowAgain();
    try {
      return await use();
    } catch (error) {
      if (!(error instanceof SecretStoreError)) throw error;
      // Its words are fixed, and name no key.
      console.error(`purr: ${error.message}`);
      throw new AiRefusedError("ai-keychain");
    }
  };

  /** Runs `use` with no other purr changing the settings or the keys meanwhile. */
  const locked = <T>(use: () => Promise<T>): Promise<T> => withKeys(() => secrets.exclusive(use));

  /** The settings to change, inside `locked`. */
  const current = (): Saved => {
    const read = file.read();
    if (read.kind === "unreadable") throw new Error("the AI settings could not be read");
    if (read.data === "newer") throw new AiRefusedError("ai-settings-newer");
    return read.data;
  };

  /** Removes the keys nobody uses from the store, inside `locked`. */
  const clean = async (): Promise<void> => {
    const settings = current();
    if (settings.leftover.length === 0) return;
    for (const id of settings.leftover) await secrets.delete(id);
    file.set({ ...settings, leftover: [] });
  };

  const idle = createIdleAgents();
  let path: Promise<string> | null = null;
  /** Where agents are looked for, found out when it is first needed. */
  const agentPath = (): Promise<string> =>
    (path ??= options.path?.() ?? programPath(options.desktop ?? false));

  const agentOf = (
    preset: AgentPreset,
    command: string,
    choice: Pick<AiAnswerer, "model" | "effort">,
  ): AgentProviderOptions => {
    const stands = (): boolean => {
      const settings = saved();
      return commandOf(settings, preset) === command && whyNotStart(settings, preset) === null;
    };
    return {
      name: preset.name,
      signIn: preset.signIn,
      stands,
      launch: async ({ mustStand, ...given }) => {
        const found = await unlessOver(agentPath(), given.signal);
        // That can take a while, and what comes now runs programs.
        mustStand();
        return await launchOf(preset, command, { ...given, path: found });
      },
      asksForTools: !isRestricted(preset, command),
      slowTools: preset.slowTools ?? false,
      answerBytes: answerBytesOf(preset, command),
      idle,
      ...choice,
    };
  };

  /** What each agent told of its options, by the model asked about, for the command it had then. */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: finding out starts a program; one command an agent, dropped when it is another or on request
  const told = new Map<
    AiAgentId,
    { command: string; by: Map<string | null, Promise<AiOptionsPayload>> }
  >();

  const agentTells = (
    preset: AgentPreset,
    command: string,
    model: string | null,
    again: boolean,
  ): Promise<AiOptionsPayload> => {
    let known = told.get(preset.id);
    if (known === undefined || known.command !== command || again) {
      known = { command, by: new Map() };
      told.set(preset.id, known);
    }
    const { by } = known;
    const asked = by.get(model);
    if (asked !== undefined) return asked;
    const reading = (async () => {
      try {
        const { agentOptions } = await import("./providers/acp.ts");
        const choice = { model: null, effort: null };
        // It bounds itself how long it takes to start.
        const { signal } = new AbortController();
        return await agentOptions(agentOf(preset, command, choice), model, signal);
      } catch (error) {
        by.delete(model);
        console.error("purr: reading an agent's options failed:", traceOf(error));
        throw error instanceof ProviderError ? new BadRequest(error.message) : error;
      }
    })();
    by.set(model, reading);
    return reading;
  };

  /**
   * `answerer` as it can be asked while `settings` are what they are: null without its key, or its
   * command confirmed. They are read once, so that what starts is what was checked.
   */
  const providerOf = async (
    { provider, model, effort }: AiAnswerer,
    settings: Saved,
  ): Promise<AiProvider | null> => {
    if (!isAgent(provider)) return await vendorOf(provider, { model, effort }, settings);
    const preset = presetOf(provider);
    if (whyNotStart(settings, preset) !== null) return null;
    const { agentProvider } = await import("./providers/acp.ts");
    return agentProvider(agentOf(preset, commandOf(settings, preset), { model, effort }));
  };

  const vendorOf = async (
    vendor: AiVendor,
    { model, effort }: Pick<AiAnswerer, "model" | "effort">,
    settings: Saved,
  ): Promise<AiProvider | null> => {
    const id = keyIn(settings, vendor);
    if (id === undefined) return null;
    const key = await withKeys(() => secrets.get(id));
    if (key === null) return null;
    // Loaded with the first question: whoever never asks one does not wait for it.
    const { apiProvider } = await import("./providers/api.ts");
    return apiProvider({
      vendor,
      name: API_PROVIDERS[vendor].name,
      model: model ?? "",
      effort: AI_EFFORTS.find((one) => one === effort) ?? API_EFFORT,
      key,
      stands: () => keyIn(saved(), vendor) === id,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  };

  /** Why a page that shows `shown` of `id` does not show what is set; null when it does. */
  const whyNotShown = (
    settings: Saved,
    id: AiProviderId,
    shown: Partial<AiShown>,
  ): string | null => {
    const command = isAgent(id) ? commandOf(settings, presetOf(id)) : null;
    const now: AiShown = { ...choiceOf(settings, id), command };
    for (const what of ["command", "model", "effort"] as const) {
      if (shown[what] !== undefined && shown[what] !== now[what]) return changedElsewhere(what);
    }
    return null;
  };

  return {
    chosen: () => {
      const id = answererOf(saved())?.provider;
      if (id === undefined) return null;
      return { id, name: nameOf(id) };
    },
    answerer: (feature) => answererOf(saved(), feature),
    whyNot: (id) =>
      isProvider(id) ? whyNotAsk(saved(), id) : "This version of purr does not know who answered.",
    payload: async () => {
      const found = await agentPath();
      const settings = saved();
      const choice = (id: AiProviderId): Pick<AiApiInfo, "model" | "effort" | "choiceKnown"> => {
        const { model, effort } = choiceOf(settings, id);
        return { model, effort, choiceKnown: choiceIn(settings, id) !== null };
      };
      return {
        provider: chosenOf(settings),
        providers: [
          ...AGENT_PRESETS.map((preset) => {
            const command = commandOf(settings, preset);
            return {
              kind: "agent" as const,
              id: preset.id,
              name: preset.name,
              command,
              defaultCommand: preset.command,
              installed: isInstalled(preset, command, found),
              restricted: isRestricted(preset, command),
              checkedWith: isRestricted(preset, command) ? (preset.cli?.oldest ?? null) : null,
              confirmed: isConfirmed(settings, preset),
              ...choice(preset.id),
            };
          }),
          ...AI_VENDORS.map((id) => ({
            kind: "api" as const,
            id,
            ...API_PROVIDERS[id],
            keySet: keyIn(settings, id) !== undefined,
            ...choice(id),
          })),
        ],
        keyStorage: secrets.kind,
      };
    },
    update: async ({ provider, choices = {}, agents = {} }) => {
      for (const id of providerId.options) {
        const problem = choices[id] && choiceProblem(id, choices[id]);
        if (problem) throw new BadRequest(problem);
      }
      await locked(async () => {
        const settings = current();
        const next: Saved = {
          ...settings,
          provider: provider === undefined ? settings.provider : provider,
          choices: { ...settings.choices },
          agents: { ...settings.agents },
        };
        for (const preset of AGENT_PRESETS) {
          const change = agents[preset.id];
          if (change === undefined) continue;
          next.agents[preset.id] = agentAfter(settings, preset, change);
          // They were names of the other program's.
          if (commandOf(next, preset) !== commandOf(settings, preset)) {
            delete next.choices[preset.id];
          }
        }
        for (const id of providerId.options) {
          const change = choices[id];
          if (change !== undefined) next.choices[id] = choiceAfter(next, id, change);
        }
        // Nobody answers once the command that did is removed.
        const before = providerIn(settings);
        if (provider === undefined && before !== null && isAgent(before) && agents[before]) {
          if (commandOf(next, presetOf(before)) === "") next.provider = null;
        }
        // One chosen before stays as it is, unless this is about it.
        const chosen = providerIn(next);
        if (chosen !== null && isAgent(chosen) && (provider || agents[chosen])) {
          const problem = whyNotStart(next, presetOf(chosen));
          if (problem !== null) throw new BadRequest(problem);
        } else if (provider && !isAgent(provider) && keyIn(next, provider) === undefined) {
          throw new BadRequest(`Save an API key for ${API_PROVIDERS[provider].name} first.`);
        }
        if (provider && choiceIn(next, provider) === null) {
          throw new BadRequest(choseLater(provider));
        }
        file.set(next);
      });
    },
    setKey: async (vendor, typed) => {
      const key = typed.trim();
      const problem = keyProblem(vendor, key);
      if (problem !== null) throw new BadRequest(problem);
      const id = randomUUID();
      await locked(async () => {
        const settings = current();
        file.set({ ...settings, leftover: [...settings.leftover, id] });
        await secrets.set(id, key);
        const replaced = keyIn(settings, vendor);
        file.set({
          ...settings,
          provider: settings.provider ?? vendor,
          keys: { ...settings.keys, [vendor]: id },
          leftover: [...settings.leftover, ...(replaced === undefined ? [] : [replaced])],
        });
      });
      // The new key is in use by now, so failing to remove the old one is no failure to save it:
      // the next change of a key tries again.
      await locked(clean).catch((error: unknown) => {
        console.error("purr: removing an unused API key failed:", traceOf(error));
      });
    },
    removeKey: (vendor) =>
      locked(async () => {
        const settings = current();
        const removed = keyIn(settings, vendor);
        const { [vendor]: _, ...keys } = settings.keys;
        file.set({
          ...settings,
          provider: settings.provider === vendor ? null : settings.provider,
          keys,
          leftover: [...settings.leftover, ...(removed === undefined ? [] : [removed])],
        });
        await clean();
      }),
    provider: async (answerer) => await providerOf(filled(answerer), saved()),
    options: async ({ provider: id, command, model, again = false }) => {
      const settings = saved();
      if (!isAgent(id)) {
        const models = API_PROVIDERS[id].models.map((name) => ({ id: name, name }));
        const efforts = AI_EFFORTS.map((effort) => ({ id: effort, name: effortName(effort) }));
        const own = { model: models[0]?.name ?? null, effort: effortName(API_EFFORT) };
        return { models, efforts, own };
      }
      const problem =
        whyNotShown(settings, id, { command }) ??
        whyNotStart(settings, presetOf(id)) ??
        choiceProblem(id, { model });
      if (command === null || problem !== null) throw new BadRequest(problem ?? "No command.");
      return await agentTells(presetOf(id), command, model, again);
    },
    test: async ({ provider: id, shown }) => {
      const settings = saved();
      const problem = whyNotShown(settings, id, shown) ?? whyNotAsk(settings, id);
      if (problem !== null) return { ok: false, message: problem };
      const provider = await providerOf(filled(choiceOf(settings, id)), settings);
      if (provider !== null) return await tryProvider(provider);
      return { ok: false, message: "The settings changed meanwhile. Try again." };
    },
  };
};
