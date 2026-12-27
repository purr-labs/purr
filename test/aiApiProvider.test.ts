// The provider for an API key (`src/ai/providers/api.ts`), over both APIs as the vendors' own SDKs
// and TanStack AI speak to them: only the network is faked.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AiApiEffort, AiVendor } from "@purr/api-types";

import { apiProvider, pinnedTo } from "../src/ai/providers/api.ts";
import {
  ProviderError,
  type ProviderEvent,
  type ProviderSession,
} from "../src/ai/providers/provider.ts";
import type { Said } from "../src/ai/providers/retold.ts";
import { answered, refused, type Tool, type ToolAnswer } from "../src/ai/tools/tool.ts";
import { aborted } from "./helpers/fakeAi.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeModelApi, type FakeRequest, type FakeRound } from "./helpers/fakeModelApi.ts";

const ENDPOINTS = {
  anthropic: "https://api.anthropic.com/v1/messages?beta=true",
  openai: "https://api.openai.com/v1/responses",
};
const NAMES = { anthropic: "Anthropic", openai: "OpenAI" };
const MODELS = { anthropic: "claude-opus-5-6", openai: "gpt-6.2-sol" };
const KEY = "sk-secret-0123456789";

/** What a user can have exported for other programs: none of it may move, name or log a request. */
const FOREIGN_ENV = {
  ANTHROPIC_BASE_URL: "https://elsewhere.example/anthropic",
  ANTHROPIC_AUTH_TOKEN: "other-token",
  ANTHROPIC_CUSTOM_HEADERS: "x-other: 1",
  ANTHROPIC_LOG: "debug",
  OPENAI_BASE_URL: "https://elsewhere.example/openai",
  OPENAI_ORG_ID: "org-other",
  OPENAI_PROJECT_ID: "proj-other",
  OPENAI_CUSTOM_HEADERS: "x-other: 1",
  OPENAI_LOG: "debug",
};

const readTool = (call: (input: unknown, signal: AbortSignal) => Promise<ToolAnswer>): Tool => ({
  name: "read_file",
  description: "Read a file.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, from: { type: "integer" } },
    required: ["path"],
    additionalProperties: false,
  },
  label: () => "",
  call,
});

const open = (
  vendor: AiVendor,
  rounds: FakeRound[],
  options: {
    tool?: Tool;
    fetch?: typeof fetch;
    model?: string;
    effort?: AiApiEffort;
    stands?: () => boolean;
    said?: readonly Said[];
  } = {},
): { session: ProviderSession; requests: FakeRequest[] } => {
  const api = fakeModelApi(vendor, rounds);
  const provider = apiProvider({
    vendor,
    name: NAMES[vendor],
    model: options.model ?? MODELS[vendor],
    effort: options.effort ?? "medium",
    key: KEY,
    stands: options.stands ?? (() => true),
    fetch: options.fetch ?? api.fetch,
  });
  const tool = options.tool ?? readTool(async (input) => answered(JSON.stringify(input)));
  const { said } = options;
  return {
    session: provider.open({
      instructions: "Explain code.",
      tools: [tool],
      ...(said === undefined ? {} : { said }),
    }),
    requests: api.requests,
  };
};

const ask = async (
  session: ProviderSession,
  prompt: string,
  signal = new AbortController().signal,
  mayAskMore = () => true,
): Promise<ProviderEvent[]> => {
  const events: ProviderEvent[] = [];
  for await (const event of session.turn({ prompt, signal, mayAskMore })) events.push(event);
  return events;
};

const textOf = (events: readonly ProviderEvent[]): string =>
  events.map((event) => (event.kind === "text" ? event.text : "")).join("");

/** What a request says of the conversation, without the cache marks, which move. */
const historyOf = (vendor: AiVendor, request: FakeRequest | undefined): unknown[] => {
  assert.ok(request);
  const { body } = request;
  if (vendor === "openai") return body.input;
  return body.messages.map(({ role, content }: { role: string; content: unknown }) => ({
    role,
    content: Array.isArray(content)
      ? content.map(({ cache_control: _mark, ...block }: Record<string, unknown>) => block)
      : [{ type: "text", text: content }],
  }));
};

const call = (id: string, path: string) => ({ id, name: "read_file", input: { path } });

for (const vendor of ["anthropic", "openai"] as const) {
  void describe(`an API key for ${vendor}`, () => {
    void it("asks for only so many rounds, unless it may go on for as long as it takes", async () => {
      const rounds = (): FakeRound[] => [
        ...Array.from({ length: 125 }, (_, index) => ({
          calls: [call(`c${String(index)}`, "x.ts")],
        })),
        { text: "At last." },
      ];
      const { signal } = new AbortController();
      const bounded = open(vendor, rounds());
      await assert.rejects(ask(bounded.session, "What?"), /kept asking for more/);
      const { session } = open(vendor, rounds());
      let said = "";
      for await (const event of session.turn({ prompt: "What?", signal, isUnlimited: true })) {
        if (event.kind === "text") said += event.text;
      }
      assert.equal(said, "At last.");
    });

    void it("answers over several rounds of parallel tool calls", async () => {
      const asked: unknown[] = [];
      let atOnce = 0;
      let most = 0;
      const tool = readTool(async (input) => {
        asked.push(input);
        atOnce += 1;
        most = Math.max(most, atOnce);
        await new Promise((resolve) => setTimeout(resolve, 5));
        atOnce -= 1;
        return answered("some code");
      });
      const { session, requests } = open(
        vendor,
        [
          { thinking: "hm", text: "Let me look.", calls: [call("a", "x.ts"), call("b", "y.ts")] },
          { thinking: "so", text: "It adds." },
        ],
        { tool },
      );
      const events = await ask(session, "What is this?");
      assert.equal(textOf(events), "Let me look.\n\nIt adds.");
      assert.deepEqual(asked, [{ path: "x.ts" }, { path: "y.ts" }]);
      assert.equal(most, 2);
      assert.deepEqual(events.at(-1), {
        kind: "usage",
        inputTokens: 280,
        cachedTokens: 80,
        outputTokens: 20,
      });
      assert.equal(requests.length, 2);
    });

    void it("asks whether it may before each request but the first, and not after a whole answer", async () => {
      const looks = { text: "Let me look.", calls: [call("a", "x.ts")] };
      const { session, requests } = open(vendor, [looks, looks, { text: "It adds." }]);
      const asked: number[] = [];
      await ask(session, "What is this?", undefined, () => {
        asked.push(requests.length);
        return true;
      });
      assert.deepEqual(asked, [1, 2]);
      assert.equal(requests.length, 3);
    });

    void it("goes on from what was said in another session, told once", async () => {
      const said = [{ prompt: "Why?", answer: "Because." }];
      const { session, requests } = open(vendor, [{ text: "Yes." }, { text: "Now." }], { said });
      await ask(session, "Sure?");
      await ask(session, "And now?");
      const all = JSON.stringify(historyOf(vendor, requests[1]));
      assert.match(all, /The conversation so far:.*Why\?.*Because\..*The question now:.*Sure\?/);
      assert.equal(all.split("The conversation so far:").length, 2);
      assert.match(all, /Yes\..*And now\?/);
    });

    void it("asks for the effort chosen, and says what it answers with", async () => {
      const { session, requests } = open(vendor, [{ text: "Hi." }], { effort: "low" });
      const model = MODELS[vendor];
      assert.deepEqual(session.answering(), {
        model,
        modelName: model,
        effort: "low",
        effortName: "Low",
      });
      await ask(session, "Hi?");
      const { output_config, reasoning } = requests[0]?.body ?? {};
      assert.deepEqual(vendor === "anthropic" ? output_config : reasoning, { effort: "low" });
    });

    void it("sends each request on from the one before, reasoning included", async () => {
      const { session, requests } = open(vendor, [
        { thinking: "hm", text: "Look.", calls: [call("a", "x.ts")] },
        { thinking: "so", text: "It adds." },
        { thinking: "why", text: "Because." },
      ]);
      await ask(session, "What is this?");
      await ask(session, "Why?");
      const histories = requests.map((request) => historyOf(vendor, request));
      for (const [index, history] of histories.slice(1).entries()) {
        const before = histories[index] ?? [];
        assert.deepEqual(history.slice(0, before.length), before);
      }
      const last = JSON.stringify(histories.at(-1));
      for (const sealed of vendor === "anthropic"
        ? ["signed-1", "signed-2"]
        : ["sealed-1", "sealed-2"]) {
        assert.ok(last.includes(sealed), sealed);
      }
      assert.match(last, /Why\?/);
    });

    void it("reaches only the vendor's own address, with the key it was given", async (t) => {
      withEnv(t, FOREIGN_ENV);
      const logged = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
        t.mock.method(console, level, () => {}),
      );
      const { session, requests } = open(vendor, [{ text: "Hi." }]);
      await ask(session, "Hi?");
      const [request] = requests;
      assert.ok(request);
      assert.equal(request.url, ENDPOINTS[vendor]);
      assert.equal(request.redirect, "error");
      const sent = Object.fromEntries(request.headers);
      assert.equal(
        vendor === "anthropic" ? sent["x-api-key"] : sent["authorization"],
        vendor === "anthropic" ? KEY : `Bearer ${KEY}`,
      );
      assert.doesNotMatch(JSON.stringify(sent), /other/);
      assert.doesNotMatch(JSON.stringify(sent), /claude-cli|claude-code|oauth/);
      for (const spy of logged) assert.equal(spy.mock.callCount(), 0);
      if (vendor === "openai") assert.equal(request.body.store, false);
      else assert.match(JSON.stringify(request.body), /cache_control":\{"type":"ephemeral/);
    });

    void it("asks once, whatever the answer", async () => {
      for (const status of [429, 500, 503]) {
        const { session, requests } = open(vendor, [
          { fails: { status, error: { type: "server_error", message: "no" } } },
          { text: "Second try." },
        ]);
        await assert.rejects(ask(session, "Hi?"), ProviderError);
        assert.equal(requests.length, 1);
      }
    });

    void it("says in purr's words what went wrong, never in the vendor's", async () => {
      const name = vendor === "anthropic" ? "Anthropic" : "OpenAI";
      const cases: [FakeRound, RegExp][] = [
        [
          { fails: { status: 401, error: { type: "authentication_error" } } },
          /refused the API key/,
        ],
        [{ fails: { status: 403, error: { type: "permission_error" } } }, /refused the API key/],
        [
          vendor === "anthropic"
            ? { fails: { status: 402, error: { type: "billing_error" } } }
            : { fails: { status: 429, error: { code: "insufficient_quota" } } },
          /no credit left/,
        ],
        [{ fails: { status: 429, error: { type: "rate_limit_error" } } }, /too many requests/],
        [
          vendor === "anthropic"
            ? { fails: { status: 404, error: { type: "not_found_error" } } }
            : { fails: { status: 404, error: { code: "model_not_found" } } },
          /no model .*(claude-opus|gpt-6)/,
        ],
        [
          vendor === "anthropic"
            ? {
                fails: {
                  status: 400,
                  error: { type: "invalid_request_error", message: "prompt is too long" },
                },
              }
            : { fails: { status: 400, error: { code: "context_length_exceeded" } } },
          /too long for the model/,
        ],
        [{ fails: { status: 503, error: { type: "overloaded_error" } } }, /having trouble/],
        [{ fails: { status: 400, error: { type: "invalid_request_error" } } }, /did not accept/],
        [{ text: "No", stop: "refusal" }, /declined to answer/],
        [{ text: "No", stop: "max_tokens" }, /cut off/],
        [{ text: "No", breaks: true }, /connection .* was lost/],
      ];
      for (const [round, expected] of cases) {
        if (round.fails) round.fails.error["message"] ??= `vendor words ${KEY}`;
        const { session } = open(vendor, [round]);
        await assert.rejects(ask(session, "Hi?"), (error: unknown) => {
          assert.ok(error instanceof ProviderError);
          assert.match(error.message, expected);
          if (/no model/.test(error.message)) assert.equal(error.code, "no-model");
          assert.ok(error.message.includes(name), error.message);
          assert.doesNotMatch(error.message, /vendor words|sk-secret/);
          return true;
        });
      }
      const offline = async (): Promise<Response> => Promise.reject(new TypeError("fetch failed"));
      const { session } = open(vendor, [], {
        fetch: Object.assign(offline, { preconnect: () => {} }),
      });
      await assert.rejects(ask(session, "Hi?"), /connection .* was lost|could not reach/);
    });

    void it("ends a stopped turn only once its tool let go, and asks nothing more", async () => {
      const stop = new AbortController();
      let letGo = false;
      const tool = readTool(async (_input, signal) => {
        stop.abort();
        await aborted(signal);
        await new Promise((resolve) => setTimeout(resolve, 30));
        letGo = true;
        return answered("late");
      });
      const { session, requests } = open(
        vendor,
        [{ text: "Look.", calls: [call("a", "x.ts")] }, { text: "Never." }],
        { tool },
      );
      assert.equal(textOf(await ask(session, "Hi?", stop.signal)), "Look.");
      assert.equal(letGo, true);
      assert.equal(requests.length, 1);
    });

    void it("goes on after a stopped turn with what the reader saw of it", async () => {
      const stop = new AbortController();
      const { session, requests } = open(vendor, [
        { thinking: "hm", text: "Look.", calls: [call("a", "x.ts")] },
        { thinking: "so", text: "It adds two", hangs: true },
        { text: "Numbers." },
      ]);
      let seen = "";
      for await (const event of session.turn({ prompt: "What?", signal: stop.signal })) {
        if (event.kind === "text") seen += event.text;
        // A reader's stop comes by itself, not while a word is being taken.
        if (seen.endsWith("It adds two")) setImmediate(() => stop.abort());
      }
      assert.equal(textOf(await ask(session, "Two what?")), "Numbers.");
      const last = JSON.stringify(historyOf(vendor, requests.at(-1)));
      assert.match(last, /What\?.*Look\..*x\.ts.*It adds two.*Two what\?/);
      // Reasoning cut short was never sealed whole, so it stays out.
      assert.doesNotMatch(last, /signed-2|sealed-2/);
    });

    void it("goes on after a turn stopped before its tools ran, every call answered once", async () => {
      const first = { text: "Look.", calls: [call("a", "x.ts"), call("b", "y.ts")] };
      for (const at of ["text", "usage", "tool"]) {
        const stop = new AbortController();
        const tool = readTool(async (_input, signal) => {
          if (at === "tool") stop.abort();
          return signal.aborted ? Promise.reject(signal.reason) : answered("ok");
        });
        const { session, requests } = open(vendor, [first, { text: "Fine." }], { tool });
        for await (const event of session.turn({ prompt: "What?", signal: stop.signal })) {
          if (event.kind === at) stop.abort();
        }
        await ask(session, "Again?");
        assert.equal(requests.length, 2, at);
        const last = JSON.stringify(historyOf(vendor, requests.at(-1)));
        assert.match(last, /What\?.*Again\?/);
        assert.ok(last.split("Look.").length <= 2, `${at}: ${last}`);
        for (const id of ["a", "b"]) {
          const uses = last.split(`"${id}"`).length - 1;
          assert.ok(uses === 0 || uses === 2, `${at}: ${last}`);
        }
      }
    });

    void it("leaves out of its history the text that took a turn past its limit", async () => {
      const stop = new AbortController();
      const { session, requests } = open(vendor, [{ text: "Shown!" }, { text: "Fine." }]);
      for await (const event of session.turn({ prompt: "What?", signal: stop.signal })) {
        if (event.kind === "text" && event.text === "!") stop.abort();
      }
      await ask(session, "Again?");
      const last = JSON.stringify(historyOf(vendor, requests.at(-1)));
      assert.match(last, /What\?.*Shown".*Again\?/);
    });

    void it("runs no call that was cut off, and does not pay for another try", async () => {
      let called = 0;
      const tool = readTool(async () => {
        called += 1;
        return answered("some code");
      });
      const { session, requests } = open(
        vendor,
        [{ text: "Look.", calls: [call("a", "x.ts")], stop: "max_tokens" }, { text: "Fine." }],
        { tool },
      );
      await assert.rejects(ask(session, "What?"), /cut off/);
      assert.equal(called, 0);
      assert.equal(requests.length, 1);
      assert.equal(textOf(await ask(session, "Again?")), "Fine.");
    });

    void it("sends nothing more with a key that was replaced or removed", async () => {
      let stands = true;
      const tool = readTool(async () => {
        stands = false;
        return answered("some code");
      });
      const { session, requests } = open(
        vendor,
        [{ calls: [call("a", "x.ts")] }, { text: "Never." }],
        { tool, stands: () => stands },
      );
      await assert.rejects(ask(session, "What?"), /was replaced or removed/);
      assert.equal(requests.length, 1);
    });

    void it("tells how much it keeps besides what was asked and said, round by round", async () => {
      const file = "x".repeat(50_000);
      const { session } = open(
        vendor,
        [
          { thinking: "hm", text: "Look.", calls: [call("a", "x.ts")] },
          { text: "A".repeat(3000) },
          { text: "B".repeat(3000) },
        ],
        { tool: readTool(async () => answered(file)) },
      );
      assert.equal(session.held(), 0);
      let during = 0;
      const signal = new AbortController().signal;
      for await (const event of session.turn({ prompt: "?".repeat(3000), signal })) {
        if (event.kind === "text" && event.text === "A") during ||= session.held();
      }
      const between = (held: number): void =>
        assert.ok(held >= file.length && held < file.length + 1500, String(held));
      between(during);
      assert.ok(session.held() > during, "the last round counts once it is over");
      const before = session.held();
      for await (const event of session.turn({ prompt: "Again?", signal })) {
        if (event.kind === "text") assert.equal(session.held(), before, "a question adds nothing");
      }
      between(session.held());
    });

    void it("goes on after a refused answer with its words once", async () => {
      const { session, requests } = open(vendor, [
        { text: "Look.", stop: "refusal" },
        { text: "Fine." },
      ]);
      await assert.rejects(ask(session, "What?"), ProviderError);
      await ask(session, "Again?");
      const last = JSON.stringify(historyOf(vendor, requests.at(-1)));
      assert.equal(last.split("Look.").length, 2, last);
    });

    void it("tells the model what was wrong with a call, and goes on", async () => {
      const { session, requests } = open(
        vendor,
        [{ calls: [call("a", "x.ts"), { id: "b", name: "rm", input: {} }] }, { text: "OK." }],
        { tool: readTool(async () => refused("No file x.ts.")) },
      );
      assert.equal(textOf(await ask(session, "What?")), "OK.");
      const sent = JSON.stringify(requests[1]?.body);
      assert.match(sent, /No file x\.ts\./);
      assert.match(sent, /Unknown tool: rm/);
    });

    void it("works with a model newer than purr", async () => {
      const { session, requests } = open(vendor, [{ text: "Hi." }], { model: "brand-new-9" });
      assert.equal(textOf(await ask(session, "Hi?")), "Hi.");
      assert.equal(requests[0]?.body.model, "brand-new-9");
      // What it reasons must come back sealed, since OpenAI is told to keep nothing.
      if (vendor === "openai") {
        assert.deepEqual(requests[0]?.body.include, ["reasoning.encrypted_content"]);
      }
      // The adapter leaves out what it does not know the model to take, and that is what is told.
      const { output_config, reasoning } = requests[0]?.body ?? {};
      const sent = (vendor === "anthropic" ? output_config : reasoning)?.effort ?? null;
      const { effort, effortName } = session.answering();
      assert.deepEqual([effort, effortName], [sent, sent && "Medium"]);
      if (vendor === "anthropic") assert.equal(sent, null);
    });
  });
}

void it("names the effort of a model that takes it as room to think in", async () => {
  const { session, requests } = open("anthropic", [{ text: "Hi." }], {
    model: "claude-haiku-4-5",
    effort: "high",
  });
  await ask(session, "Hi?");
  assert.ok(requests[0]?.body.thinking.budget_tokens > 0);
  assert.equal(session.answering().effort, "high");
});

void it("sends a key to its vendor's own address alone, with purr's own headers", async () => {
  const sent: { url: string; headers: Record<string, string> }[] = [];
  const options = { vendor: "openai", key: KEY, stands: () => true } as const;
  const pinned = pinnedTo(options, async (input, init) => {
    const headers = Object.fromEntries(new Headers(init?.headers));
    sent.push({ url: new Request(input).url, headers });
    return new Response("ok");
  });
  for (const url of [
    "http://api.openai.com/v1/responses",
    "https://api.openai.com.evil.example/v1/responses",
    "https://api.openai.com:444/v1/responses",
    "https://user@api.openai.com/v1/responses",
    "https://api.openai.com/v1/files",
    "https://api.anthropic.com/v1/messages",
  ]) {
    await assert.rejects(pinned(url), /purr sends nothing/);
  }
  assert.deepEqual(sent, []);
  const headers = { authorization: "Bearer other", accept: "text/plain", cookie: "a=1" };
  await pinned("https://api.openai.com/v1/responses", { headers });
  assert.deepEqual(sent, [
    {
      url: "https://api.openai.com/v1/responses",
      headers: { authorization: `Bearer ${KEY}`, accept: "text/plain" },
    },
  ]);
});
