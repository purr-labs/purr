// Who answers in purr, as the user set it up (`src/ai/settings.ts`): the file, the stored keys and
// what a changed key does to a provider made with the old one. The keychain is a fake.
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { tryProvider } from "../src/ai/providers/provider.ts";
import { AiRefusedError } from "../src/ai/refusal.ts";
import { createAiSettings, type AiSettings } from "../src/ai/settings.ts";
import type { JsonFileSystem } from "../src/jsonFileStore.ts";
import { BadRequest } from "../src/scope.ts";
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

const refusedAs = (code: string) => (error: unknown) =>
  error instanceof AiRefusedError && error.code === code;

void test("nothing is set up, written or asked of the keychain until the user does it", async (t) => {
  const { dir, keychain, settings } = setUp(t);
  const payload = settings.payload();
  assert.equal(payload.provider, null);
  assert.deepEqual(
    payload.providers.map(({ id, keySet }) => [id, keySet]),
    [
      ["anthropic", false],
      ["openai", false],
    ],
  );
  for (const { model, models } of payload.providers) assert.equal(model, models[0]);
  assert.equal(await settings.provider(), null);
  assert.equal(existsSync(dir), false);
  assert.deepEqual(keychain?.calls, []);
});

void test("the first key chooses its provider; it is kept out of the file and the payload", async (t) => {
  const { dir, settings, open } = setUp(t);
  await settings.setKey("anthropic", ` ${KEY}\n`);
  await settings.setKey("openai", "sk-proj-0123456789012345");
  const payload = settings.payload();
  assert.equal(payload.provider, "anthropic");
  assert.equal(payload.keyStorage, "keychain");
  assert.ok(payload.providers.every(({ keySet }) => keySet));
  assert.doesNotMatch(JSON.stringify(payload) + filesOf(dir), /sk-ant|sk-proj/);
  assert.equal(statSync(join(dir, "ai.json")).mode & 0o777, 0o600);
  // Another purr, or this one started again.
  assert.deepEqual(open().payload(), payload);
  assert.equal((await open().provider())?.name, `Anthropic (${payload.providers[0]?.model})`);
});

void test("without a keychain the key is in a file only the user can read, and it says so", async (t) => {
  const { dir, settings } = setUp(t, { keychain: null });
  await settings.setKey("anthropic", KEY);
  assert.equal(settings.payload().keyStorage, "file");
  assert.equal(statSync(join(dir, "credentials.json")).mode & 0o777, 0o600);
  assert.ok(await settings.provider());
});

void test("a provider stands until its key is replaced or removed, by any purr", async (t) => {
  const { settings, open } = setUp(t);
  await settings.setKey("anthropic", KEY);
  const first = await settings.provider();
  assert.equal(first?.stands(), true);
  await settings.update({ models: { anthropic: "claude-haiku-5-5" } });
  await settings.setKey("openai", "sk-proj-0123456789012345");
  await settings.update({ provider: "openai" });
  assert.equal(first.stands(), true, "a conversation goes on with who it started with");

  await open().setKey("anthropic", OTHER);
  assert.equal(first.stands(), false);
  await settings.update({ provider: "anthropic" });
  const second = await settings.provider();
  assert.equal(second?.name, "Anthropic (claude-haiku-5-5)");
  assert.equal(second.stands(), true);

  await open().removeKey("anthropic");
  assert.equal(second.stands(), false);
  assert.equal(settings.payload().provider, null, "nobody is chosen for the user");
  assert.equal(await settings.provider(), null);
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
    [() => settings.update({ models: { openai: "gpt 6\n" } }), /model/],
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
    const before = await settings.provider();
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
  const before = await settings.provider();
  // purr started again, with a keychain that lets nothing be changed.
  const refusing = createFakeBunSecrets({ data: keychain.data });
  refusing.failWith = new Error("User interaction is not allowed");
  const later = createAiSettings({ dir, keychain: refusing });
  await assert.rejects(later.removeKey("anthropic"), refusedAs("ai-keychain"));
  assert.equal(before?.stands(), false);
  assert.equal(later.payload().providers[0]?.keySet, false);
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
  assert.ok(settings.payload().providers[1]?.keySet);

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
  const provider = await settings.provider();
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
  assert.equal(settings.payload().keyStorage, "keychain");
  const none = createFakeBunSecrets();
  none.failWith = new Error("no secret service");
  await createAiSettings({ dir, keychain: none }).setKey("anthropic", KEY);
  assert.equal(settings.payload().keyStorage, "file");
});

void test("an empty model goes back to purr's own", async (t) => {
  const { settings } = setUp(t);
  const own = settings.payload().providers[0]?.model;
  await settings.update({ models: { anthropic: "claude-next" } });
  assert.equal(settings.payload().providers[0]?.model, "claude-next");
  await settings.update({ models: { anthropic: "" } });
  assert.equal(settings.payload().providers[0]?.model, own);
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
  await assert.rejects(later.provider(), refusedAs("ai-keychain"));
  await assert.rejects(later.setKey("anthropic", OTHER), refusedAs("ai-keychain"));
  assert.equal(later.payload().provider, "anthropic");
  const before = await settings.provider();
  refusing.failWith = undefined;
  assert.ok(await later.provider());
  assert.equal(before?.stands(), true, "the key in use was not replaced");
});

void test("a newer purr's settings are left alone", async (t) => {
  const { dir, settings } = setUp(t);
  await settings.setKey("anthropic", KEY);
  const file = join(dir, "ai.json");
  const newer = JSON.stringify({ version: 2, provider: "someone" });
  writeFileSync(file, newer);
  assert.equal(settings.payload().provider, null);
  assert.equal(await settings.provider(), null);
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
  assert.deepEqual(await settings.test("anthropic"), {
    ok: false,
    message: "No API key is saved for Anthropic.",
  });
  await settings.setKey("anthropic", KEY);
  await settings.update({ provider: null });
  assert.deepEqual(await settings.test("anthropic"), { ok: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.headers.get("x-api-key"), KEY);
  assert.deepEqual(await settings.test("anthropic"), {
    ok: false,
    message: "Anthropic refused the API key. Check it in settings.",
  });
});
