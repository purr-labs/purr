// Who answers in purr: the provider the user chose, its model, and the API keys. The keys are in a
// credential store of their own; `ai.json` beside it holds everything else, with a random id for
// each key saved. So whether a key is there is known without asking the keychain, and a provider
// made with a key stands for as long as the id does, whichever purr replaces or removes it.
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { AiSettingsBody, AiSettingsPayload, AiTestResult, AiVendor } from "@purr/api-types";
import { z } from "zod";

import {
  createSecretStore,
  defaultIsServiceUnavailable,
  SecretStoreError,
  systemKeychain,
  type BunSecrets,
} from "../account/secrets.ts";
import { stateDir } from "../hostStorage.ts";
import { createJsonFileStore } from "../jsonFileStore.ts";
import { BadRequest } from "../scope.ts";
import { tryProvider, type AiProvider } from "./providers/provider.ts";
import { AiRefusedError } from "./refusal.ts";

export interface AiSettings {
  payload(): AiSettingsPayload;
  update(change: AiSettingsBody): Promise<void>;
  setKey(vendor: AiVendor, key: string): Promise<void>;
  removeKey(vendor: AiVendor): Promise<void>;
  /** The chosen provider; null when AI is not set up. */
  provider(): Promise<AiProvider | null>;
  /** Asks a provider one short question, chosen or not. */
  test(vendor: AiVendor): Promise<AiTestResult>;
}

const VENDORS = ["anthropic", "openai"] as const satisfies readonly AiVendor[];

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

const VERSION = 1;

const perVendor = z.partialRecord(z.enum(VENDORS), z.string()).catch({});

const savedSettings = z.object({
  version: z.literal(VERSION),
  provider: z.enum(VENDORS).nullable().catch(null),
  models: perVendor,
  /** The id of each key saved. */
  keys: perVendor,
});

type Saved = z.infer<typeof savedSettings>;

const nothingSaved = (): Saved => ({ version: VERSION, provider: null, models: {}, keys: {} });

/** The file's settings, or `newer` when a later purr wrote them. */
const decode = (raw: unknown): Saved | "newer" => {
  const parsed = savedSettings.safeParse(raw);
  if (parsed.success) return parsed.data;
  const later = z.object({ version: z.number().gt(VERSION) }).safeParse(raw);
  return later.success ? "newer" : nothingSaved();
};

/** Why `key`, trimmed, cannot be one of `vendor`'s; never with the key in it. */
const keyProblem = (vendor: AiVendor, key: string): string | null => {
  if (key.startsWith("sk-ant-oat")) {
    return "This is a Claude subscription's token, not an API key.";
  }
  if (vendor !== "anthropic" && key.startsWith("sk-ant-")) return "This is an Anthropic key.";
  if (!/^[\x21-\x7e]{16,500}$/.test(key)) return "This is not an API key.";
  return null;
};

export const createAiSettings = (
  options: {
    /** Where the settings and keys are; by default purr's own state directory. */
    dir?: string;
    /** By default the system's; null, a file only the user can read. */
    keychain?: BunSecrets | null;
    /** For tests: how providers send their requests. */
    fetch?: typeof fetch;
  } = {},
): AiSettings => {
  const dir = options.dir ?? join(stateDir(), "ai");
  const file = createJsonFileStore(join(dir, "ai.json"), { decode, empty: nothingSaved });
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

  const modelOf = ({ models }: Saved, vendor: AiVendor): string =>
    models[vendor] ?? API_PROVIDERS[vendor].models[0] ?? "";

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

  /** Saves what `change` makes of the settings, with no other purr changing them meanwhile. */
  const write = (change: (current: Saved) => Promise<Saved> | Saved): Promise<void> =>
    withKeys(() =>
      secrets.exclusive(async () => {
        const read = file.read();
        if (read.kind === "unreadable") throw new Error("the AI settings could not be read");
        if (read.data === "newer") throw new AiRefusedError("ai-settings-newer");
        file.set(await change(read.data));
      }),
    );

  const providerOf = async (vendor: AiVendor): Promise<AiProvider | null> => {
    const settings = saved();
    const id = settings.keys[vendor];
    if (id === undefined) return null;
    const key = await withKeys(() => secrets.get(vendor));
    if (key === null) return null;
    // Loaded with the first question: whoever never asks one does not wait for it.
    const { apiProvider } = await import("./providers/api.ts");
    return apiProvider({
      vendor,
      name: API_PROVIDERS[vendor].name,
      model: modelOf(settings, vendor),
      key,
      stands: () => saved().keys[vendor] === id,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  };

  return {
    payload: () => {
      const settings = saved();
      return {
        provider: settings.provider,
        providers: VENDORS.map((id) => ({
          id,
          ...API_PROVIDERS[id],
          keySet: settings.keys[id] !== undefined,
          model: modelOf(settings, id),
        })),
        keyStorage: secrets.kind,
      };
    },
    update: async ({ provider, models = {} }) => {
      for (const model of Object.values(models)) {
        if (!/^[\w.:@/-]{0,100}$/.test(model)) throw new BadRequest("This is not a model's name.");
      }
      await write((current) => {
        if (provider && current.keys[provider] === undefined) {
          throw new BadRequest(`Save an API key for ${API_PROVIDERS[provider].name} first.`);
        }
        const named = Object.entries({ ...current.models, ...models });
        return {
          ...current,
          provider: provider === undefined ? current.provider : provider,
          models: Object.fromEntries(named.filter(([, model]) => model !== "")),
        };
      });
    },
    setKey: async (vendor, typed) => {
      const key = typed.trim();
      const problem = keyProblem(vendor, key);
      if (problem !== null) throw new BadRequest(problem);
      await write(async (current) => {
        await secrets.set(vendor, key);
        return {
          ...current,
          provider: current.provider ?? vendor,
          keys: { ...current.keys, [vendor]: randomUUID() },
        };
      });
    },
    removeKey: (vendor) =>
      write(async (current) => {
        await secrets.delete(vendor);
        const { [vendor]: _removed, ...keys } = current.keys;
        const provider = current.provider === vendor ? null : current.provider;
        return { ...current, provider, keys };
      }),
    provider: async () => {
      const { provider } = saved();
      return provider === null ? null : await providerOf(provider);
    },
    test: async (vendor) => {
      const provider = await providerOf(vendor);
      if (provider !== null) return await tryProvider(provider);
      return { ok: false, message: `No API key is saved for ${API_PROVIDERS[vendor].name}.` };
    },
  };
};
