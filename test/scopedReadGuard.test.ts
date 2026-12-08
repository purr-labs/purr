// A scoped read's answer is held to the binding incarnation it was admitted under: refused before
// its headers once the binding ends, cut mid-stream once it ends after them, and a route that
// failed meanwhile answers the ended binding, never an error raised inside its own refusal.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { BindingGoneError } from "../src/identityContexts.ts";
import { guardScopedRead } from "../src/scopedReadGuard.ts";

/** A server answering every request with `answer`; its URL. */
const serve = async (
  t: TestContext,
  answer: (res: ServerResponse) => Promise<void>,
): Promise<string> => {
  const server = createServer((_req, res) => {
    void answer(res);
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}/`;
};

void test("a stream whose binding ends after its headers is cut before its next write", async (t) => {
  let standing = true;
  let resume!: () => void;
  const paused = new Promise<void>((done) => {
    resume = done;
  });
  const written: boolean[] = [];
  let finished!: () => void;
  const done = new Promise<void>((settle) => {
    finished = settle;
  });
  const url = await serve(t, async (res) => {
    guardScopedRead(res, () => standing);
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    written.push(res.write("first\n"));
    await paused;
    written.push(res.write("second\n"));
    res.end();
    finished();
  });
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const reader = response.body?.getReader();
  assert.ok(reader);
  const decoder = new TextDecoder();
  const head = await reader.read();
  assert.equal(decoder.decode(head.value), "first\n");
  // The binding ends mid-stream; the route writes on.
  standing = false;
  resume();
  await done;
  assert.deepEqual(written, [true, false], "the write after the binding ended went nowhere");
  let rest = "";
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      rest += decoder.decode(next.value);
    }
    assert.fail("a cut stream read as a whole one");
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
  }
  assert.equal(rest, "", "nothing after the binding ended reached the client");
});

void test("an answer whose binding ended before its headers is refused at writeHead", async (t) => {
  let refused: unknown = null;
  const url = await serve(t, async (res) => {
    const guard = guardScopedRead(res, () => false);
    try {
      res.writeHead(200).end("bytes");
    } catch (error) {
      refused = error;
      const answered = guard.settle(error);
      // The refusal that answers instead is not checked again.
      res.writeHead(409).end(String(answered instanceof BindingGoneError));
    }
  });
  const response = await fetch(url);
  assert.ok(refused instanceof BindingGoneError);
  assert.equal(response.status, 409);
  assert.equal(await response.text(), "true");
});

void test("a route that failed while its binding ended answers the ended binding", async (t) => {
  let standing = true;
  const url = await serve(t, async (res) => {
    const guard = guardScopedRead(res, () => standing);
    try {
      // The route fails, after the binding ended and before any headers went out.
      standing = false;
      throw new Error("GitHub answered 500");
    } catch (error) {
      const answered = guard.settle(error);
      // Answered without a second check, which would throw inside the refusal.
      res.writeHead(answered instanceof BindingGoneError ? 409 : 500).end();
    }
  });
  assert.equal((await fetch(url)).status, 409);
});

void test("a route that failed while its binding stands answers its own error", async (t) => {
  const url = await serve(t, async (res) => {
    const guard = guardScopedRead(res, () => true);
    const failure = new Error("GitHub answered 500");
    res.writeHead(guard.settle(failure) === failure ? 500 : 409).end();
  });
  assert.equal((await fetch(url)).status, 500);
});
