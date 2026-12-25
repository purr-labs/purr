// Anthropic's Messages API and OpenAI's Responses API as a scripted `fetch`: each request is
// answered with the next round, streamed as the real API streams it, and kept for the test.
export interface FakeRound {
  thinking?: string;
  text?: string;
  calls?: { id: string; name: string; input: unknown }[];
  /** Why the model stopped; by default for its calls, or because it is done. */
  stop?: "max_tokens" | "refusal";
  /** Answers with this status and error body instead. */
  fails?: { status: number; error: Record<string, unknown> };
  /** Says its text, then nothing more until the request is aborted. */
  hangs?: true;
  /** Ends the body before the model said why it stopped. */
  breaks?: true;
}

export interface FakeRequest {
  url: string;
  headers: Headers;
  // oxlint-disable-next-line typescript/no-explicit-any -- a provider's request body, read freely by tests
  body: any;
  redirect: RequestInit["redirect"];
}

type Event = Record<string, unknown> & { type: string };

const anthropicEvents = (round: FakeRound, n: number): Event[] => {
  const blocks: { block: Event; deltas: Event[] }[] = [];
  if (round.thinking !== undefined) {
    blocks.push({
      block: { type: "thinking", thinking: "", signature: "" },
      deltas: [
        { type: "thinking_delta", thinking: round.thinking },
        { type: "signature_delta", signature: `signed-${String(n)}` },
      ],
    });
  }
  if (round.text !== undefined) {
    blocks.push({
      block: { type: "text", text: "" },
      deltas: round.text.split("").map((text) => ({ type: "text_delta", text })),
    });
  }
  for (const { id, name, input } of round.calls ?? []) {
    blocks.push({
      block: { type: "tool_use", id, name, input: {} },
      deltas: [{ type: "input_json_delta", partial_json: JSON.stringify(input) }],
    });
  }
  const usage = { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 1 };
  const message = { id: `msg_${String(n)}`, type: "message", role: "assistant", content: [] };
  return [
    { type: "message_start", message: { ...message, model: "claude", stop_reason: null, usage } },
    ...blocks.flatMap(({ block, deltas }, index) => [
      { type: "content_block_start", index, content_block: block },
      ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
      { type: "content_block_stop", index },
    ]),
    ...(round.hangs || round.breaks
      ? []
      : [
          {
            type: "message_delta",
            delta: { stop_reason: round.stop ?? (round.calls ? "tool_use" : "end_turn") },
            usage: { output_tokens: 10 },
          },
          { type: "message_stop" },
        ]),
  ];
};

const openaiEvents = (round: FakeRound, n: number): Event[] => {
  const id = `resp_${String(n)}`;
  const output: Record<string, unknown>[] = [];
  const events: Event[] = [
    { type: "response.created", response: { id, model: "gpt", status: "in_progress", output: [] } },
  ];
  const item = (
    done: Record<string, unknown>,
    started: Record<string, unknown>,
    deltas: Event[],
  ) => {
    const output_index = output.length;
    events.push(
      { type: "response.output_item.added", output_index, item: { ...done, ...started } },
      ...deltas.map((delta) => ({ ...delta, output_index, item_id: done["id"] })),
      { type: "response.output_item.done", output_index, item: done },
    );
    output.push(done);
  };
  if (round.thinking !== undefined) {
    const encrypted_content = `sealed-${String(n)}`;
    const reasoning = { type: "reasoning", id: `rs_${String(n)}`, summary: [], encrypted_content };
    item(reasoning, { encrypted_content: undefined }, []);
  }
  if (round.text !== undefined) {
    const part = { type: "output_text", text: round.text, annotations: [] };
    const message = { type: "message", id: `out_${String(n)}`, role: "assistant" };
    item({ ...message, status: "completed", content: [part] }, { content: [] }, [
      { type: "response.content_part.added", content_index: 0, part: { ...part, text: "" } },
      ...round.text.split("").map((delta) => ({
        type: "response.output_text.delta",
        content_index: 0,
        delta,
      })),
      { type: "response.output_text.done", content_index: 0, text: round.text },
      { type: "response.content_part.done", content_index: 0, part },
    ]);
  }
  for (const { id: call_id, name, input } of round.calls ?? []) {
    const args = JSON.stringify(input);
    const call = { type: "function_call", id: `fc_${call_id}`, call_id, name };
    item({ ...call, arguments: args, status: "completed" }, { arguments: "" }, [
      { type: "response.function_call_arguments.delta", delta: args },
      { type: "response.function_call_arguments.done", arguments: args, name },
    ]);
  }
  if (round.hangs || round.breaks) return events;
  const usage = {
    input_tokens: 140,
    input_tokens_details: { cached_tokens: 40 },
    output_tokens: 10,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 150,
  };
  const cut = round.stop === "max_tokens" ? "max_output_tokens" : "content_filter";
  const status = round.stop === undefined ? "completed" : "incomplete";
  const incomplete_details = round.stop === undefined ? null : { reason: cut };
  events.push({
    type: `response.${status}`,
    response: { id, model: "gpt", status, output, usage, incomplete_details },
  });
  return events;
};

/** A model API that plays `rounds` in order, one a request. */
export const fakeModelApi = (
  vendor: "anthropic" | "openai",
  rounds: FakeRound[],
): { fetch: typeof fetch; requests: FakeRequest[] } => {
  const requests: FakeRequest[] = [];
  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const text = typeof init?.body === "string" ? init.body : "null";
    const headers = new Headers(init?.headers);
    requests.push({ url, headers, body: JSON.parse(text), redirect: init?.redirect });
    const round = rounds[requests.length - 1];
    if (round === undefined) throw new Error(`no round ${String(requests.length)}`);
    if (round.fails) {
      return Response.json({ type: "error", error: round.fails.error }, round.fails);
    }
    const events = (vendor === "anthropic" ? anthropicEvents : openaiEvents)(
      round,
      requests.length,
    );
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const [sequence_number, event] of events.entries()) {
          const data = JSON.stringify(vendor === "openai" ? { ...event, sequence_number } : event);
          controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${data}\n\n`));
        }
        if (!round.hangs) return controller.close();
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  return { fetch: Object.assign(answer, { preconnect: () => {} }), requests };
};
