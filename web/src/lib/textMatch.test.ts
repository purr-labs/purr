import { plainQuery } from "@purr/search-query";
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

const at = (start: number) => ({ start, end: start + 1 });

describe("matchTexts", () => {
  it("matches plain text without a worker", async () => {
    const createWorker = vi.fn();
    const r = await matchTexts(plainQuery("foo"), ["a Foo", "x"], { createWorker });
    expect(r).toEqual({ spans: [[{ start: 2, end: 5 }], []], timedOut: false });
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("stops at a limit over all the texts, and says when there was more", async () => {
    const texts = ["a a", "a a", "a"];
    const spans = [[at(0), at(2)], [at(0)], []];
    const search = (limit: number) => matchTexts(plainQuery("a"), texts, { limit });
    await expect(search(3)).resolves.toEqual({ spans, timedOut: false, capped: true });
    expect((await search(5)).capped).toBeUndefined();
    const from = await matchTexts(plainQuery("a"), texts, { limit: 1, start: 1 });
    expect(from.spans).toEqual([[at(2)], [], []]);
  });

  it("gives a regex's worker its limits, and answers what it says of them", async () => {
    const { fake, createWorker } = setup();
    const result = matchTexts(plainQuery("/a/"), ["a a"], { createWorker, limit: 1, start: 1 });
    expect(fake.jobs).toEqual([{ query: plainQuery("/a/"), texts: ["a a"], limit: 1, start: 1 }]);
    fake.reply({ index: 0, spans: [at(2)] });
    fake.reply({ done: true, capped: true });
    await expect(result).resolves.toEqual({ spans: [[at(2)]], timedOut: false, capped: true });
  });

  it("answers no matches for an empty query or one queryProblem names, without a worker", async () => {
    const createWorker = vi.fn();
    for (const query of ["", "/(/", "/a\\nb/", "a\nb"]) {
      const r = await matchTexts(plainQuery(query), ["(a\nb", "x"], { createWorker });
      expect(r).toEqual({ spans: [[], []], timedOut: false });
    }
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("reads a plain query's options without a worker, and sends a regex's to one", async () => {
    const { fake, createWorker } = setup();
    const query = { ...plainQuery("Foo"), matchCase: true, wholeWord: true };
    const r = await matchTexts(query, ["foo Foobar Foo"], { createWorker });
    expect(r).toEqual({ spans: [[{ start: 11, end: 14 }]], timedOut: false });
    expect(fake.jobs).toEqual([]);

    const regex = { ...query, regex: true };
    void matchTexts(regex, ["Foo"], { createWorker });
    expect(fake.jobs).toEqual([{ query: regex, texts: ["Foo"] }]);
    const bad = matchTexts({ ...regex, text: "a)(b" }, ["a)(b"], { createWorker });
    await expect(bad).resolves.toEqual({ spans: [[]], timedOut: false });
    expect(fake.jobs).toHaveLength(1);
  });

  it("answers what the worker found for every text, and ends the worker", async () => {
    const { fake, createWorker } = setup();
    const result = matchTexts(plainQuery("/a+/"), ["aa", "b"], { createWorker });
    expect(fake.jobs).toEqual([{ query: plainQuery("/a+/"), texts: ["aa", "b"] }]);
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
    const result = matchTexts(plainQuery("/a+/"), ["aa", "slow"], { createWorker, deadlineMs: 20 });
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
    const result = matchTexts(plainQuery("/a+/"), ["slow"], { createWorker });
    await vi.advanceTimersByTimeAsync(CLIENT_REGEX_DEADLINE_MS - 1);
    expect(fake.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ spans: [[]], timedOut: true });
  });

  it("ends the worker and rejects when aborted", async () => {
    const { fake, createWorker } = setup();
    const controller = new AbortController();
    const result = matchTexts(plainQuery("/a+/"), ["aa"], {
      createWorker,
      signal: controller.signal,
    });
    const reason = new Error("superseded");
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("rejects without a worker when already aborted", async () => {
    const createWorker = vi.fn();
    const reason = new Error("superseded");
    const signal = AbortSignal.abort(reason);
    await expect(matchTexts(plainQuery("/a+/"), ["aa"], { createWorker, signal })).rejects.toBe(
      reason,
    );
    await expect(matchTexts(plainQuery("a"), ["aa"], { createWorker, signal })).rejects.toBe(
      reason,
    );
    expect(createWorker).not.toHaveBeenCalled();
  });

  it.each(["error", "messageerror"])("ends the worker and rejects on %s", async (type) => {
    const { fake, createWorker } = setup();
    const result = matchTexts(plainQuery("/a+/"), ["aa"], { createWorker });
    fake.dispatchEvent(new Event(type));
    await expect(result).rejects.toBeInstanceOf(TextMatchError);
    expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("rejects when the worker cannot be created", async () => {
    const createWorker = () => {
      throw new Error("blocked");
    };
    await expect(matchTexts(plainQuery("/a+/"), ["aa"], { createWorker })).rejects.toBeInstanceOf(
      TextMatchError,
    );
  });

  it("ends the worker and rejects when the job cannot be sent to it", async () => {
    const { fake, createWorker } = setup();
    fake.postMessage = () => {
      throw new Error("not cloneable");
    };
    await expect(matchTexts(plainQuery("/a+/"), ["aa"], { createWorker })).rejects.toBeInstanceOf(
      TextMatchError,
    );
    expect(fake.terminate).toHaveBeenCalledOnce();
  });
});

describe("textMatchWorker", () => {
  it("posts every match of each text that has one, in turn, then that it is done", async () => {
    const post = vi.spyOn(self, "postMessage").mockImplementation(() => {});
    await import("./textMatchWorker.ts");
    const job: TextMatchJob = { query: plainQuery("/a+/"), texts: ["b", "aa b a", "", "ba"] };
    self.dispatchEvent(new MessageEvent("message", { data: job }));
    expect(post.mock.calls.map(([reply]) => reply)).toEqual([
      {
        index: 1,
        spans: [
          { start: 0, end: 2 },
          { start: 5, end: 6 },
        ],
      },
      { index: 3, spans: [{ start: 1, end: 2 }] },
      { done: true },
    ]);
  });

  it("stops at the job's limit", async () => {
    const post = vi.spyOn(self, "postMessage").mockImplementation(() => {});
    await import("./textMatchWorker.ts");
    const job: TextMatchJob = { query: plainQuery("/a/"), texts: ["aaa", "a", "a"], limit: 2 };
    self.dispatchEvent(new MessageEvent("message", { data: { ...job, start: 1 } }));
    self.dispatchEvent(new MessageEvent("message", { data: job }));
    expect(post.mock.calls.map(([reply]) => reply)).toEqual([
      { index: 0, spans: [at(1), at(2)] },
      { done: true, capped: true },
      { index: 0, spans: [at(0), at(1)] },
      { done: true, capped: true },
    ]);
  });

  it("matches by the job's options", async () => {
    const post = vi.spyOn(self, "postMessage").mockImplementation(() => {});
    await import("./textMatchWorker.ts");
    const query = { text: "foo|foobar", matchCase: true, wholeWord: true, regex: true };
    const job: TextMatchJob = { query, texts: ["Foo foobar"] };
    self.dispatchEvent(new MessageEvent("message", { data: job }));
    expect(post.mock.calls.map(([reply]) => reply)).toEqual([
      { index: 0, spans: [{ start: 4, end: 10 }] },
      { done: true },
    ]);
  });
});
