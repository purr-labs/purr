import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_REGEX_DEADLINE_MS, matchTexts, TextMatchError } from "./textMatch.ts";
import type { TextMatchJob, TextMatchReply } from "./textMatchWorker.ts";

/** Stands in for the worker (jsdom has none): the test sends its replies by hand. */
class FakeWorker extends EventTarget {
  readonly jobs: TextMatchJob[] = [];
  readonly terminate = vi.fn();
  postMessage(job: TextMatchJob): void {
    this.jobs.push(job);
  }
  reply(data: TextMatchReply): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

const setup = () => {
  const fake = new FakeWorker();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fake has the members matchTexts uses
  return { fake, createWorker: () => fake as unknown as Worker };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("matchTexts", () => {
  it("matches plain text without a worker", async () => {
    const createWorker = vi.fn();
    const r = await matchTexts("foo", ["a Foo", "x"], { createWorker });
    expect(r).toEqual({ spans: [[{ start: 2, end: 5 }], []], timedOut: false });
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("answers no matches for an empty query or one queryProblem names, without a worker", async () => {
    const createWorker = vi.fn();
    for (const query of ["", "/(/", "/a\\nb/", "a\nb"]) {
      const r = await matchTexts(query, ["(a\nb", "x"], { createWorker });
      expect(r).toEqual({ spans: [[], []], timedOut: false });
    }
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("answers what the worker found for every text, and ends the worker", async () => {
    const { fake, createWorker } = setup();
    const result = matchTexts("/a+/", ["aa", "b"], { createWorker });
    expect(fake.jobs).toEqual([{ query: "/a+/", texts: ["aa", "b"] }]);
    fake.reply({ index: 0, spans: [{ start: 0, end: 2 }] });
    fake.reply({ index: 1, spans: [] });
    expect(fake.terminate).not.toHaveBeenCalled();
    fake.reply({ done: true });
    await expect(result).resolves.toEqual({
      spans: [[{ start: 0, end: 2 }], []],
      timedOut: false,
    });
    expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("keeps what a regex found before its deadline, and ends the worker", async () => {
    const { fake, createWorker } = setup();
    const result = matchTexts("/a+/", ["aa", "slow"], { createWorker, deadlineMs: 20 });
    fake.reply({ index: 0, spans: [{ start: 0, end: 2 }] });
    await expect(result).resolves.toEqual({
      spans: [[{ start: 0, end: 2 }], []],
      timedOut: true,
    });
    expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("gives a regex CLIENT_REGEX_DEADLINE_MS unless told otherwise", async () => {
    vi.useFakeTimers();
    const { fake, createWorker } = setup();
    const result = matchTexts("/a+/", ["slow"], { createWorker });
    await vi.advanceTimersByTimeAsync(CLIENT_REGEX_DEADLINE_MS - 1);
    expect(fake.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ spans: [[]], timedOut: true });
  });

  it("ends the worker and rejects when aborted", async () => {
    const { fake, createWorker } = setup();
    const controller = new AbortController();
    const result = matchTexts("/a+/", ["aa"], { createWorker, signal: controller.signal });
    const reason = new Error("superseded");
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("rejects without a worker when already aborted", async () => {
    const createWorker = vi.fn();
    const reason = new Error("superseded");
    const signal = AbortSignal.abort(reason);
    await expect(matchTexts("/a+/", ["aa"], { createWorker, signal })).rejects.toBe(reason);
    await expect(matchTexts("a", ["aa"], { createWorker, signal })).rejects.toBe(reason);
    expect(createWorker).not.toHaveBeenCalled();
  });

  it.each(["error", "messageerror"])("ends the worker and rejects on %s", async (type) => {
    const { fake, createWorker } = setup();
    const result = matchTexts("/a+/", ["aa"], { createWorker });
    fake.dispatchEvent(new Event(type));
    await expect(result).rejects.toBeInstanceOf(TextMatchError);
    expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("rejects when the worker cannot be created", async () => {
    const createWorker = () => {
      throw new Error("blocked");
    };
    await expect(matchTexts("/a+/", ["aa"], { createWorker })).rejects.toBeInstanceOf(
      TextMatchError,
    );
  });

  it("ends the worker and rejects when the job cannot be sent to it", async () => {
    const { fake, createWorker } = setup();
    fake.postMessage = () => {
      throw new Error("not cloneable");
    };
    await expect(matchTexts("/a+/", ["aa"], { createWorker })).rejects.toBeInstanceOf(
      TextMatchError,
    );
    expect(fake.terminate).toHaveBeenCalledOnce();
  });
});

describe("textMatchWorker", () => {
  it("posts every match of each text in turn, then that it is done", async () => {
    const post = vi.spyOn(self, "postMessage").mockImplementation(() => {});
    await import("./textMatchWorker.ts");
    const job: TextMatchJob = { query: "/a+/", texts: ["aa b a", "b"] };
    self.dispatchEvent(new MessageEvent("message", { data: job }));
    expect(post.mock.calls.map(([reply]) => reply)).toEqual([
      {
        index: 0,
        spans: [
          { start: 0, end: 2 },
          { start: 5, end: 6 },
        ],
      },
      { index: 1, spans: [] },
      { done: true },
    ]);
  });
});
