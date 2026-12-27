import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { aiOptionsQuery, type AiSettingsChange } from "../queries/ai.ts";
import { removeResetMutations } from "../queries/acting.ts";
import { aiSettingsKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import {
  BY_CLAUDE,
  fakeAiServer,
  makeAiOptions,
  makeAiSettings,
  makeConversation,
  openedByPurr,
  type FakeAiServer,
} from "../test/aiFixtures.ts";
import { fixtureRef, renderWithData, resetUi } from "../test/fixtures.tsx";
import { AskPanel } from "./ai/AskPanel.tsx";
import { SettingsAi } from "./SettingsAi.tsx";

let server: FakeAiServer;

beforeEach(() => {
  queryClient.clear();
  resetUi();
  openedByPurr();
  server = fakeAiServer();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** The settings with one provider changed. */
const having = (id: string, over: object, provider: "claude-code" | "anthropic" | null = null) => {
  const settings = makeAiSettings({ provider });
  return {
    ...settings,
    providers: settings.providers.map((one) => (one.id === id ? { ...one, ...over } : one)),
  };
};

const open = async (name: string): Promise<HTMLElement> => {
  renderWithData(<SettingsAi />, { client: queryClient });
  const row = await screen.findByRole("button", { name: new RegExp(`^${name}`) });
  fireEvent.click(row);
  return row.closest<HTMLElement>("[role=listitem]")!;
};

/** What the page's mutations could still say of the keys they were given. */
const keysKept = (): string[] =>
  queryClient
    .getMutationCache()
    .getAll()
    .flatMap(({ state }) => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the only mutations here
      const change = state.variables as AiSettingsChange;
      return change.kind === "key" ? [change.take()] : [];
    });

/** What the page asks of Claude Code's options, as the fixtures have it set. */
const ASKED = { provider: "claude-code", command: "claude-code acp", model: null };

const button = (name: string): HTMLButtonElement => screen.getByRole("button", { name });

describe("Settings → AI", () => {
  it("asks for nothing on a page purr did not open, and says how to open one", () => {
    localStorage.clear();
    renderWithData(<SettingsAi />);
    expect(screen.getByText(/open purr from the app, or at the link/)).toBeTruthy();
    expect(server.asked).toEqual([]);
  });

  it("comes into view when Settings was opened for it, and only then", () => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    renderWithData(<SettingsAi />).unmount();
    expect(scrolled).not.toHaveBeenCalled();
    resetUi({ settingsSection: "ai" });
    renderWithData(<SettingsAi />);
    expect(scrolled).toHaveBeenCalledTimes(1);
    scrolled.mockRestore();
  });

  it("says of each whether it can be used", async () => {
    server.settings = having("anthropic", { keySet: true }, "claude-code");
    renderWithData(<SettingsAi />, { client: queryClient });
    const list = await screen.findByRole("list", { name: "Who answers" });
    const rows = within(list).getAllByRole("listitem");
    const said = Object.fromEntries(
      rows.map((row) => [...row.querySelectorAll("[data-size]")].map((part) => part.textContent)),
    );
    expect(said).toMatchObject({
      "claude-code": "In use",
      codex: "Not found",
      antigravity: "Installed",
      custom: "",
      anthropic: "Key saved",
      openai: "Needs an API key",
    });
  });

  it("chooses an agent purr can hold with one press", async () => {
    const row = await open("claude-code");
    expect(row.textContent).toContain("only its own tools");
    server.settings = makeAiSettings({ provider: "claude-code" });
    fireEvent.click(button("Use claude-code"));
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    await waitFor(() =>
      expect(server.of("PUT", "settings").map(({ body }) => body)).toEqual([
        { provider: "claude-code", agents: { "claude-code": { expected: "claude-code acp" } } },
        { provider: null },
      ]),
    );
  });

  it("an edited command is shown whole, with what it could do, before it is allowed", async () => {
    const row = await open("claude-code");
    fireEvent.change(screen.getByLabelText("Command that starts it"), {
      target: { value: " my-claude --all " },
    });
    expect(row.textContent).toContain("purr cannot limit what this command does");
    expect(row.querySelector("[data-ai-command]")?.textContent).toBe("my-claude --all");
    // What is tested is what is saved.
    expect(screen.queryByRole("button", { name: "Test" })).toBeNull();
    fireEvent.click(button("Allow this command and use it"));
    await waitFor(() =>
      expect(server.of("PUT", "settings")[0]?.body).toEqual({
        provider: "claude-code",
        agents: { "claude-code": { command: " my-claude --all ", confirmed: "my-claude --all" } },
      }),
    );
  });

  it("one purr cannot hold is not used, or tested, before its command is allowed", async () => {
    await open("antigravity");
    expect(screen.queryByRole("button", { name: "Use antigravity" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Test" })).toBeNull();
    expect(button("Allow this command and use it").disabled).toBe(false);
  });

  it("one's own command can be put back to purr's", async () => {
    server.settings = having("claude-code", { command: "mine", restricted: false });
    await open("claude-code");
    server.settings = makeAiSettings();
    fireEvent.click(button("Back to purr's own command"));
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>("Command that starts it").value).toBe(
        "claude-code acp",
      ),
    );
    expect(server.of("PUT", "settings")[0]?.body).toEqual({
      agents: { "claude-code": { command: "" } },
    });
  });

  it("a custom agent needs a command first", async () => {
    await open("custom");
    expect(button("Allow this command and use it").disabled).toBe(true);
  });

  it("sends a key once, and keeps it nowhere on the page", async () => {
    const row = await open("anthropic");
    const field = screen.getByLabelText<HTMLInputElement>("API key");
    expect(field.type).toBe("password");
    expect(row.textContent).toContain("keychain");
    fireEvent.change(field, { target: { value: "sk-secret" } });
    server.settings = having("anthropic", { keySet: true }, "anthropic");
    fireEvent.click(button("Save key"));
    await screen.findByLabelText("Replace the API key");
    expect(server.of("PUT", "key").map(({ body }) => body)).toEqual([
      { provider: "anthropic", key: "sk-secret" },
    ]);
    await waitFor(() => expect(field.value).toBe(""));
    const kept = (): string =>
      [queryClient.getQueryCache().getAll(), queryClient.getMutationCache().getAll()]
        .flatMap((all) => all.map(({ state }) => JSON.stringify(state)))
        .join("");
    await waitFor(() => expect(kept().includes("sk-secret")).toBe(false));
  });

  it("does not keep a key for as long as an answer is being written", async () => {
    server.conversation = makeConversation({
      turns: [
        {
          id: "t1",
          question: null,
          subject: null,
          answeredBy: BY_CLAUDE,
          state: "running",
          records: [],
          lastSeq: 0,
        },
      ],
    });
    resetUi({ pr: fixtureRef });
    renderWithData(<AskPanel pr={fixtureRef} />, { client: queryClient });
    fireEvent.click(await screen.findByRole("button", { name: /^Explain/ }));
    await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(1));
    await act(async () => server.send({ kind: "text", text: "One.\n\nTw" }));
    await screen.findByText("One.");
    // Nor for as long as a conversation takes to be read again.
    server.next("conversations/c1", () => new Promise(() => {}));
    await open("openai");
    const field = screen.getByLabelText<HTMLInputElement>("API key");
    fireEvent.change(field, { target: { value: "sk-secret" } });
    fireEvent.click(button("Save key"));
    await waitFor(() => expect(field.value).toBe(""));
    expect(button("Save key").disabled).toBe(false);
    expect(keysKept()).toEqual([""]);
    // Nor is the answer followed anew for it.
    expect(server.of("GET", "/stream")).toHaveLength(1);
  });

  it("shows what is set once a change is refused: another window may have made one", async () => {
    await open("claude-code");
    server.settings = having("claude-code", { command: "theirs" });
    server.next("settings", () => Response.json({ error: "Changed." }, { status: 400 }));
    fireEvent.click(button("Use claude-code"));
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>("Command that starts it").value).toBe(
        "theirs",
      ),
    );
  });

  it.each([
    ["the connection was lost", () => Promise.reject(new TypeError("gone"))],
    ["purr failed after it", () => Response.json({ error: "Oops." }, { status: 500 })],
  ])("a key that may have been saved does not stay on the page: %s", async (_, answer) => {
    await open("anthropic");
    const field = screen.getByLabelText<HTMLInputElement>("API key");
    fireEvent.change(field, { target: { value: "sk-secret" } });
    server.settings = having("anthropic", { keySet: true }, "anthropic");
    server.next("key", answer);
    fireEvent.click(button("Save key"));
    await screen.findByRole("alert");
    expect(field.value).toBe("");
    expect(keysKept()).toEqual([""]);
    // And what is saved is shown.
    await screen.findByLabelText("Replace the API key");
  });

  it("a key on its way is kept nowhere, though its form is gone before the answer", async () => {
    const row = await open("anthropic");
    const answer = Promise.withResolvers<Response>();
    server.next("key", () => answer.promise);
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-secret" } });
    fireEvent.click(button("Save key"));
    await waitFor(() => expect(server.of("PUT", "key")).toHaveLength(1));
    fireEvent.click(within(row).getByRole("button", { name: /^anthropic/ }));
    expect(screen.queryByLabelText("API key")).toBeNull();
    expect(keysKept()).toEqual([""]);
    await act(async () => answer.resolve(Response.json(having("anthropic", { keySet: true }))));
    await waitFor(() => expect(row.textContent).toContain("Key saved"));
  });

  it("the key saved is the one that was submitted, however long it waits its turn", async () => {
    server.settings = having("openai", { keySet: true });
    const row = await open("openai");
    const first = Promise.withResolvers<Response>();
    server.next("key", () => first.promise);
    fireEvent.click(within(row).getByRole("button", { name: "Remove key" }));
    fireEvent.click(screen.getByRole("button", { name: /^anthropic/ }));
    const field = screen.getByLabelText<HTMLInputElement>("API key");
    fireEvent.change(field, { target: { value: "sk-first" } });
    fireEvent.click(within(field.form!).getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(field.readOnly).toBe(true));
    fireEvent.change(field, { target: { value: "sk-second" } });
    expect(server.of("PUT", "key")).toEqual([]);
    await act(async () => first.resolve(Response.json(server.settings)));
    await waitFor(() => expect(server.of("PUT", "key")).toHaveLength(1));
    expect(server.of("PUT", "key")[0]?.body).toEqual({ provider: "anthropic", key: "sk-first" });
  });

  it.each([
    ["Not a key.", { status: 400 }],
    ["The keychain is locked.", { status: 503, code: "ai-keychain" }],
  ])("a key that was refused can be tried again, and says why: %s", async (error, refusal) => {
    await open("anthropic");
    const field = screen.getByLabelText<HTMLInputElement>("API key");
    fireEvent.change(field, { target: { value: "nope" } });
    const { status, ...code } = refusal;
    server.next("key", () => Response.json({ error, ...code }, { status }));
    fireEvent.click(button("Save key"));
    expect((await screen.findByRole("alert")).textContent).toBe(error);
    expect(field.value).toBe("nope");
  });

  it("says where a key is kept when there is no keychain", async () => {
    server.settings = makeAiSettings({ keyStorage: "file" });
    const row = await open("openai");
    expect(row.textContent).toContain("a file only your account can read");
  });

  const picker = async (name: string): Promise<HTMLSelectElement> =>
    await screen.findByRole<HTMLSelectElement>("combobox", { name });
  const offered = (select: HTMLSelectElement): string[] =>
    [...select.options].map(({ textContent }) => textContent);

  it("starts nothing until an agent's row is opened, nor one that may not start", async () => {
    const row = await open("codex");
    expect(row.textContent).toContain("did not find this");
    fireEvent.click(within(row).getByRole("button", { name: /^codex/ }));
    const antigravity = screen.getByRole("button", { name: /^antigravity/ });
    fireEvent.click(antigravity);
    await screen.findByText("Allow this command and use it");
    expect(server.of("POST", "options")).toEqual([]);
    fireEvent.click(antigravity);
    fireEvent.click(screen.getByRole("button", { name: /^claude-code/ }));
    await picker("Model");
    expect(server.of("POST", "options").map(({ body }) => body)).toEqual([ASKED]);
  });

  it("offers an agent's own setting first, then what it has, and saves a choice at once", async () => {
    await open("claude-code");
    const model = await picker("Model");
    await waitFor(() =>
      expect(offered(model)).toEqual(["claude-code's own setting (Small)", "Small", "Large"]),
    );
    expect(model.value).toBe("");
    expect(offered(await picker("Effort"))).toEqual([
      "claude-code's own setting (Low)",
      "Low",
      "High",
    ]);
    server.settings = having("claude-code", { model: "large" });
    server.options = makeAiOptions({ efforts: [{ id: "max", name: "Max" }] });
    fireEvent.change(model, { target: { value: "large" } });
    // Those of the model chosen; what its own setting is with this one it has not said.
    await waitFor(async () =>
      expect(offered(await picker("Effort"))).toEqual(["claude-code's own setting", "Max"]),
    );
    expect((await picker("Model")).value).toBe("large");
    expect(server.of("POST", "options").at(-1)?.body).toEqual({ ...ASKED, model: "large" });
    server.settings = having("claude-code", { model: "large", effort: "max" });
    fireEvent.change(await picker("Effort"), { target: { value: "max" } });
    await waitFor(async () => expect((await picker("Effort")).value).toBe("max"));
    server.settings = having("claude-code", {});
    fireEvent.change(await picker("Model"), { target: { value: "" } });
    await waitFor(async () => expect((await picker("Model")).value).toBe(""));
    const agents = { "claude-code": { expected: "claude-code acp" } };
    expect(server.of("PUT", "settings").map(({ body }) => body)).toEqual([
      { choices: { "claude-code": { model: "large" } }, agents },
      { choices: { "claude-code": { effort: "max" } }, agents },
      { choices: { "claude-code": { model: null } }, agents },
    ]);
  });

  it("keeps the models while it asks for another one's efforts, and asks once", async () => {
    await open("claude-code");
    const model = await picker("Model");
    await waitFor(() => expect(model.disabled).toBe(false));
    const answer = Promise.withResolvers<Response>();
    server.next("options", () => answer.promise);
    server.settings = having("claude-code", { model: "large" });
    fireEvent.change(model, { target: { value: "large" } });
    await waitFor(() => expect(server.of("POST", "options")).toHaveLength(2));
    await waitFor(() => expect(model.disabled).toBe(false));
    expect(offered(model)).toContain("Small");
    // Those shown until now were the other model's.
    const effort = await picker("Effort");
    expect(effort.disabled).toBe(true);
    expect(offered(effort)).toEqual(["claude-code's own setting"]);
    await act(async () => answer.resolve(Response.json(makeAiOptions())));
    await waitFor(() => expect(effort.disabled).toBe(false));
    server.settings = having("claude-code", { model: "large", effort: "high" });
    fireEvent.change(effort, { target: { value: "high" } });
    await waitFor(() => expect(effort.value).toBe("high"));
    expect(server.of("POST", "options")).toHaveLength(2);
  });

  it("says that it looks, with the choice there but not to be changed", async () => {
    const answer = Promise.withResolvers<Response>();
    server.settings = having("claude-code", { model: "large" });
    server.next("options", () => answer.promise);
    await open("claude-code");
    await screen.findByText("Asking claude-code which models it has…");
    const model = await picker("Model");
    expect(model.disabled).toBe(true);
    expect(offered(model)).toEqual(["large"]);
    // The rest of the row works meanwhile.
    expect(button("Use claude-code").disabled).toBe(false);
    await act(async () => answer.resolve(Response.json(makeAiOptions())));
    await waitFor(async () => expect((await picker("Model")).disabled).toBe(false));
    expect((await picker("Model")).selectedOptions[0]?.textContent).toBe("Large");
  });

  it("says why it could not look, and looks again when asked", async () => {
    server.next("options", () =>
      Response.json({ error: "claude-code is not signed in." }, { status: 400 }),
    );
    await open("claude-code");
    await screen.findByText("claude-code is not signed in.");
    expect(button("Use claude-code").disabled).toBe(false);
    fireEvent.click(button("Try again"));
    await picker("Model");
    expect(screen.queryByText("claude-code is not signed in.")).toBeNull();
    server.options = makeAiOptions({ models: [{ id: "new", name: "New" }] });
    fireEvent.click(button("Look again"));
    await waitFor(async () => expect(offered(await picker("Model"))).toContain("New"));
    expect(server.of("POST", "options").at(-1)?.body).toEqual({ ...ASKED, again: true });
  });

  it("keeps showing a chosen model the agent has no more", async () => {
    server.settings = having("claude-code", { model: "gone", effort: "huge" });
    await open("claude-code");
    const model = await picker("Model");
    await waitFor(() => expect(offered(model)).toContain("gone (no longer offered)"));
    expect(model.value).toBe("gone");
    expect((await picker("Effort")).selectedOptions[0]?.textContent).toBe(
      "huge (no longer offered)",
    );
  });

  it("has no picker for an agent that tells no models", async () => {
    server.options = { models: [], efforts: [], own: { model: null, effort: null } };
    await open("claude-code");
    await screen.findByText(/claude-code does not tell purr which models it has/);
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("has a picker only for what there is, or for what was chosen", async () => {
    server.options = makeAiOptions({ efforts: [], own: { model: "Small", effort: null } });
    await open("claude-code");
    await waitFor(async () => expect(offered(await picker("Model"))).toContain("Large"));
    expect(screen.queryByRole("combobox", { name: "Effort" })).toBeNull();
  });

  it("can clear a choice of an agent that tells nothing any more", async () => {
    server.settings = having("claude-code", { model: "gone" });
    server.options = { models: [], efforts: [], own: { model: null, effort: null } };
    await open("claude-code");
    const model = await picker("Model");
    await waitFor(() =>
      expect(offered(model)).toEqual(["claude-code's own setting", "gone (no longer offered)"]),
    );
    expect(screen.queryByRole("combobox", { name: "Effort" })).toBeNull();
  });

  it("has an effort for an API beside its model", async () => {
    server.settings = having("anthropic", { keySet: true });
    server.options = makeAiOptions({ own: { model: "anthropic-1", effort: "Medium" } });
    await open("anthropic");
    const effort = await picker("Effort");
    await waitFor(() =>
      expect(offered(effort)).toEqual(["purr's own choice (Medium)", "Low", "High"]),
    );
    server.settings = having("anthropic", { keySet: true, effort: "high" });
    fireEvent.change(effort, { target: { value: "high" } });
    await waitFor(async () => expect((await picker("Effort")).value).toBe("high"));
    expect(server.of("PUT", "settings").at(-1)?.body).toEqual({
      choices: { anthropic: { effort: "high" } },
    });
  });

  it("removes a key, and saves another model", async () => {
    server.settings = having("anthropic", { keySet: true });
    await open("anthropic");
    fireEvent.click(button("Test"));
    await waitFor(() =>
      expect(server.of("POST", "test")[0]?.body).toEqual({
        provider: "anthropic",
        shown: { command: null, model: null, effort: null },
      }),
    );
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "anthropic-2" } });
    // What is tested is what is saved.
    expect(screen.queryByRole("button", { name: "Test" })).toBeNull();
    fireEvent.click(button("Save model"));
    await waitFor(() =>
      expect(server.of("PUT", "settings")[0]?.body).toEqual({
        choices: { anthropic: { model: "anthropic-2" } },
      }),
    );
    await waitFor(() => expect(button("Remove key").disabled).toBe(false));
    fireEvent.click(button("Remove key"));
    await waitFor(() =>
      expect(server.of("DELETE", "key")[0]?.body).toEqual({ provider: "anthropic" }),
    );
  });

  it("tests the one asked about, and says what went wrong", async () => {
    await open("claude-code");
    fireEvent.click(button("Test"));
    await screen.findByText("It answered.");
    server.next("test", () => Response.json({ ok: false, message: "Run `claude` first." }));
    fireEvent.click(button("Test"));
    expect((await screen.findByRole("alert")).textContent).toBe("Run `claude` first.");
    expect(server.of("POST", "test")[0]?.body).toEqual({
      provider: "claude-code",
      shown: { command: "claude-code acp", model: null, effort: null },
    });
  });

  it("shows what a test said only of the choice it was made with", async () => {
    server.settings = having("claude-code", { model: "large", effort: "low" });
    await open("claude-code");
    const effort = await picker("Effort");
    await waitFor(() => expect(effort.disabled).toBe(false));
    fireEvent.click(button("Test"));
    await screen.findByText("It answered.");
    expect(server.of("POST", "test")[0]?.body).toEqual({
      provider: "claude-code",
      shown: { command: "claude-code acp", model: "large", effort: "low" },
    });
    server.settings = having("claude-code", { model: "large", effort: "high" });
    fireEvent.change(effort, { target: { value: "high" } });
    await waitFor(() => expect(effort.value).toBe("high"));
    expect(screen.queryByText("It answered.")).toBeNull();
  });

  it("shows the command that is set once the one shown is refused its options", async () => {
    server.next("options", () => {
      server.settings = having("claude-code", { command: "theirs", restricted: false });
      return Response.json({ error: "Changed." }, { status: 400 });
    });
    await open("claude-code");
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>("Command that starts it").value).toBe(
        "theirs",
      ),
    );
  });

  it.each(["before", "after"])(
    "what an agent says again is of the model it was asked about: another's comes %s it",
    async (order) => {
      await open("claude-code");
      const model = await picker("Model");
      await waitFor(() => expect(model.disabled).toBe(false));
      const [again, larges] = [
        Promise.withResolvers<Response>(),
        Promise.withResolvers<Response>(),
      ];
      const effortsOf = (name: string): Response =>
        Response.json(makeAiOptions({ efforts: [{ id: name, name }] }));
      server.next("options", () => again.promise);
      fireEvent.click(button("Look again"));
      await waitFor(() => expect(server.of("POST", "options")).toHaveLength(2));
      await waitFor(() => expect(model.disabled).toBe(true));
      expect((await picker("Effort")).disabled).toBe(true);
      // Another window chooses another model meanwhile.
      server.options = makeAiOptions({ efforts: [{ id: "large's", name: "large's" }] });
      server.next("options", () => larges.promise);
      server.settings = having("claude-code", { model: "large" });
      await act(async () => queryClient.invalidateQueries({ queryKey: aiSettingsKey() }));
      await waitFor(() => expect(server.of("POST", "options")).toHaveLength(3));
      const answers = [
        () => again.resolve(effortsOf("small's")),
        () => larges.resolve(effortsOf("large's")),
      ];
      for (const answer of order === "after" ? answers : answers.toReversed()) {
        await act(async () => answer());
      }
      await waitFor(async () => expect((await picker("Effort")).disabled).toBe(false));
      expect(offered(await picker("Effort"))).toEqual(["claude-code's own setting", "large's"]);
      expect(
        queryClient.getQueryData(
          aiOptionsQuery({ provider: "claude-code", command: "claude-code acp", model: null })
            .queryKey,
        )?.efforts,
      ).toEqual([{ id: "small's", name: "small's" }]);
    },
  );

  it("asks again one after the other, whatever became of the row and account meanwhile", async () => {
    const row = await open("claude-code");
    const again = async (): Promise<void> =>
      void fireEvent.click(await screen.findByRole("button", { name: "Look again" }));
    const [first, second] = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
    const telling = (name: string): Response =>
      Response.json(makeAiOptions({ models: [{ id: name, name }] }));
    await screen.findByRole("button", { name: "Look again" });
    server.next("options", () => first.promise);
    await again();
    await waitFor(() => expect(server.of("POST", "options")).toHaveLength(2));
    const head = within(row).getByRole("button", { name: /^claude-code/ });
    fireEvent.click(head);
    fireEvent.click(head);
    await waitFor(() => expect(server.of("POST", "options")).toHaveLength(3));
    await again();
    act(() => removeResetMutations(true, () => true));
    server.next("options", () => second.promise);
    await act(async () => first.resolve(telling("older")));
    await waitFor(() => expect(server.of("POST", "options")).toHaveLength(4));
    await act(async () => second.resolve(telling("newer")));
    await waitFor(async () => expect(offered(await picker("Model"))).toContain("newer"));
    expect(offered(await picker("Model"))).not.toContain("older");
  });

  it.each(["claude-code", "anthropic"])(
    "says when a later purr chose for %s, and can choose anew",
    async (name) => {
      server.settings = having(name, { choiceKnown: false, keySet: true });
      const row = await open(name);
      expect(row.textContent).toContain("Needs a model");
      expect(row.textContent).toContain("A later version of purr chose");
      expect(screen.queryByRole("button", { name: "Test" })).toBeNull();
      expect(screen.queryByRole("button", { name: /^Use / })).toBeNull();
      expect(screen.queryByLabelText("Model")).toBeNull();
      server.settings = having(name, { keySet: true });
      fireEvent.click(button("Forget that choice"));
      await screen.findByRole("button", { name: "Test" });
      expect(server.of("PUT", "settings")[0]?.body).toMatchObject({
        choices: { [name]: { model: null, effort: null } },
      });
    },
  );

  it("says when a later purr set the command, and can set it anew", async () => {
    server.settings = having("claude-code", { command: "", restricted: false });
    const row = await open("claude-code");
    expect(row.textContent).toContain("A later version of purr set this command");
    expect(server.of("POST", "options")).toEqual([]);
    fireEvent.click(button("Back to purr's own command"));
    await waitFor(() => expect(server.of("PUT", "settings")).toHaveLength(1));
    expect(server.of("PUT", "settings")[0]?.body).toEqual({
      agents: { "claude-code": { command: "" } },
    });
  });

  it("trusts nothing an agent said before it was asked again", async () => {
    await open("claude-code");
    const model = await picker("Model");
    await waitFor(() => expect(model.disabled).toBe(false));
    server.settings = having("claude-code", { model: "large" });
    fireEvent.change(model, { target: { value: "large" } });
    await waitFor(() => expect(server.of("POST", "options")).toHaveLength(2));
    await waitFor(() => expect(model.disabled).toBe(false));
    fireEvent.click(await screen.findByRole("button", { name: "Look again" }));
    await waitFor(() => expect(server.of("POST", "options")).toHaveLength(3));
    await waitFor(() => expect(model.disabled).toBe(false));
    // What it just said is not asked for once more.
    expect(server.of("POST", "options")).toHaveLength(3);
    server.settings = having("claude-code", {});
    const answer = Promise.withResolvers<Response>();
    server.next("options", () => answer.promise);
    fireEvent.change(model, { target: { value: "" } });
    await waitFor(() => expect(server.of("POST", "options")).toHaveLength(4));
    await waitFor(() => expect(model.value).toBe(""));
    expect(offered(await picker("Effort"))).not.toContain("High");
    const efforts = [{ id: "new", name: "New" }];
    await act(async () => answer.resolve(Response.json(makeAiOptions({ efforts }))));
    await waitFor(async () => expect(offered(await picker("Effort"))).toContain("New"));
  });

  it.each([
    [{ left: 0, unread: 0 }, "All saved questions were deleted."],
    [
      { left: 1, unread: 0 },
      "The others were deleted. Questions of 1 pull request open in another purr were kept.",
    ],
    [
      { left: 2, unread: 1 },
      "The others were deleted. Questions of 2 pull requests open in another purr were kept. " +
        "Questions of 1 pull request were kept until you open it, since purr cannot tell which it is.",
    ],
  ])("deletes every saved question once asked twice: %o", async (deleted, said) => {
    renderWithData(<SettingsAi />, { client: queryClient });
    fireEvent.click(button("Delete all saved questions"));
    fireEvent.click(button("Cancel"));
    fireEvent.click(button("Delete all saved questions"));
    expect(server.of("DELETE", "conversations")).toEqual([]);
    server.next("conversations", () => Response.json(deleted));
    fireEvent.click(button("Delete all"));
    await screen.findByText(said);
    expect(server.of("DELETE", "conversations")).toHaveLength(1);
  });

  it("says why saved questions could not be deleted", async () => {
    renderWithData(<SettingsAi />, { client: queryClient });
    fireEvent.click(button("Delete all saved questions"));
    server.next("conversations", () => Response.json({ error: "No." }, { status: 500 }));
    fireEvent.click(button("Delete all"));
    await screen.findByText("No.");
  });
});
