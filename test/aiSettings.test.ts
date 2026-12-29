// Who answers in purr, as the user set it up (`src/ai/settings.ts`): the file, the stored keys and
// what a changed key does to a provider made with the old one. The keychain is a fake.
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type {
  AiAgentId,
  AiAgentInfo,
  AiAnswerer,
  AiChoice,
  AiProviderId,
  AiShown,
  AiTestBody,
} from "@purr/api-types";

import { tryProvider, type AiProvider } from "../src/ai/providers/provider.ts";
import { AiRefusedError } from "../src/ai/refusal.ts";
import { createAiSettings, type AiSettings } from "../src/ai/settings.ts";
import type { JsonFileSystem } from "../src/jsonFileStore.ts";
import { BadRequest } from "../src/scope.ts";
import { fakeAgentCommand } from "./helpers/fakeAcpAgent.ts";
import { createFakeBunSecrets, type FakeBunSecrets } from "./helpers/fakeBunSecrets.ts";
import { fakeModelApi, type FakeRound } from "./helpers/fakeModelApi.ts";
import { tmpDir } from "./helpers/tmp.ts";

const KEY = "sk-ant-api03-first-0123456789";
const OTHER = "sk-ant-api03-other-0123456789";

const setUp = (
  t: TestContext,
  options: { keychain?: FakeBunSecrets | null; rounds?: FakeRound[] } = {},
) => {
  const dir = join(tmpDir(t, "purr-ai-settings-"), "ai");
  const { keychain = createFakeBunSecrets() } = options;
  const api = fakeModelApi("anthropic", options.rounds ?? []);
  /** Another purr on the same settings. */
  const open = (): AiSettings => createAiSettings({ dir, keychain, fetch: api.fetch });
  return { dir, keychain, open, settings: open(), requests: api.requests };
};

const filesOf = (dir: string): string =>
  existsSync(dir)
    ? readdirSync(dir)
        .map((name) => readFileSync(join(dir, name), "utf8"))
        .join("\n")
    : "";

/** The settings as a page gets them, the providers over an API alone. */
const apiOf = async (settings: AiSettings) => {
  const payload = await settings.payload();
  return { ...payload, providers: payload.providers.filter((one) => one.kind === "api") };
};

/** Who answers with the settings as they are. */
const chosenProvider = async (settings: AiSettings): Promise<AiProvider | null> => {
  const answerer = settings.answerer();
  return answerer && (await settings.provider(answerer));
};

/** What `provider` asks for. */
const modelOf = (provider: AiProvider | null) =>
  provider?.open({ instructions: "", tools: [] }).answering().model;

const agentOf = async (settings: AiSettings, id: AiAgentId): Promise<AiAgentInfo> => {
  const { providers } = await settings.payload();
  const found = providers.find((one) => one.kind === "agent" && one.id === id);
  assert.ok(found?.kind === "agent");
  return found;
};

/** What a page shows of `provider`, with `over` instead of what is set. */
const shownOf = async (
  settings: AiSettings,
  provider: AiProviderId,
  over: Partial<AiShown> = {},
): Promise<AiTestBody> => {
  const { providers } = await settings.payload();
  const info = providers.find(({ id }) => id === provider);
  assert.ok(info);
  const { model, effort } = info;
  const command = info.kind === "agent" ? info.command : null;
  return { provider, shown: { command, model, effort, ...over } };
};

/** Asks `provider` as a page that shows it as it is set has it tested. */
const tryIt = async (settings: AiSettings, provider: AiProviderId, over?: Partial<AiShown>) =>
  await settings.test(await shownOf(settings, provider, over));

/** What there is to choose for `provider`, for a page that shows it as it is set. */
const optionsOf = async (
  settings: AiSettings,
  provider: AiProviderId,
  model: string | null = null,
  again = false,
) => {
  const { shown } = await shownOf(settings, provider);
  return await settings.options({ provider, command: shown.command, model, again });
};

const refusedAs = (code: string) => (error: unknown) =>
  error instanceof AiRefusedError && error.code === code;

void test("nothing is set up, written or asked of the keychain until the user does it", async (t) => {
  const { dir, keychain, settings } = setUp(t);
  const payload = await apiOf(settings);
  assert.equal(payload.provider, null);
  assert.deepEqual(
    payload.providers.map(({ id, keySet }) => [id, keySet]),
    [
      ["anthropic", false],
      ["openai", false],
    ],
  );
  for (const { model, effort } of payload.providers)
    assert.deepEqual([model, effort], [null, null]);
  assert.equal(await chosenProvider(settings), null);
  assert.equal(existsSync(dir), false);
  assert.deepEqual(keychain?.calls, []);
});

void test("the first key chooses its provider; it is kept out of the file and the payload", async (t) => {
  const { dir, settings, open } = setUp(t);
  await settings.setKey("anthropic", ` ${KEY}\n`);
  await settings.setKey("openai", "sk-proj-0123456789012345");
  const payload = await apiOf(settings);
  assert.equal(payload.provider, "anthropic");
  assert.equal(payload.keyStorage, "keychain");
  assert.ok(payload.providers.every(({ keySet }) => keySet));
  assert.doesNotMatch(JSON.stringify(payload) + filesOf(dir), /sk-ant|sk-proj/);
  assert.equal(statSync(join(dir, "ai.json")).mode & 0o777, 0o600);
  // Another purr, or this one started again.
  assert.deepEqual(await apiOf(open()), payload);
  assert.equal((await chosenProvider(open()))?.name, "Anthropic");
});

void test("without a keychain the key is in a file only the user can read, and it says so", async (t) => {
  const { dir, settings } = setUp(t, { keychain: null });
  await settings.setKey("anthropic", KEY);
  assert.equal((await apiOf(settings)).keyStorage, "file");
  assert.equal(statSync(join(dir, "credentials.json")).mode & 0o777, 0o600);
  assert.ok(await chosenProvider(settings));
});

void test("a provider stands until its key is replaced or removed, by any purr", async (t) => {
  const { settings, open } = setUp(t);
  await settings.setKey("anthropic", KEY);
  const first = await chosenProvider(settings);
  assert.equal(first?.stands(), true);
  await settings.update({ choices: { anthropic: { model: "claude-haiku-5-5" } } });
  await settings.setKey("openai", "sk-proj-0123456789012345");
  await settings.update({ provider: "openai" });
  assert.equal(first.stands(), true, "a conversation goes on with who it started with");

  await open().setKey("anthropic", OTHER);
  assert.equal(first.stands(), false);
  await settings.update({ provider: "anthropic" });
  const second = await chosenProvider(settings);
  assert.equal(modelOf(second), "claude-haiku-5-5");
  assert.equal(second?.stands(), true);

  await open().removeKey("anthropic");
  assert.equal(second.stands(), false);
  assert.equal((await apiOf(settings)).provider, null, "nobody is chosen for the user");
  assert.equal(await chosenProvider(settings), null);
});

void test("a replaced or removed key is gone from the store", async (t) => {
  const { dir, settings } = setUp(t, { keychain: null });
  await settings.setKey("anthropic", KEY);
  assert.match(filesOf(dir), /first/);
  await settings.setKey("anthropic", OTHER);
  assert.match(filesOf(dir), /other/);
  assert.doesNotMatch(filesOf(dir), /first/);
  await settings.removeKey("anthropic");
  assert.doesNotMatch(filesOf(dir), /sk-ant/);
});

void test("what cannot be a key, a model or a choice is refused, never repeating the key", async (t) => {
  const { dir, settings, requests } = setUp(t);
  const cases: [() => Promise<unknown>, RegExp][] = [
    [() => settings.setKey("anthropic", "sk-ant-oat01-0123456789012345"), /subscription/],
    [() => settings.setKey("openai", KEY), /Anthropic/],
    [() => settings.setKey("anthropic", "sk-proj-0123456789012345"), /OpenAI/],
    [() => settings.setKey("anthropic", "sk-0123456789012345678901"), /OpenAI/],
    [() => settings.setKey("anthropic", "short"), /not an API key/],
    [() => settings.setKey("anthropic", "sk-ant-api03 with spaces 0123"), /not an API key/],
    [() => settings.setKey("anthropic", "sk-ant-api03-é0123456789012345"), /not an API key/],
    [() => settings.update({ choices: { openai: { model: "gpt 6\n" } } }), /model/],
    [() => settings.update({ choices: { openai: { model: "a b" } } }), /model/],
    [() => settings.update({ choices: { copilot: { model: "m".repeat(101) } } }), /model/],
    [() => settings.update({ choices: { openai: { effort: "huge" } } }), /effort/],
    [() => settings.update({ choices: { copilot: { effort: "a b" } } }), /effort/],
    [() => settings.update({ provider: "openai" }), /key/],
  ];
  for (const [ask, expected] of cases) {
    await assert.rejects(ask(), (error: unknown) => {
      assert.ok(error instanceof BadRequest, String(error));
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /0123/);
      return true;
    });
  }
  assert.equal(filesOf(dir), "");
  assert.equal(requests.length, 0);
});

/** `ai.json` as a full disk treats it: write number `fails`, from 1, is lost. */
const losing = (fails: number): JsonFileSystem => {
  let writes = 0;
  return {
    ...nodeFs,
    renameSync: (from, to) => {
      writes += 1;
      if (writes === fails) throw new Error("ENOSPC");
      nodeFs.renameSync(from, to);
    },
  };
};

void test("a key half saved is not used, and the one before it stands", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const fails of [1, 2]) {
    const { dir, open } = setUp(t, { keychain: null });
    const settings = open();
    await settings.setKey("anthropic", KEY);
    const before = await chosenProvider(settings);
    const full = createAiSettings({ dir, keychain: null, fs: losing(fails) });
    await assert.rejects(full.setKey("anthropic", OTHER), /ENOSPC/);
    assert.equal(before?.stands(), true);
    assert.match(filesOf(dir), /first/);
    // Whatever was left of it goes with the next change.
    await settings.setKey("openai", "sk-proj-0123456789012345");
    assert.doesNotMatch(filesOf(dir), /other/);
    assert.equal(before.stands(), true);
  }
});

void test("a key half removed is not used, and goes with the next change", async (t) => {
  t.mock.method(console, "error", () => {});
  const { dir, keychain, settings } = setUp(t);
  assert.ok(keychain);
  await settings.setKey("anthropic", KEY);
  const before = await chosenProvider(settings);
  // purr started again, with a keychain that lets nothing be changed.
  const refusing = createFakeBunSecrets({ data: keychain.data });
  refusing.failWith = new Error("User interaction is not allowed");
  const later = createAiSettings({ dir, keychain: refusing });
  await assert.rejects(later.removeKey("anthropic"), refusedAs("ai-keychain"));
  assert.equal(before?.stands(), false);
  assert.equal((await apiOf(later)).providers[0]?.keySet, false);
  assert.match(readFileSync(join(dir, "ai.json"), "utf8"), /"leftover": \[\n/);
  await settings.removeKey("anthropic");
  assert.match(readFileSync(join(dir, "ai.json"), "utf8"), /"leftover": \[\]/);
});

void test("a key file that cannot be read is neither emptied nor taken for empty", async (t) => {
  t.mock.method(console, "error", () => {});
  const { dir, settings } = setUp(t, { keychain: null });
  await settings.setKey("anthropic", KEY);
  await settings.setKey("openai", "sk-proj-0123456789012345");
  const file = join(dir, "credentials.json");
  const away = `${file}.away`;
  // A directory in its place: there, and read by nobody, root included.
  nodeFs.renameSync(file, away);
  nodeFs.mkdirSync(file);
  await assert.rejects(settings.setKey("openai", "sk-proj-another-0123456789"));
  await assert.rejects(settings.removeKey("anthropic"));
  nodeFs.rmdirSync(file);
  nodeFs.renameSync(away, file);
  assert.match(readFileSync(file, "utf8"), /first.*\n.*sk-proj-0123/);
  await settings.removeKey("anthropic");
  assert.doesNotMatch(readFileSync(file, "utf8"), /first/);
  assert.ok((await apiOf(settings)).providers[1]?.keySet);

  // Not JSON: a removal cannot tell what is in it, a new key replaces it.
  writeFileSync(file, "{");
  await assert.rejects(settings.removeKey("openai"), refusedAs("ai-keychain"));
  await settings.setKey("anthropic", OTHER);
  assert.match(readFileSync(file, "utf8"), /other/);
});

void test("a key replaced while its provider was being made is not sent", async (t) => {
  t.mock.method(console, "error", () => {});
  const { settings, open, requests } = setUp(t, { rounds: [{ text: "OK" }] });
  await settings.setKey("anthropic", KEY);
  const provider = await chosenProvider(settings);
  assert.ok(provider);
  await open().setKey("anthropic", OTHER);
  assert.deepEqual(await tryProvider(provider), {
    ok: false,
    message: "The API key for Anthropic was replaced or removed.",
  });
  assert.equal(requests.length, 0);
});

void test("where keys are kept is told as it is now, whichever purr changed it", async (t) => {
  t.mock.method(console, "error", () => {});
  const { dir, settings } = setUp(t);
  assert.equal((await apiOf(settings)).keyStorage, "keychain");
  const none = createFakeBunSecrets();
  none.failWith = new Error("no secret service");
  await createAiSettings({ dir, keychain: none }).setKey("anthropic", KEY);
  assert.equal((await apiOf(settings)).keyStorage, "file");
});

void test("each provider remembers its own model and effort; null is its own setting", async (t) => {
  const { settings, open } = setUp(t);
  await settings.setKey("anthropic", KEY);
  await settings.update({
    provider: "copilot",
    choices: {
      copilot: { model: "a[1m]", effort: "high" },
      anthropic: { model: "claude-sonnet-5-6", effort: "low" },
    },
  });
  const copilot = { provider: "copilot", model: "a[1m]", effort: "high" };
  assert.deepEqual(settings.answerer(), copilot);
  await settings.update({ provider: "anthropic" });
  assert.deepEqual(settings.answerer(), {
    provider: "anthropic",
    model: "claude-sonnet-5-6",
    effort: "low",
  });
  await settings.update({ provider: "copilot" });
  assert.deepEqual(open().answerer(), copilot);
  assert.deepEqual(
    [(await agentOf(settings, "copilot")).model, (await agentOf(settings, "copilot")).effort],
    ["a[1m]", "high"],
  );
  // What is left out stays.
  await settings.update({ choices: { copilot: { effort: "low" } } });
  assert.deepEqual(settings.answerer(), { provider: "copilot", model: "a[1m]", effort: "low" });
  await settings.update({
    provider: "anthropic",
    choices: { anthropic: { model: null, effort: null } },
  });
  const { models, model, effort } = (await apiOf(settings)).providers[0] ?? {};
  assert.deepEqual([model, effort], [null, null]);
  // An API has no setting of its own: purr says which.
  assert.deepEqual(settings.answerer(), {
    provider: "anthropic",
    model: models?.[0],
    effort: "medium",
  });
});

/** `ai.json` with a feature answered by another than everything else, as a later purr sets it. */
const walkBy = (dir: string, answerer: AiAnswerer | null): void => {
  const file = join(dir, "ai.json");
  const saved: Record<string, unknown> = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...saved, features: { walk: answerer } }));
};

const TERRA: AiAnswerer = { provider: "openai", model: "gpt-6.1-terra", effort: "low" };

void test("a feature's own answerer wins, and an unrelated change keeps it", async (t) => {
  const { dir, settings, open } = setUp(t);
  await settings.setKey("anthropic", KEY);
  await settings.setKey("openai", "sk-proj-0123456789012345");
  walkBy(dir, TERRA);
  const later = open();
  assert.deepEqual(later.answerer("walk"), TERRA);
  assert.equal(later.answerer("ask")?.provider, "anthropic");
  // Nobody answers in the place of one that cannot be read in full.
  for (const unread of [{ ...TERRA, speed: "fast" }, null]) {
    walkBy(dir, unread);
    assert.equal(open().answerer("walk"), null);
  }
  walkBy(dir, TERRA);
  assert.equal(modelOf(await later.provider(TERRA)), "gpt-6.1-terra");
  await later.update({ choices: { openai: { model: "gpt-6-luna" } } });
  assert.deepEqual(open().answerer("walk"), TERRA);
});

void test("what a later purr saved is kept, and spoils nothing beside it", async (t) => {
  const { dir, settings, open } = setUp(t);
  await settings.setKey("anthropic", KEY);
  await settings.update({
    provider: "copilot",
    choices: { copilot: { model: "mine" } },
    agents: { codex: { command: "mine", confirmed: "mine" } },
  });
  const file = join(dir, "ai.json");
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  const later = { provider: "newer", model: 7 };
  const saved = read();
  for (const field of ["choices", "features", "keys", "agents"]) saved[field].newer = later;
  saved.features.walk = TERRA;
  writeFileSync(file, JSON.stringify(saved));

  const one = open();
  assert.equal(one.answerer()?.model, "mine");
  assert.deepEqual(one.answerer("walk"), TERRA);
  assert.equal(one.answerer("newer"), null, "nobody else answers in its place");
  assert.equal((await agentOf(one, "codex")).command, "mine");
  assert.equal((await apiOf(one)).providers[0]?.keySet, true);
  await one.update({ choices: { copilot: { effort: "low" } } });
  await one.setKey("openai", "sk-proj-0123456789012345");
  await one.removeKey("openai");
  for (const field of ["choices", "features", "keys", "agents"]) {
    assert.deepEqual(read()[field].newer, later, field);
  }
  assert.deepEqual(one.answerer(), { provider: "copilot", model: "mine", effort: "low" });
});

void test("a provider only a later purr knows answers nothing here, and stays chosen there", async (t) => {
  const { dir, settings, open } = setUp(t);
  await settings.update({ provider: "copilot" });
  const file = join(dir, "ai.json");
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...read(), provider: "newer" }));
  const one = open();
  assert.equal(one.chosen(), null);
  assert.equal((await one.payload()).provider, null);
  await one.update({ choices: { copilot: { effort: "low" } } });
  assert.equal(read().provider, "newer");
  // Saving a key chooses its provider only when nobody is.
  for (const key of [KEY, OTHER]) await one.setKey("anthropic", key);
  assert.equal(read().provider, "newer");
  assert.equal(one.chosen(), null);
  await one.update({ provider: "anthropic" });
  assert.equal(one.chosen()?.id, "anthropic");
});

for (const later of [
  { command: "my-copilot", confirmed: { by: "newer" } },
  { launch: ["my-copilot"] },
  null,
]) {
  void test(`an agent a later purr set in a way of its own is not started with another command: ${JSON.stringify(later)}`, async (t) => {
    const { dir, settings, open } = setUp(t);
    const file = join(dir, "ai.json");
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    await settings.update({ provider: "copilot" });
    writeFileSync(file, JSON.stringify({ ...read(), agents: { copilot: later } }));
    const one = open();
    assert.equal(one.chosen(), null);
    assert.equal(one.answerer(), null);
    const named = { provider: "copilot", model: null, effort: null } as const;
    assert.equal(await one.provider(named), null);
    assert.match(one.whyNot("copilot") ?? "", /later version of purr/);
    const { command, defaultCommand, confirmed } = await agentOf(one, "copilot");
    assert.deepEqual([command, confirmed], ["", false]);
    assert.equal((await tryIt(one, "copilot")).ok, false);
    await assert.rejects(optionsOf(one, "copilot"), /later version of purr/);
    // Only a command given for it takes its place.
    await one.update({ choices: { copilot: { effort: "low" } } });
    const expected = { copilot: { expected: "" } };
    await assert.rejects(one.update({ agents: expected }), /later version of purr/);
    await assert.rejects(one.update({ provider: "copilot" }), /later version of purr/);
    assert.deepEqual(read().agents.copilot, later);
    await one.update({ agents: { copilot: { command: "" } } });
    assert.equal((await agentOf(one, "copilot")).command, defaultCommand);
    assert.equal(one.answerer()?.provider, "copilot");
  });
}

for (const later of [{ model: { name: "newer" } }, { profile: "newer" }, null]) {
  void test(`a model a later purr chose in a way of its own is not replaced by another: ${JSON.stringify(later)}`, async (t) => {
    const { dir, settings, open, requests } = setUp(t, { rounds: [{ text: "OK" }] });
    const file = join(dir, "ai.json");
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    await settings.setKey("anthropic", KEY);
    writeFileSync(file, JSON.stringify({ ...read(), choices: { anthropic: later } }));
    const one = open();
    assert.equal(one.answerer(), null);
    assert.equal((await apiOf(one)).providers[0]?.choiceKnown, false);
    assert.match(one.whyNot("anthropic") ?? "", /later version of purr/);
    assert.equal((await tryIt(one, "anthropic")).ok, false);
    assert.equal(requests.length, 0);
    // What there is to choose is still told, to choose anew from.
    assert.ok((await optionsOf(one, "anthropic")).models.length > 0);
    await one.setKey("openai", "sk-proj-0123456789012345");
    // An effort alone does not say which model takes its place.
    const effort = { choices: { anthropic: { effort: "low" } } };
    await assert.rejects(one.update(effort), /later version of purr/);
    await assert.rejects(one.update({ provider: "anthropic" }), /later version of purr/);
    assert.deepEqual(read().choices.anthropic, later);
    await one.update({ choices: { anthropic: { model: null, effort: null } } });
    assert.equal(one.answerer()?.provider, "anthropic");
    assert.equal((await apiOf(one)).providers[0]?.choiceKnown, true);
  });
}

void test("a feature whose provider lost its key is not answered by another", async (t) => {
  const { dir, settings, open } = setUp(t);
  await settings.setKey("anthropic", KEY);
  await settings.setKey("openai", "sk-proj-0123456789012345");
  walkBy(dir, TERRA);
  await open().removeKey("openai");
  assert.deepEqual(open().answerer("walk"), TERRA);
  assert.equal(await open().provider(TERRA), null);
});

void test("another command forgets the agent's model and effort", async (t) => {
  const { settings } = setUp(t);
  const chosen = async () => {
    const { model, effort } = await agentOf(settings, "codex");
    return [model, effort];
  };
  await settings.update({ choices: { codex: { model: "a", effort: "high" } } });
  const { command } = await agentOf(settings, "codex");
  await settings.update({ agents: { codex: { confirmed: command } } });
  assert.deepEqual(await chosen(), ["a", "high"]);
  await settings.update({ agents: { codex: { command: "mine", confirmed: "mine" } } });
  assert.deepEqual(await chosen(), [null, null]);
  await settings.update({ choices: { codex: { model: "b" } } });
  await settings.update({ agents: { codex: { command: " mine " } } });
  assert.deepEqual(await chosen(), ["b", null], "the same command as before");
  await settings.update({ agents: { codex: { command: "" } } });
  assert.deepEqual(await chosen(), [null, null]);
});

void test("another model of an agent goes with its own effort, unless one is named", async (t) => {
  const { settings } = setUp(t);
  await settings.setKey("openai", "sk-proj-0123456789012345");
  const after = async (id: "codex" | "openai", choice: AiChoice) => {
    await settings.update({ provider: id, choices: { [id]: choice } });
    const { model, effort } = settings.answerer() ?? {};
    return [model, effort];
  };
  assert.deepEqual(await after("codex", { model: "large", effort: "high" }), ["large", "high"]);
  assert.deepEqual(await after("codex", { model: "large" }), ["large", "high"]);
  assert.deepEqual(await after("codex", { model: "small" }), ["small", null]);
  assert.deepEqual(await after("codex", { model: "large", effort: "low" }), ["large", "low"]);
  assert.deepEqual(await after("codex", { model: null }), [null, null]);
  // Every model over an API takes the same ones.
  await after("openai", { model: "gpt-6-luna", effort: "low" });
  assert.deepEqual(await after("openai", { model: "gpt-6.3-astra" }), ["gpt-6.3-astra", "low"]);
});

void test("whyNot says what is missing", async (t) => {
  const { settings } = setUp(t);
  assert.match(settings.whyNot("anthropic") ?? "", /No API key is saved for Anthropic/);
  assert.match(settings.whyNot("antigravity") ?? "", /Confirm the command/);
  assert.match(settings.whyNot("custom") ?? "", /Enter a command/);
  assert.match(settings.whyNot("custom-2") ?? "", /does not know/);
  await settings.setKey("anthropic", KEY);
  assert.equal(settings.whyNot("anthropic"), null);
  assert.equal(settings.whyNot("codex"), null);
});

void test("the keys of settings from before this version are removed, and nothing else is kept", async (t) => {
  const { dir, settings, open } = setUp(t, { keychain: null });
  await settings.setKey("anthropic", KEY);
  const file = join(dir, "ai.json");
  const { keys }: { keys: Record<string, string> } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(
    file,
    JSON.stringify({ version: 1, provider: "anthropic", models: {}, keys, leftover: [] }),
  );
  const later = open();
  assert.equal(later.answerer(), null);
  assert.equal((await apiOf(later)).providers[0]?.keySet, false);
  await later.setKey("openai", "sk-proj-0123456789012345");
  assert.doesNotMatch(filesOf(dir), /sk-ant/);
});

void test("a keychain that refuses is told as such, changes nothing, and is asked again", async (t) => {
  t.mock.method(console, "error", () => {});
  const { dir, keychain, settings } = setUp(t);
  await settings.setKey("anthropic", KEY);
  assert.ok(keychain);
  // purr started again: it has not read the keychain yet.
  const refusing = createFakeBunSecrets({ data: keychain.data });
  const later = createAiSettings({ dir, keychain: refusing });
  refusing.failWith = new Error("User interaction is not allowed");
  await assert.rejects(chosenProvider(later), refusedAs("ai-keychain"));
  await assert.rejects(later.setKey("anthropic", OTHER), refusedAs("ai-keychain"));
  assert.equal((await apiOf(later)).provider, "anthropic");
  const before = await chosenProvider(settings);
  refusing.failWith = undefined;
  assert.ok(await chosenProvider(later));
  assert.equal(before?.stands(), true, "the key in use was not replaced");
});

void test("a newer purr's settings are left alone", async (t) => {
  const { dir, settings } = setUp(t);
  await settings.setKey("anthropic", KEY);
  const file = join(dir, "ai.json");
  const newer = JSON.stringify({ version: 3, provider: "someone" });
  writeFileSync(file, newer);
  assert.equal((await apiOf(settings)).provider, null);
  assert.equal(await chosenProvider(settings), null);
  for (const change of [
    () => settings.update({ provider: null }),
    () => settings.setKey("anthropic", OTHER),
    () => settings.removeKey("anthropic"),
  ]) {
    await assert.rejects(change(), refusedAs("ai-settings-newer"));
  }
  assert.equal(readFileSync(file, "utf8"), newer);
});

void test("trying a provider asks it one short question, whoever is chosen", async (t) => {
  const { settings, requests } = setUp(t, {
    rounds: [
      { text: "OK" },
      { fails: { status: 401, error: { type: "authentication_error", message: KEY } } },
    ],
  });
  assert.deepEqual(await tryIt(settings, "anthropic"), {
    ok: false,
    message: "No API key is saved for Anthropic.",
  });
  await settings.setKey("anthropic", KEY);
  await settings.update({ provider: null });
  assert.deepEqual(await tryIt(settings, "anthropic"), { ok: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.headers.get("x-api-key"), KEY);
  assert.deepEqual(await tryIt(settings, "anthropic"), {
    ok: false,
    message: "Anthropic refused the API key. Check it in settings.",
  });
});

void test("an agent held to purr's tools can be chosen as it is, any other once confirmed", async (t) => {
  const { settings, open } = setUp(t);
  await settings.update({ provider: "claude-code" });
  assert.equal((await settings.payload()).provider, "claude-code");
  assert.deepEqual(settings.chosen(), { id: "claude-code", name: "Claude Code" });
  assert.equal((await chosenProvider(settings))?.name, "Claude Code");

  const { command, restricted, confirmed, checkedWith } = await agentOf(settings, "antigravity");
  assert.deepEqual([restricted, confirmed, checkedWith], [false, false, null]);
  assert.equal((await agentOf(settings, "claude-code")).checkedWith, "2.1.358");
  await assert.rejects(settings.update({ provider: "antigravity" }), /Confirm the command/);
  await assert.rejects(
    settings.update({ provider: "antigravity", agents: { antigravity: { confirmed: "other" } } }),
    /not the one that is set/,
  );
  assert.equal((await settings.payload()).provider, "claude-code");
  await settings.update({
    provider: "antigravity",
    agents: { antigravity: { confirmed: command } },
  });
  assert.equal((await chosenProvider(open()))?.name, "Antigravity");
});

void test("who answers says how much of an answer its model is shown", async (t) => {
  const { settings } = setUp(t);
  await settings.setKey("anthropic", KEY);
  await settings.update({ provider: "copilot" });
  const bytesOf = async (provider: AiProviderId) =>
    (await settings.provider({ provider, model: null, effort: null }))?.answerBytes;
  assert.equal(await bytesOf("copilot"), 20_000);
  await settings.update({
    agents: { copilot: { command: "my-copilot", confirmed: "my-copilot" } },
  });
  assert.equal(await bytesOf("copilot"), 10_000);
  // Nothing comes between purr and an API.
  assert.equal(await bytesOf("anthropic"), undefined);
});

void test("another command needs its own confirmation, whoever is chosen", async (t) => {
  const { settings } = setUp(t);
  const own = (await agentOf(settings, "codex")).command;
  await settings.update({ provider: "codex" });
  await assert.rejects(settings.update({ agents: { codex: { command: "mine" } } }), /Confirm/);
  assert.equal((await agentOf(settings, "codex")).command, own);
  await settings.update({ agents: { codex: { command: " mine --x ", confirmed: "mine --x" } } });
  const mine = await agentOf(settings, "codex");
  assert.equal(mine.command, "mine --x");
  assert.equal(mine.defaultCommand, own);
  assert.deepEqual([mine.restricted, mine.confirmed, mine.checkedWith], [false, true, null]);
  await assert.rejects(settings.update({ agents: { codex: { command: "mine --y" } } }), /Confirm/);
  // purr's own again.
  await settings.update({ agents: { codex: { command: "" } } });
  assert.equal((await agentOf(settings, "codex")).restricted, true);
  // What is not chosen may wait for its confirmation.
  await settings.update({ agents: { custom: { command: "mine" } } });
  assert.equal((await agentOf(settings, "custom")).confirmed, false);
  await assert.rejects(settings.update({ provider: "custom" }), /Confirm/);
  await assert.rejects(
    settings.update({ agents: { custom: { command: 'mine "x' } } }),
    /not a command/,
  );
});

void test("a page that shows another command than the one set neither uses nor tests it", async (t) => {
  const { settings } = setUp(t);
  const command = `${process.execPath} -e 0`;
  await settings.update({ agents: { custom: { command, confirmed: command } } });
  const use = (expected: string) =>
    settings.update({ provider: "custom", agents: { custom: { expected } } });
  await assert.rejects(use("another"), /changed in another window/);
  assert.equal(settings.chosen(), null);
  assert.deepEqual(await tryIt(settings, "custom", { command: "another" }), {
    ok: false,
    message: "The command was changed in another window. Look at it again first.",
  });
  await use(command);
  assert.equal(settings.chosen()?.id, "custom");
});

void test("a command another purr sets while the one shown is being tested is not run", async (t) => {
  const { dir, settings, keychain } = setUp(t);
  const ran = join(dir, "ran");
  const theirs = `/bin/sh -c "touch ${ran}"`;
  const shown = "/bin/true";
  await settings.update({ agents: { custom: { command: shown, confirmed: shown } } });
  const file = join(dir, "ai.json");
  const before = readFileSync(file, "utf8");
  await settings.update({ agents: { custom: { command: theirs, confirmed: theirs } } });
  const after = readFileSync(file, "utf8");
  writeFileSync(file, before);
  // The other purr's change lands once the settings were looked at for this test.
  let looks = 0;
  const reading = createAiSettings({
    dir,
    keychain,
    fs: {
      ...nodeFs,
      statSync: (path, options) => {
        looks += 1;
        if (looks === 2) writeFileSync(file, after);
        return nodeFs.statSync(path, options);
      },
    },
  });
  reading.chosen();
  looks = 0;
  await reading.test({
    provider: "custom",
    shown: { command: shown, model: null, effort: null },
  });
  assert.equal(existsSync(ran), false);
});

void test("another model than the one shown is not tested in its place", async (t) => {
  const { settings, requests } = setUp(t, { rounds: [{ text: "OK" }] });
  await settings.setKey("anthropic", KEY);
  await settings.update({ choices: { anthropic: { model: "theirs" } } });
  assert.deepEqual(await tryIt(settings, "anthropic", { model: "shown" }), {
    ok: false,
    message: "The model was changed in another window. Look at it again first.",
  });
  assert.equal(requests.length, 0);
  assert.deepEqual(await tryIt(settings, "anthropic"), { ok: true });
});

void test("an agent is not tested with another model or effort than those shown", async (t) => {
  const { settings } = setUp(t);
  const agent = countedAgent(tmpDir(t, "purr-ai-bin-"), "options");
  const { command } = agent;
  await settings.update({
    agents: { custom: { command, confirmed: command } },
    choices: { custom: { model: "large", effort: "high" } },
  });
  for (const [over, what] of [
    [{ model: null }, "model"],
    [{ model: "small" }, "model"],
    [{ effort: null }, "effort"],
  ] as const) {
    assert.deepEqual(await tryIt(settings, "custom", over), {
      ok: false,
      message: `The ${what} was changed in another window. Look at it again first.`,
    });
  }
  assert.equal(agent.starts(), 0);
  assert.deepEqual(await tryIt(settings, "custom"), { ok: true });
  assert.equal(agent.starts(), 1);
});

void test("another command than the one shown is not started to say what it has", async (t) => {
  const { settings, open } = setUp(t);
  const bin = tmpDir(t, "purr-ai-bin-");
  const [shown, theirs] = [countedAgent(bin, "options"), countedAgent(bin, "ready")];
  const set = (by: AiSettings, { command }: typeof shown) =>
    by.update({ agents: { custom: { command, confirmed: command } } });
  await set(settings, shown);
  await set(open(), theirs);
  const asked = { provider: "custom", command: shown.command, model: null } as const;
  for (const again of [false, true]) {
    await assert.rejects(settings.options({ ...asked, again }), (error: unknown) => {
      assert.ok(error instanceof BadRequest);
      assert.match(error.message, /command was changed in another window/);
      return true;
    });
  }
  assert.deepEqual([shown.starts(), theirs.starts()], [0, 0]);
  // Nor is what one has chosen for the other.
  const choices = { custom: { model: "large" } };
  const agents = { custom: { expected: shown.command } };
  await assert.rejects(settings.update({ choices, agents }), /changed in another window/);
  assert.equal((await agentOf(settings, "custom")).model, null);
});

void test("removing the command that answers leaves nobody chosen", async (t) => {
  const { settings } = setUp(t);
  await settings.update({
    provider: "custom",
    agents: { custom: { command: "mine", confirmed: "mine" } },
  });
  await settings.update({ agents: { custom: { command: "" } } });
  assert.equal((await settings.payload()).provider, null);
  // One of purr's goes back to its own command, and stays.
  await settings.update({
    provider: "codex",
    agents: { codex: { command: "mine", confirmed: "mine" } },
  });
  await settings.update({ agents: { codex: { command: "" } } });
  assert.equal((await settings.payload()).provider, "codex");
});

void test("an agent that is not confirmed is never started, chosen or not", async (t) => {
  const { dir, settings } = setUp(t);
  const ran = join(dir, "ran");
  const command = `/bin/sh -c "touch ${ran}"`;
  assert.deepEqual(await tryIt(settings, "custom"), {
    ok: false,
    message: "Enter a command for Custom agent first.",
  });
  await settings.update({ agents: { custom: { command } } });
  assert.deepEqual(await tryIt(settings, "custom"), {
    ok: false,
    message: "Confirm the command that starts Custom agent first.",
  });
  // As if a purr with another list of what is held had chosen it.
  const file = join(dir, "ai.json");
  writeFileSync(
    file,
    JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), provider: "custom" }),
  );
  assert.equal(await chosenProvider(settings), null);
  assert.equal((await settings.payload()).provider, null);
  assert.equal(settings.chosen(), null);
  assert.equal(existsSync(ran), false);
  // Changing something else is no reason to refuse.
  await settings.update({ choices: { openai: { model: "gpt-7" } } });
});

void test("a command changed since is not started, while its program is looked for or before", async (t) => {
  t.mock.method(console, "error", () => {});
  const dir = join(tmpDir(t, "purr-ai-settings-"), "ai");
  const path = Promise.withResolvers<string>();
  const looked = Promise.withResolvers<void>();
  const open = (): AiSettings =>
    createAiSettings({
      dir,
      keychain: createFakeBunSecrets(),
      path: async () => {
        looked.resolve();
        return await path.promise;
      },
    });
  const settings = open();
  // Even asking it for its version is running it.
  const bin = tmpDir(t, "purr-ai-bin-");
  const ran = join(bin, "ran");
  writeFileSync(join(bin, "copilot"), `#!/bin/sh\n/bin/touch ${ran}\n`, { mode: 0o755 });
  await settings.update({ provider: "copilot" });
  const provider = await chosenProvider(settings);
  assert.ok(provider);
  assert.equal(provider.stands(), true);
  const tried = tryProvider(provider);
  const { command } = await agentOf(setUp(t).settings, "copilot");
  const read = assert.rejects(
    settings.options({ provider: "copilot", command, model: null }),
    /The command that starts GitHub Copilot was changed/,
  );
  await looked.promise;
  // Another purr sets another one meanwhile.
  const other = { command: "/bin/true", confirmed: "/bin/true" };
  await open().update({ agents: { copilot: other } });
  assert.equal(provider.stands(), false);
  path.resolve(bin);
  assert.deepEqual(await tried, {
    ok: false,
    message: "The command that starts GitHub Copilot was changed.",
  });
  await read;
  assert.equal(existsSync(ran), false);
  // Set back, it is the same one again.
  await settings.update({ agents: { copilot: { command: "" } } });
  assert.equal(provider.stands(), true);
  await settings.update({ provider: null });
  assert.equal(provider.stands(), true, "whoever is chosen, it is the same command");
});

void test("a stop does not wait for the user's shell to say where programs are", async (t) => {
  const settings = createAiSettings({
    dir: join(tmpDir(t, "purr-ai-settings-"), "ai"),
    keychain: createFakeBunSecrets(),
    path: () => new Promise(() => {}),
  });
  await settings.update({ provider: "claude-code" });
  const session = (await chosenProvider(settings))?.open({ instructions: "", tools: [] });
  assert.ok(session);
  const before = performance.now();
  for await (const event of session.turn({ prompt: "Hi?", signal: AbortSignal.timeout(50) })) {
    assert.fail(event.kind);
  }
  assert.ok(performance.now() - before < 1000);
});

void test("trying an agent starts it and asks it", async (t) => {
  t.mock.method(console, "error", () => {});
  const { settings } = setUp(t);
  const command = fakeAgentCommand();
  await settings.update({ agents: { custom: { command, confirmed: command } } });
  assert.equal((await agentOf(settings, "custom")).installed, true);
  assert.deepEqual(await tryIt(settings, "custom"), { ok: true });
  const signedOut = fakeAgentCommand("signed-out");
  await settings.update({ agents: { custom: { command: signedOut, confirmed: signedOut } } });
  assert.deepEqual(await tryIt(settings, "custom"), {
    ok: false,
    message: "Custom agent is not signed in. Sign in to it in a terminal.",
  });
});

/** A command that starts the fake agent, and a line in a file for each time it was. */
const countedAgent = (dir: string, start: Parameters<typeof fakeAgentCommand>[0]) => {
  const log = join(dir, `starts-${String(start)}`);
  const program = join(dir, `agent-${String(start)}`);
  writeFileSync(program, `#!/bin/sh\necho x >> ${log}\nexec ${fakeAgentCommand(start)}\n`, {
    mode: 0o755,
  });
  const starts = (): number =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0;
  return { command: program, starts };
};

void test("what an agent has to choose from is read once, until its command changes", async (t) => {
  const { settings } = setUp(t);
  const bin = tmpDir(t, "purr-ai-bin-");
  const agent = countedAgent(bin, "options");
  const { command } = agent;
  await assert.rejects(optionsOf(settings, "custom"), /Enter a command/);
  await settings.update({ agents: { custom: { command } } });
  await assert.rejects(optionsOf(settings, "custom"), /Confirm the command/);
  assert.equal(agent.starts(), 0);
  await settings.update({ agents: { custom: { confirmed: command } } });
  const [first, second] = await Promise.all([
    optionsOf(settings, "custom"),
    optionsOf(settings, "custom"),
  ]);
  assert.deepEqual(first, second);
  assert.deepEqual(
    [first.models.map(({ name }) => name), first.own],
    [["Small", "Large"], { model: "Small", effort: "Low" }],
  );
  assert.deepEqual(await optionsOf(settings, "custom"), first);
  assert.equal(agent.starts(), 1);
  // Another model has other efforts, and Look again looks again.
  assert.equal((await optionsOf(settings, "custom", "large", false)).efforts.length, 2);
  assert.equal(agent.starts(), 2);
  await optionsOf(settings, "custom", "large", true);
  assert.equal(agent.starts(), 3);
  // After that nothing read before is trusted.
  await optionsOf(settings, "custom");
  assert.equal(agent.starts(), 4);

  // One that fails is asked again.
  const broken = countedAgent(bin, "signed-out");
  const custom = { command: broken.command, confirmed: broken.command };
  await settings.update({ agents: { custom } });
  for (const starts of [1, 2]) {
    await assert.rejects(optionsOf(settings, "custom"), (error: unknown) => {
      assert.ok(error instanceof BadRequest);
      assert.match(error.message, /not signed in/);
      return true;
    });
    assert.equal(broken.starts(), starts);
  }
  // Back to the first: it may be another version by now.
  await settings.update({ agents: { custom: { command, confirmed: command } } });
  await optionsOf(settings, "custom");
  assert.equal(agent.starts(), 5);
});

void test("what a vendor has to choose from is purr's to say, and costs nothing", async (t) => {
  const { settings, requests } = setUp(t);
  const { models, efforts, own } = await optionsOf(settings, "anthropic");
  assert.equal(own.model, models[0]?.name);
  assert.deepEqual(efforts, [
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium" },
    { id: "high", name: "High" },
  ]);
  assert.equal(own.effort, "Medium");
  assert.equal(requests.length, 0);
});

void test("who answers is told without looking for programs", async (t) => {
  let looked = 0;
  const settings = createAiSettings({
    dir: tmpDir(t, "purr-ai-chosen-"),
    keychain: null,
    path: async () => {
      looked += 1;
      return "";
    },
  });
  assert.equal(settings.chosen(), null);
  await settings.setKey("openai", "sk-proj-0123456789012345");
  assert.deepEqual(settings.chosen(), { id: "openai", name: "OpenAI" });
  assert.equal(looked, 0);
});
