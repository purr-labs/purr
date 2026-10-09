import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createPrOwners } from "../src/prOwners.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { scenario } from "./helpers/reviewScenario.ts";

void test("a write with a stale epoch -> 409 stale_epoch with current epoch, and lookup answers refused", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const sess = await s.session();
  const epoch = sess.stamp.epoch;
  const res = await fetch(`${s.pr}/reviewed?op=op1&epoch=${epoch + 999}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "a.ts", reviewed: true }),
  });
  assert.equal(res.status, 409);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as { code: string; epoch: number };
  assert.equal(body.code, "stale_epoch");
  assert.equal(body.epoch, epoch);

  const lookupRes = await fetch(`${s.pr}/review/ops/op1?epoch=${epoch}`);
  assert.equal(lookupRes.status, 200);
  assert.deepEqual(await lookupRes.json(), { status: "refused" });
});

void test("a write with op registered before its body: GET review/ops/<id> -> pending; finish body -> 200; lookup -> committed", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const sess = await s.session();
  const epoch = sess.stamp.epoch;
  const url = new URL(`${s.pr}/reviewed?op=op2&epoch=${epoch}`);

  const req = http.request({
    method: "POST",
    hostname: url.hostname,
    port: url.port,
    path: `${url.pathname}${url.search}`,
    headers: {
      "content-type": "application/json",
      host: url.host,
    },
  });

  req.write('{"path":');
  await new Promise((r) => setTimeout(r, 60));

  const pendingRes = await fetch(`${s.pr}/review/ops/op2?epoch=${epoch}`);
  assert.equal(pendingRes.status, 200);
  assert.deepEqual(await pendingRes.json(), { status: "pending" });

  const responsePromise = new Promise<{ status: number; body: { committed: number } }>(
    (resolve, reject) => {
      req.on("response", (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          // oxlint-disable-next-line no-unsafe-type-assertion -- test response
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) as { committed: number } });
        });
      });
      req.on("error", reject);
    },
  );

  req.end(` "a.ts", "reviewed": true, "expectedHead": "${sess.head}"}`);
  const resp = await responsePromise;
  assert.equal(resp.status, 200);
  assert.equal(typeof resp.body.committed, "number");

  const committedRes = await fetch(`${s.pr}/review/ops/op2?epoch=${epoch}`);
  assert.equal(committedRes.status, 200);
  assert.deepEqual(await committedRes.json(), {
    status: "committed",
    committed: resp.body.committed,
  });
});

void test("a lookup before the request arrives -> refused, then request -> 409 refused, state file has no mark", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const sess = await s.session();
  const epoch = sess.stamp.epoch;

  const lookupRes = await fetch(`${s.pr}/review/ops/op_unseen?epoch=${epoch}`);
  assert.equal(lookupRes.status, 200);
  assert.deepEqual(await lookupRes.json(), { status: "refused" });

  const writeRes = await fetch(`${s.pr}/reviewed?op=op_unseen&epoch=${epoch}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "a.ts", reviewed: true }),
  });
  assert.equal(writeRes.status, 409);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const writeBody = (await writeRes.json()) as { code: string };
  assert.equal(writeBody.code, "refused");

  const records = s.records();
  assert.equal(records.marks.length, 0);
});

void test("a lookup with an older epoch -> unknown-owner", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const sess = await s.session();
  const epoch = sess.stamp.epoch;

  const lookupRes = await fetch(`${s.pr}/review/ops/op_any?epoch=${epoch - 1}`);
  assert.equal(lookupRes.status, 200);
  assert.deepEqual(await lookupRes.json(), { status: "unknown-owner" });
});

void test("a duplicate of a committed request -> 200 duplicate: true with same committed, state file shows one write", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const sess = await s.session();
  const epoch = sess.stamp.epoch;

  const firstRes = await fetch(`${s.pr}/reviewed?op=op_dup&epoch=${epoch}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "a.ts", reviewed: true, expectedHead: sess.head }),
  });
  assert.equal(firstRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const firstBody = (await firstRes.json()) as { committed: number };

  const secondRes = await fetch(`${s.pr}/reviewed?op=op_dup&epoch=${epoch}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "a.ts", reviewed: true, expectedHead: sess.head }),
  });
  assert.equal(secondRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const secondBody = (await secondRes.json()) as {
    duplicate: boolean;
    status: string;
    committed: number;
  };
  assert.equal(secondBody.duplicate, true);
  assert.equal(secondBody.status, "committed");
  assert.equal(secondBody.committed, firstBody.committed);

  const records = s.records();
  assert.equal(records.marks.length, 1);
});

void test("an aborted body (req.destroy() mid-body) -> lookup refused", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const sess = await s.session();
  const epoch = sess.stamp.epoch;
  const url = new URL(`${s.pr}/reviewed?op=op_abort&epoch=${epoch}`);

  const req = http.request({
    method: "POST",
    hostname: url.hostname,
    port: url.port,
    path: `${url.pathname}${url.search}`,
    headers: {
      "content-type": "application/json",
      host: url.host,
    },
  });

  req.on("error", () => {});
  req.write('{"path":');
  await new Promise((r) => setTimeout(r, 60));
  req.destroy(new Error("aborted"));

  await new Promise((r) => setTimeout(r, 60));

  const lookupRes = await fetch(`${s.pr}/review/ops/op_abort?epoch=${epoch}`);
  assert.equal(lookupRes.status, 200);
  assert.deepEqual(await lookupRes.json(), { status: "refused" });
});

void test("every publish emits review-published with its stamp on GET /api/events", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  await s.session();

  const eventsRes = await fetch(s.events());
  assert.equal(eventsRes.status, 200);
  assert.ok(eventsRes.body);
  const reader = eventsRes.body.getReader();
  const decoder = new TextDecoder();
  let streamText = "";

  const readUntil = async (
    predicate: (text: string) => boolean,
    timeoutMs = 5000,
  ): Promise<string> => {
    const start = Date.now();
    while (!predicate(streamText)) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`timed out waiting for event; got:\n${streamText}`);
      }
      const { value, done } = await reader.read();
      if (done) break;
      streamText += decoder.decode(value, { stream: true });
    }
    return streamText;
  };

  await readUntil((txt) => txt.includes("event: hello"));

  const writeRes = await s.check("a.ts", "head", true);
  assert.equal(writeRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const writeBody = (await writeRes.json()) as { committed: number };

  await readUntil((txt) => txt.includes("event: review-published"));
  assert.ok(streamText.includes("event: review-published"));
  assert.ok(
    streamText.includes(`"revision":${writeBody.committed}`) ||
      streamText.includes(`"revision": ${writeBody.committed}`),
  );
  await reader.cancel();
});

void test("epoch must remain pinned while request body is arriving", async (t) => {
  const root = initRepo(t, "purr-epoch-pin-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const owners = createPrOwners();
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
    owners,
  });
  const beforeRes = await fetch(`${srv.pr}/session`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const before = (await beforeRes.json()) as { stamp: { epoch: number }; head: string };
  const url = new URL(`${srv.pr}/reviewed?op=slow-body&epoch=${before.stamp.epoch}`);
  const req = http.request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
  });
  const response = new Promise<{ status: number; body: { code?: string; epoch?: number } }>(
    (resolve, reject) => {
      req.on("response", (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          // oxlint-disable-next-line no-unsafe-type-assertion -- test response
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) });
        });
      });
      req.on("error", reject);
    },
  );
  req.write('{"path":');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(
    await (await fetch(`${srv.pr}/review/ops/slow-body?epoch=${before.stamp.epoch}`)).json(),
    { status: "pending" },
  );
  const release = owners.release("octo/smoke#1");
  srv.answerOpen();
  req.end(`"a.ts","reviewed":true,"expectedHead":"${before.head}"}`);
  const result = await response;
  await release;
  assert.equal(result.status, 409, "an old-epoch request must not write on the reacquired ledger");
  assert.equal(result.body.code, "stale_epoch");
});
