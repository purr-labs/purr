import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { formattingUpdatedEventSchema, moveIndexUpdatedEventSchema } from "@purr/api-types";
import { startServer } from "../src/server.ts";
import { githubChangeRef } from "../src/providers/dispatch.ts";
import { testChangeId } from "./helpers/localProvider.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  BOOT_ID,
  EventBroker,
  publishCheckAnnotationsUpdated,
  publishMoveIndexUpdated,
  publishReviewRecordsUpdated,
  resetForTests,
  type PurrEventPayloadMap,
} from "../src/events.ts";

type MoveIndexUpdated = PurrEventPayloadMap["move-index-updated"];
type CheckAnnotationsUpdated = PurrEventPayloadMap["check-annotations-updated"];
type ReviewRecordsUpdated = PurrEventPayloadMap["review-records-updated"];

interface TestSseClient {
  chunks: string[];
  ended: boolean;
  req: http.ClientRequest;
  res: http.IncomingMessage;
  close: () => void;
  waitFor: (predicate: (chunks: string[]) => boolean, timeoutMs?: number) => Promise<string>;
}

const waitFor = async (
  predicate: () => boolean,
  what: string,
  timeoutMs = 3_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(`timed out waiting for: ${what}`);
};

const connectSse = async (
  baseUrl: string,
  options?: { headers?: http.OutgoingHttpHeaders },
): Promise<TestSseClient> => {
  return new Promise((resolve, _reject) => {
    const chunks: string[] = [];
    let ended = false;
    const req = http.get(
      `${baseUrl}/api/events`,
      { headers: { origin: baseUrl, ...options?.headers } },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          ended = true;
        });
        const client: TestSseClient = {
          chunks,
          get ended() {
            return ended;
          },
          req,
          res,
          close: () => {
            req.destroy();
          },
          waitFor: async (predicate, timeoutMs = 3_000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              if (predicate(chunks)) return chunks.join("");
              await new Promise((r) => setTimeout(r, 15));
            }
            throw new Error(`Timeout waiting for chunks. Got: ${JSON.stringify(chunks)}`);
          },
        };
        resolve(client);
      },
    );
    req.on("error", (_err) => {
      if (!ended) {
        // In case error happened during connect
        // Note: req.destroy() will emit ECONNRESET on req, which is expected after connect
      }
    });
  });
};

const startTestServer = async (
  t: TestContext,
  brokerOrOptions?: EventBroker | { heartbeatIntervalMs?: number },
): Promise<{
  url: string;
  server: http.Server;
  broker: EventBroker;
}> => {
  resetForTests();
  const eventBroker =
    brokerOrOptions instanceof EventBroker ? brokerOrOptions : new EventBroker(brokerOrOptions);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const server = await startServer({
    initial: null,
    port: 0,
    eventBroker,
    github: gh.github,
    connectivity: gh.connectivity,
  });

  t.after(() => {
    try {
      server.close();
    } catch {
      // already closed
    }
    resetForTests();
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    server,
    broker: eventBroker,
  };
};

interface Named {
  owner: string;
  repo: string;
  number: number;
}

/** What an event says beside its PR, as a publisher hands it over: the broker names the PR. */
const bodyOf = <T extends Named>({ owner: _owner, repo: _repo, number: _number, ...body }: T) =>
  body;

/** A PR event as it goes out: its PR's locator on github.com in place of the ref, then its fields. */
const onWire = <T extends Named>({ owner, repo, number, ...rest }: T) => ({
  locator: `github:github.com:${owner}/${repo}#${number}`,
  ...rest,
});

/** A move-index event as it goes out: its server, locator and repo path in place of the ref. */
const moveOnWire = <T extends Named>({ owner, repo, number, ...rest }: T) => ({
  host: "github.com",
  locator: `github:github.com:${owner}/${repo}#${number}`,
  repoPath: `${owner}/${repo}`,
  ...rest,
});

void test("a client connects and receives a broadcast event with correct SSE framing", async (t) => {
  const { url, broker } = await startTestServer(t);

  const client = await connectSse(url);
  t.after(() => client.close());

  assert.equal(client.res.statusCode, 200);
  assert.equal(client.res.headers["content-type"], "text/event-stream");
  assert.equal(client.res.headers["cache-control"], "no-cache");
  assert.equal(client.res.headers["connection"], "keep-alive");

  // Immediate flush comment
  await client.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  assert.equal(broker.connectionCount, 1);

  const payload: MoveIndexUpdated = {
    owner: "octo",
    repo: "purr",
    number: 173,
    scope: "head",
    base: "0123456789abcdef0123456789abcdef01234567",
    head: "fedcba9876543210fedcba9876543210fedcba98",
  };

  publishMoveIndexUpdated(githubChangeRef("github.com", payload), bodyOf(payload));

  const raw = await client.waitFor((chunks) =>
    chunks.some((c) => c.includes("event: move-index-updated\n")),
  );

  const expectedFraming = `event: move-index-updated\ndata: ${JSON.stringify(moveOnWire(payload))}\n\n`;
  assert.ok(
    raw.includes(expectedFraming),
    `expected SSE framing ${JSON.stringify(expectedFraming)}, got ${JSON.stringify(raw)}`,
  );
});

void test("two clients both receive a broadcast", async (t) => {
  const { url, broker } = await startTestServer(t);

  const client1 = await connectSse(url);
  t.after(() => client1.close());
  const client2 = await connectSse(url);
  t.after(() => client2.close());

  await client1.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  await client2.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  assert.equal(broker.connectionCount, 2);

  const payload: MoveIndexUpdated = {
    owner: "octo",
    repo: "purr",
    number: 200,
    scope: "head",
    base: "base-sha",
    head: "head-sha",
  };

  publishMoveIndexUpdated(githubChangeRef("github.com", payload), bodyOf(payload));

  const expectedFraming = `event: move-index-updated\ndata: ${JSON.stringify(moveOnWire(payload))}\n\n`;

  const raw1 = await client1.waitFor((chunks) => chunks.some((c) => c.includes(expectedFraming)));
  const raw2 = await client2.waitFor((chunks) => chunks.some((c) => c.includes(expectedFraming)));

  assert.ok(raw1.includes(expectedFraming));
  assert.ok(raw2.includes(expectedFraming));
});

void test("a disconnected client is deregistered and does not break a later broadcast", async (t) => {
  const { url, broker } = await startTestServer(t);

  const client1 = await connectSse(url);
  const client2 = await connectSse(url);
  t.after(() => client2.close());

  await client1.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  await client2.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  assert.equal(broker.connectionCount, 2);

  // Disconnect client 1
  client1.close();

  // Wait for client1 to be deregistered from the broker
  await waitFor(() => broker.connectionCount === 1, "client1 deregistration");

  // Broadcast another event
  const payload: MoveIndexUpdated = {
    owner: "octo",
    repo: "purr",
    number: 201,
    scope: "head",
    base: "base-2",
    head: "head-2",
  };

  assert.doesNotThrow(() => {
    publishMoveIndexUpdated(githubChangeRef("github.com", payload), bodyOf(payload));
  });

  const expectedFraming = `event: move-index-updated\ndata: ${JSON.stringify(moveOnWire(payload))}\n\n`;
  const raw2 = await client2.waitFor((chunks) => chunks.some((c) => c.includes(expectedFraming)));
  assert.ok(raw2.includes(expectedFraming));
});

void test("after server.close(), no stream remains open and no heartbeat timer is still scheduled", async (t) => {
  const { url, server, broker } = await startTestServer(t);

  const client1 = await connectSse(url);
  const client2 = await connectSse(url);

  await client1.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  await client2.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));

  assert.equal(broker.connectionCount, 2);
  assert.equal(broker.heartbeatCount, 2);

  // Close the server cleanly
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });

  // Client response streams must end promptly because the server ended them
  await waitFor(() => client1.ended && client2.ended, "client streams to end on server.close()");

  // Direct assertions on the broker's lifecycle state
  assert.equal(broker.connectionCount, 0, "expected 0 open connections after server.close()");
  assert.equal(
    broker.heartbeatCount,
    0,
    "expected 0 scheduled heartbeat timers after server.close()",
  );
  assert.equal(broker.isClosed, true, "expected broker to be marked closed");
  assert.equal(client1.ended, true, "expected client1 stream to be ended");
  assert.equal(client2.ended, true, "expected client2 stream to be ended");
});

void test("broadcasting with no listeners is a no-op, not an error", async (t) => {
  const { broker } = await startTestServer(t);

  assert.equal(broker.connectionCount, 0);

  const payload: MoveIndexUpdated = {
    owner: "octo",
    repo: "purr",
    number: 1,
    scope: "head",
    base: "b1",
    head: "h1",
  };

  // Must not throw when 0 listeners exist
  assert.doesNotThrow(() => {
    publishMoveIndexUpdated(githubChangeRef("github.com", payload), bodyOf(payload));
  });
  assert.doesNotThrow(() => {
    broker.broadcastAbout("move-index-updated", githubChangeRef("github.com", payload), payload);
  });
});

void test("heartbeat comment line is emitted on an interval without keeping event loop alive", async (t) => {
  // Use a short interval for testing heartbeat emissions
  const { url } = await startTestServer(t, { heartbeatIntervalMs: 40 });

  const client = await connectSse(url);
  t.after(() => client.close());

  // Wait for at least one heartbeat comment line
  const raw = await client.waitFor(
    (chunks) => chunks.some((c) => c.includes(": heartbeat\n\n")),
    2_000,
  );

  assert.ok(raw.includes(": heartbeat\n\n"), `expected heartbeat line, got ${raw}`);
});

void test("a client connects and receives a check-annotations-updated broadcast event with correct SSE framing", async (t) => {
  const { url, broker } = await startTestServer(t);

  const client = await connectSse(url);
  t.after(() => client.close());

  await client.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  assert.equal(broker.connectionCount, 1);

  const payload: CheckAnnotationsUpdated = {
    owner: "octo",
    repo: "purr",
    number: 173,
    commit: "fedcba9876543210fedcba9876543210fedcba98",
  };

  publishCheckAnnotationsUpdated(githubChangeRef("github.com", payload), bodyOf(payload));

  const raw = await client.waitFor((chunks) =>
    chunks.some((c) => c.includes("event: check-annotations-updated\n")),
  );

  const expectedFraming = `event: check-annotations-updated\ndata: ${JSON.stringify(onWire(payload))}\n\n`;
  assert.ok(
    raw.includes(expectedFraming),
    `expected SSE framing ${JSON.stringify(expectedFraming)}, got ${JSON.stringify(raw)}`,
  );
});

void test("a client connects and receives a review-records-updated broadcast event with correct SSE framing", async (t) => {
  const { url, broker } = await startTestServer(t);

  const client = await connectSse(url);
  t.after(() => client.close());

  await client.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  assert.equal(broker.connectionCount, 1);

  const payload: ReviewRecordsUpdated = { owner: "octo", repo: "purr", number: 173 };
  publishReviewRecordsUpdated(githubChangeRef("github.com", payload));

  const raw = await client.waitFor((chunks) =>
    chunks.some((c) => c.includes("event: review-records-updated\n")),
  );
  const expectedFraming = `event: review-records-updated\ndata: ${JSON.stringify(onWire(payload))}\n\n`;
  assert.ok(
    raw.includes(expectedFraming),
    `expected SSE framing ${JSON.stringify(expectedFraming)}, got ${JSON.stringify(raw)}`,
  );
});

void test("every connection opens with the server's boot id, the same for the process", async (t) => {
  const { url } = await startTestServer(t);
  const hello = async (): Promise<string> => {
    const client = await connectSse(url);
    t.after(() => client.close());
    await client.waitFor((chunks) => chunks.join("").includes("event: hello\n"));
    const match = /event: hello\ndata: (.*)\n\n/.exec(client.chunks.join(""));
    const parsed: unknown = JSON.parse(match?.[1] ?? "null");
    assert.ok(parsed && typeof parsed === "object" && "bootId" in parsed);
    return String(parsed.bootId);
  };
  const first = await hello();
  assert.ok(first.length > 0);
  assert.equal(await hello(), first);
  assert.equal(first, BOOT_ID);
});

void test("a PR event goes out with its locator on the PR's host in place of its ref; other events are as given", async (t) => {
  const { url, broker } = await startTestServer(t);
  const host = "GHE.example:8443";
  const client = await connectSse(url);
  t.after(() => client.close());
  await client.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  broker.publishStatusChanged(githubChangeRef(host, { owner: "Octo", repo: "Purr", number: 7 }));
  // A number no locator can name: the event is not sent.
  broker.publishStatusChanged(
    githubChangeRef(host, { owner: "Octo", repo: "Purr", number: 1234567890 }),
  );
  broker.publishWhitespaceModeChanged({ mode: "hidden" });
  broker.publishAuthChanged("github.com");
  const raw = await client.waitFor((chunks) => chunks.join("").includes("event: auth-changed"));
  for (const framing of [
    `event: status-changed\ndata: {"locator":"github:ghe.example:8443:octo/purr#7"}\n\n`,
    `event: whitespace-mode\ndata: {"mode":"hidden"}\n\n`,
    `event: auth-changed\ndata: {"host":"github.com"}\n\n`,
  ]) {
    assert.ok(
      raw.includes(framing),
      `expected ${JSON.stringify(framing)} in ${JSON.stringify(raw)}`,
    );
  }
  // Events go out in order, so the later auth-changed proves the unnamed PR's event was dropped.
  assert.ok(!raw.includes("1234567890"), "an event for a PR no locator names is not sent");
  assert.equal(raw.split("event: status-changed").length - 1, 1, "one status-changed event");
});

void test("an event of a commit, which has no locator, names its server", async (t) => {
  const { url, broker } = await startTestServer(t);
  const client = await connectSse(url);
  t.after(() => client.close());
  await client.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  const commit = { owner: "Octo", repo: "Purr", number: 0 };
  const moved = { scope: "commit:abc", base: "b", head: "h" };
  const formatted = { scope: "commit:abc", path: "a.ts" };
  for (const host of ["github.com", "GHE.example:8443"]) {
    broker.publishMoveIndexUpdated(githubChangeRef(host, commit), moved);
    broker.publishFormattingUpdated(githubChangeRef(host, commit), formatted);
  }
  // A local change's are on no server.
  const local = await testChangeId("purr", 7, { owner: "octo", repo: "purr" });
  broker.publishMoveIndexUpdated(local, moved);
  broker.publishAuthChanged("github.com");
  const raw = await client.waitFor((chunks) => chunks.join("").includes("event: auth-changed"));
  const sent = [...raw.matchAll(/^event: (move-index|formatting)-updated\ndata: (.*)$/gm)].map(
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    ([, name, data]) => [name, JSON.parse(data!) as Record<string, unknown>] as const,
  );
  const repoPath = "octo/purr";
  assert.deepEqual(sent, [
    ...["github.com", "ghe.example:8443"].flatMap((host) => [
      ["move-index", { host, locator: null, repoPath, ...moved }],
      ["formatting", { host, locator: null, repoPath, ...formatted }],
    ]),
    ["move-index", { locator: "testlocal:local:purr#7", repoPath, ...moved }],
  ]);
  // The client's own reading of them keeps it.
  const [, first] = sent[0]!;
  assert.equal(moveIndexUpdatedEventSchema.parse(first).host, "github.com");
  assert.equal(formattingUpdatedEventSchema.parse(sent[1]![1]).host, "github.com");
});

void test("a local change's event goes out under its own locator, never re-located as GitHub's", async (t) => {
  const { url, broker } = await startTestServer(t);
  const client = await connectSse(url);
  t.after(() => client.close());
  await client.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  // Shown as GitHub's `octo/purr#7`, and still its own change.
  const local = await testChangeId("purr", 7, { owner: "octo", repo: "purr" });
  broker.publishStatusChanged(local);
  broker.publishStatusChanged(
    githubChangeRef("github.com", { owner: "octo", repo: "purr", number: 7 }),
  );
  broker.publishAuthChanged("github.com");
  const raw = await client.waitFor((chunks) => chunks.join("").includes("event: auth-changed"));
  // Each named by its locator alone: a local change's own, never re-located as GitHub's.
  for (const ref of [
    { locator: "testlocal:local:purr#7" },
    { locator: "github:github.com:octo/purr#7" },
  ]) {
    const framing = `event: status-changed\ndata: ${JSON.stringify(ref)}\n\n`;
    assert.ok(
      raw.includes(framing),
      `expected ${JSON.stringify(framing)} in ${JSON.stringify(raw)}`,
    );
  }
});

void test("one broker names two hosts' changes with their own locators", async (t) => {
  const { url, broker } = await startTestServer(t);
  const client = await connectSse(url);
  t.after(() => client.close());
  await client.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));
  const ref = { owner: "octo", repo: "purr", number: 7 };
  const hosts = ["github.com", "ghe.example"];
  for (const host of hosts) {
    broker.publishStatusChanged(githubChangeRef(host, ref));
    broker.broadcast("merge-operation", {
      host,
      prKey: "octo/purr#7",
      opId: "op-1",
      origin: "ours",
      state: "pending",
      startedAt: "2026-12-27T00:00:00Z",
      revision: "r1",
      clientToken: "token-1",
      requested: { action: "merge", bypass: false },
      target: "main",
      layers: null,
      acked: false,
    });
  }
  broker.publishAuthChanged("github.com");
  const raw = await client.waitFor((chunks) => chunks.join("").includes("event: auth-changed"));
  const sent = [...raw.matchAll(/^event: (status-changed|merge-operation)\ndata: (.*)$/gm)].map(
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    ([, name, data]) => [name, JSON.parse(data!) as Record<string, unknown>] as const,
  );
  assert.deepEqual(
    sent.map(([name, data]) => [name, data.locator]),
    hosts.flatMap((host) => [
      ["status-changed", `github:${host}:octo/purr#7`],
      ["merge-operation", `github:${host}:octo/purr#7`],
    ]),
  );
  // The locator alone says which host: what goes over the wire gains no field.
  for (const [, data] of sent) assert.ok(!("host" in data) && !("prKey" in data));
});
