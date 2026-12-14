// The demo's scenarios as data: each read and checked before it is served (its schema, its paths,
// every place it names, a history that builds the same commits everywhere), and several served
// side by side by one provider, each change with its own marks, drafts, pushes and resets.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  CLIENT_PROTOCOL,
  CLIENT_PROTOCOL_HEADER,
  DEMO_PROVIDER,
  newOperationId,
} from "@purr/api-types";
import { demoChangeName, demoRegistration } from "../src/providers/demo/provider.ts";
import { localChangeFiles } from "../src/providers/local/namespace.ts";
import { buildDemoRepository } from "../src/providers/demo/repository.ts";
import {
  DemoScenarioError,
  demoScenariosDir,
  discoverDemoScenarios,
  loadDemoScenario,
} from "../src/providers/demo/scenarios.ts";
import { validateDemoScenario } from "../src/providers/demo/validate.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fetchWithoutClient } from "./helpers/currentClient.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

const TYPESCRIPT = join(demoScenariosDir(), "typescript");

/** A copy of TypeScript's scenario as `id` under `root`, changed by `edit` (its metadata). */
const fixture = (
  root: string,
  id: string,
  edit: (meta: Record<string, unknown>) => void = () => {},
): string => {
  const dir = join(root, id);
  cpSync(TYPESCRIPT, dir, { recursive: true });
  const file = join(dir, "metadata.json");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
  const meta = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  edit(meta);
  writeFileSync(file, JSON.stringify(meta, null, 2));
  return dir;
};

/** A second language: TypeScript's story under its own id, change name, language and order. */
const second = (meta: Record<string, unknown>): void => {
  meta.language = "Second";
  meta.order = 1;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
  const change = meta.change as Record<string, unknown>;
  delete change.name;
};

/** The problems loading `dir` reports, or none. */
const problemsOf = async (dir: string): Promise<readonly string[]> => {
  try {
    await loadDemoScenario(dir);
    return [];
  } catch (error) {
    assert.ok(error instanceof DemoScenarioError, String(error));
    return error.problems;
  }
};

const has = (problems: readonly string[], text: string): void => {
  assert.ok(
    problems.some((problem) => problem.includes(text)),
    `expected a problem with ${JSON.stringify(text)}; got:\n${problems.join("\n")}`,
  );
};

/** `meta.threads[0].anchor.text` set to `text`. */
const firstThreadAnchor =
  (text: string) =>
  (meta: Record<string, unknown>): void => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
    const threads = meta.threads as { anchor: { text: string } }[];
    const first = threads[0];
    assert.ok(first);
    first.anchor.text = text;
  };

void test("every shipped scenario loads and validates: its places resolve and its history builds the same commits twice", async () => {
  const { scenarios, problems } = await discoverDemoScenarios();
  assert.deepEqual(problems, []);
  assert.equal(scenarios[0]?.id, "typescript");
  for (const scenario of scenarios) {
    assert.deepEqual(await validateDemoScenario(scenario), [], scenario.id);
  }
});

void test("TypeScript's scenario keeps the first demo's change name, places and threads", async () => {
  const scenario = await loadDemoScenario(TYPESCRIPT);
  assert.equal(scenario.change.name, "sandbox");
  assert.deepEqual(
    {
      movedSource: scenario.targets.movedSource.line,
      movedTarget: scenario.targets.movedTarget.line,
      valueFlow: [scenario.targets.valueFlow.line, scenario.targets.valueFlow.column],
    },
    { movedSource: 13, movedTarget: 5, valueFlow: [18, 8] },
  );
  assert.deepEqual(
    scenario.threads.map(({ id, path, line }) => ({ id, path, line })),
    [
      { id: "demo-thread-ttl-clamp", path: "src/cache/ttlStore.ts", line: 7 },
      { id: "demo-thread-cache-hit", path: "src/auth/middleware.ts", line: 21 },
      { id: "demo-thread-skew", path: "src/auth/validator.ts", line: 21 },
    ],
  );
});

void test("an anchor no line holds is reported missing", async (t) => {
  const dir = fixture(tmpDir(t, "purr-scenario-"), "missing", firstThreadAnchor("no such line"));
  has(await problemsOf(dir), "missing anchor");
});

void test("an anchor several lines hold is reported ambiguous, with the lines", async (t) => {
  const dir = fixture(tmpDir(t, "purr-scenario-"), "ambiguous", firstThreadAnchor("return null;"));
  has(await problemsOf(dir), "ambiguous anchor: lines");
});

void test("a scenario whose tour has no inbox thread to work through is refused", async (t) => {
  const dir = fixture(tmpDir(t, "purr-scenario-"), "no-inbox", (meta) => {
    meta.inboxThreads = [];
  });
  has(await problemsOf(dir), "inboxThreads: names no thread");
});

void test("a target whose symbol is not on its line, or whose span never ends, is reported", async (t) => {
  const dir = fixture(tmpDir(t, "purr-scenario-"), "targets", (meta) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
    const targets = meta.targets as Record<string, Record<string, string>>;
    targets.valueFlow!.symbol = "notThere";
    targets.behaviorChange!.endText = "never a whole line";
  });
  const problems = await problemsOf(dir);
  has(problems, `"notThere" is not on line`);
  has(problems, "from line 26 on is exactly");
});

void test("paths that leave the repository, name .git, or are written and deleted at once are refused", async (t) => {
  const root = tmpDir(t, "purr-scenario-");
  const dir = fixture(root, "paths");
  const meta = join(dir, "commits", "change-2", "metadata.json");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the commit's own metadata
  const commit = JSON.parse(readFileSync(meta, "utf8")) as Record<string, unknown>;
  commit.deletions = ["../escape", ".git/config", "src/auth/validator.ts", "a//b"];
  writeFileSync(meta, JSON.stringify(commit));
  const problems = await problemsOf(dir);
  has(problems, `"../escape" is not a repository path`);
  has(problems, `".git/config" is not a repository path`);
  has(problems, `"a//b" is not a repository path`);
  has(problems, "both writes and deletes src/auth/validator.ts");
});

void test("main and the change touching one path is refused: the push reapplies the change's files", async (t) => {
  const dir = fixture(tmpDir(t, "purr-scenario-"), "overlap");
  const file = join(dir, "commits", "main-1", "files", "README.md");
  writeFileSync(file, "# Auth Gateway\n\nmain's own edit\n");
  has(await problemsOf(dir), "main and the change both touch README.md");
});

void test("a commit that changes nothing, or writes a file unchanged, is refused", async (t) => {
  const dir = fixture(tmpDir(t, "purr-scenario-"), "unchanged");
  const from = join(dir, "commits", "base-1", "files", "README.md");
  mkdirSync(join(dir, "commits", "base-2", "files"), { recursive: true });
  cpSync(from, join(dir, "commits", "base-2", "files", "README.md"));
  has(await problemsOf(dir), "writes README.md unchanged");
});

void test("a scenario's history is deterministic: two builds in two places make the same commits", async (t) => {
  const scenario = await loadDemoScenario(TYPESCRIPT);
  const root = tmpDir(t, "purr-scenario-build-");
  const one = await buildDemoRepository(join(root, "one"), scenario);
  const two = await buildDemoRepository(join(root, "two"), scenario);
  assert.deepEqual(one.oids, two.oids);
  // Two base, three change, one main, three rebased and one fix.
  assert.equal(Object.keys(one.oids).length, 10);
  // The change, reapplied on the advanced main, is the change's own files there.
  assert.equal(one.pushedCommits.length, 4);
  assert.notEqual(one.oids["change-3"], one.oids["change-3@rebased"]);
});

void test("discovery serves the scenarios that load, in order, and reports the rest", async (t) => {
  const root = tmpDir(t, "purr-scenarios-");
  fixture(root, "typescript");
  fixture(root, "second", second);
  fixture(root, "broken", firstThreadAnchor("no such line"));
  fixture(root, "clash-a", (meta) => {
    second(meta);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
    (meta.change as Record<string, unknown>).name = "clash";
  });
  fixture(root, "clash-b", (meta) => {
    second(meta);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
    (meta.change as Record<string, unknown>).name = "clash";
  });
  const { scenarios, problems } = await discoverDemoScenarios(root);
  assert.deepEqual(
    scenarios.map(({ id, change }) => [id, change.name]),
    [
      ["typescript", "sandbox"],
      ["second", "second"],
    ],
  );
  has(problems, "broken: threads.demo-thread-ttl-clamp: missing anchor");
  has(problems, "clash-a: change.name: clash is another scenario's too");
  has(problems, "clash-b: change.name: clash is another scenario's too");
});

/* ------------------------------------------------- two languages, side by side */

interface Answer {
  status?: string;
  head?: string;
  base?: string;
  stamp?: { epoch: number };
  summary?: { reviewed: number };
  pending?: { body: string } | null;
  replacedBy?: { locator: string };
  receipt?: { replacedBy?: { locator: string } };
  provider?: { demo?: { pushed: boolean; scenario: { id: string; language: string } } };
  localChanges?: { ref: { locator: string }; scenario?: { id: string; language: string } }[];
}

/**
 * Each scenario's change as the landing data offers it: its locator without the number, by
 * scenario id. Taken from the offers, never spelled here: the name carries the history's version.
 */
const offeredChanges = async (base: string): Promise<{ TS: string; SECOND: string }> => {
  const boot = await answer(await fetch(`${base}/api/boot`));
  const of = (id: string): string => {
    const locator = boot.localChanges?.find((offer) => offer.scenario?.id === id)?.ref.locator;
    assert.ok(locator, `no offer for ${id}`);
    return locator.replace(/#\d+$/, "");
  };
  return { TS: of("typescript"), SECOND: of("second") };
};
const path = (locator: string): string => `/api/pr/${encodeURIComponent(locator)}`;

const answer = async (res: Response, status = 200): Promise<Answer> => {
  const text = await res.text();
  assert.equal(res.status, status, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  return JSON.parse(text) as Answer;
};

/** A server with the demo serving TypeScript's scenario and a second one, from `root`. */
const serveTwo = async (
  t: TestContext,
  root: string,
): Promise<{ base: string; close: () => Promise<void> }> => {
  const gh = fakeGitHub(t, { login: "octocat" });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    providers: new Map([[DEMO_PROVIDER, demoRegistration({ scenariosDir: root })]]),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
      }),
  };
};

const twoLanguages = (t: TestContext): string => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-demo-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-demo-cache-"),
    PURR_GC: "0",
  });
  const root = tmpDir(t, "purr-scenarios-");
  fixture(root, "typescript");
  fixture(root, "second", second);
  return root;
};

const get = async (base: string, locator: string, tail: string): Promise<Answer> =>
  answer(await fetch(`${base}${path(locator)}${tail}`));

const write = (
  base: string,
  locator: string,
  tail: string,
  epoch: number,
  body: unknown,
  op: string = newOperationId(),
): Promise<Response> =>
  fetchWithoutClient(`${base}${path(locator)}${tail}?op=${encodeURIComponent(op)}&epoch=${epoch}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL },
    body: JSON.stringify(body),
  });

const markOf = (session: Answer): Record<string, unknown> => ({
  mode: "shown",
  scope: "head",
  expectedBase: session.base,
  expectedHead: session.head,
  changes: [],
  files: [{ path: "src/cache/ttlStore.ts", reviewed: true }],
});

const epochOf = (session: Answer): number => {
  const epoch = session.stamp?.epoch;
  assert.ok(epoch !== undefined);
  return epoch;
};

void test("each scenario is offered under its own ref and scenario, TypeScript first", async (t) => {
  const { base } = await serveTwo(t, twoLanguages(t));
  const { TS, SECOND } = await offeredChanges(base);
  const boot = await answer(await fetch(`${base}/api/boot`));
  assert.deepEqual(
    boot.localChanges?.map(({ ref, scenario }) => [ref.locator, scenario]),
    [
      [`${TS}#1`, { id: "typescript", language: "TypeScript" }],
      [`${SECOND}#1`, { id: "second", language: "Second" }],
    ],
  );
  // One history, two changes: each named by its scenario's own name, versioned by the history.
  assert.match(TS, /^demo:local:sandbox-[0-9a-f]{12}$/);
  assert.match(SECOND, /^demo:local:second-[0-9a-f]{12}$/);
  assert.equal(TS.slice(-12), SECOND.slice(-12));
  const session = await get(base, `${SECOND}#1`, "/session");
  assert.deepEqual(session.provider?.demo?.scenario, { id: "second", language: "Second" });
});

void test("marks, drafts and pushes in one language leave the other's change as it was", async (t) => {
  const { base } = await serveTwo(t, twoLanguages(t));
  const { TS, SECOND } = await offeredChanges(base);
  const ts = await get(base, `${TS}#1`, "/session");
  const other = await get(base, `${SECOND}#1`, "/session");
  // The same story, so the same commits: still two changes, each with its own review.
  assert.equal(ts.head, other.head);
  await answer(await write(base, `${TS}#1`, "/marks/batch", epochOf(ts), markOf(ts)));
  await answer(await write(base, `${TS}#1`, "/review/body", epochOf(ts), { body: "ts draft" }));
  assert.ok(((await get(base, `${TS}#1`, "/session")).summary?.reviewed ?? 0) > 0);
  assert.equal((await get(base, `${SECOND}#1`, "/session")).summary?.reviewed, 0);
  await answer(await write(base, `${TS}#1`, "/demo/push", epochOf(ts), {}));

  const tsAfter = await get(base, `${TS}#1`, "/session");
  const otherAfter = await get(base, `${SECOND}#1`, "/session");
  assert.equal(tsAfter.provider?.demo?.pushed, true);
  assert.equal(otherAfter.provider?.demo?.pushed, false);
  assert.equal(otherAfter.head, other.head);
  assert.equal(otherAfter.summary?.reviewed, 0);
  assert.equal((await get(base, `${TS}#1`, "/review")).pending?.body, "ts draft");
  assert.equal((await get(base, `${SECOND}#1`, "/review")).pending ?? null, null);
});

void test("a reset in one language replaces only its own change: the other keeps its ref, marks and draft, and a stale write to the reset one is refused", async (t) => {
  const { base } = await serveTwo(t, twoLanguages(t));
  const { TS, SECOND } = await offeredChanges(base);
  const ts = await get(base, `${TS}#1`, "/session");
  const other = await get(base, `${SECOND}#1`, "/session");
  await answer(await write(base, `${SECOND}#1`, "/marks/batch", epochOf(other), markOf(other)));
  await answer(await write(base, `${SECOND}#1`, "/review/body", epochOf(other), { body: "kept" }));
  const op = newOperationId();
  const reset = await answer(await write(base, `${TS}#1`, "/demo/reset", epochOf(ts), {}, op));
  assert.equal(reset.replacedBy?.locator, `${TS}#2`);

  const boot = await answer(await fetch(`${base}/api/boot`));
  assert.deepEqual(
    boot.localChanges?.map(({ ref }) => ref.locator),
    [`${TS}#2`, `${SECOND}#1`],
  );
  // A write window A queued for the replaced change: refused, as for a change not served.
  const stale = await write(base, `${TS}#1`, "/review/body", epochOf(ts), { body: "late" });
  assert.equal(stale.status, 404, await stale.text());
  // The reset's lost answer, looked up on the old change: the new change of its own language.
  const looked = await get(
    base,
    `${TS}#1`,
    `/review/ops/${encodeURIComponent(op)}?epoch=${epochOf(ts)}`,
  );
  assert.equal(looked.status, "committed");
  assert.equal(looked.receipt?.replacedBy?.locator, `${TS}#2`);
  // The other language is untouched.
  const otherAfter = await get(base, `${SECOND}#1`, "/session");
  assert.ok((otherAfter.summary?.reviewed ?? 0) > 0);
  assert.equal((await get(base, `${SECOND}#1`, "/review")).pending?.body, "kept");
});

void test("after a restart each language serves its own active change, with what was written to it", async (t) => {
  const root = twoLanguages(t);
  const first = await serveTwo(t, root);
  const { TS, SECOND } = await offeredChanges(first.base);
  const ts = await get(first.base, `${TS}#1`, "/session");
  const other = await get(first.base, `${SECOND}#1`, "/session");
  await answer(await write(first.base, `${TS}#1`, "/demo/reset", epochOf(ts), {}));
  await answer(await write(first.base, `${SECOND}#1`, "/demo/push", epochOf(other), {}));
  await first.close();

  const { base } = await serveTwo(t, root);
  const boot = await answer(await fetch(`${base}/api/boot`));
  assert.deepEqual(
    boot.localChanges?.map(({ ref }) => ref.locator),
    [`${TS}#2`, `${SECOND}#1`],
  );
  assert.equal((await get(base, `${TS}#2`, "/session")).provider?.demo?.pushed, false);
  assert.equal((await get(base, `${SECOND}#1`, "/session")).provider?.demo?.pushed, true);
});

/* ------------------------------------------------------- checkouts and upgrades */

/** Every file under `dir`, rewritten with CRLF line ends, as a Windows checkout may write it. */
const toCrlf = (dir: string): void => {
  for (const name of readdirSync(dir)) {
    const entry = join(dir, name);
    if (statSync(entry).isDirectory()) toCrlf(entry);
    else writeFileSync(entry, readFileSync(entry, "utf8").replaceAll("\n", "\r\n"));
  }
};

void test("a CRLF checkout makes the same scenario: the same commits, places and change name", async (t) => {
  const root = tmpDir(t, "purr-scenario-crlf-");
  const crlf = fixture(root, "typescript");
  toCrlf(crlf);
  assert.ok(readFileSync(join(crlf, "description.md"), "utf8").includes("\r\n"));
  const lf = await loadDemoScenario(TYPESCRIPT);
  const fromCrlf = await loadDemoScenario(crlf);
  assert.equal(fromCrlf.reviewKey, lf.reviewKey);
  assert.equal(demoChangeName(fromCrlf), demoChangeName(lf));
  assert.deepEqual(fromCrlf.targets, lf.targets);
  assert.equal(fromCrlf.change.description, lf.change.description);
  const one = await buildDemoRepository(join(root, "lf.git"), lf);
  const two = await buildDemoRepository(join(root, "crlf.git"), fromCrlf);
  assert.deepEqual(two.oids, one.oids);
});

void test("the repository checks the scenarios out with LF on every platform", () => {
  const files = ["metadata.json", "description.md", "commits/base-1/files/README.md"];
  const attributes = execFileSync(
    "git",
    ["check-attr", "eol", "text", "--", ...files.map((file) => join("demo", "typescript", file))],
    { encoding: "utf8" },
  );
  for (const file of files) {
    assert.match(attributes, new RegExp(`${file}: eol: lf`));
    assert.match(attributes, new RegExp(`${file}: text: set`));
  }
});

void test("the change's name follows its history only: metadata, order, formatting and stray files keep it", async (t) => {
  const root = tmpDir(t, "purr-scenario-name-");
  const original = await loadDemoScenario(TYPESCRIPT);
  const edited = fixture(root, "typescript", (meta) => {
    meta.order = 7;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
    (meta.change as Record<string, unknown>).title = "Another title";
    meta.names = { movedFunction: "verifySessionClaims" };
  });
  // Minified, with a stray file beside it and a commit directory renamed nowhere.
  const file = join(edited, "metadata.json");
  writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, "utf8"))));
  writeFileSync(join(edited, "NOTES.txt"), "an author's note\n");
  assert.equal(demoChangeName(await loadDemoScenario(edited)), demoChangeName(original));

  const changed = fixture(root, "changed");
  const fix = join(changed, "commits", "fix-1", "files", "src", "cache", "ttlStore.ts");
  writeFileSync(fix, `${readFileSync(fix, "utf8")}// one more line\n`);
  const name = demoChangeName(await loadDemoScenario(changed));
  assert.notEqual(name.slice(-12), demoChangeName(original).slice(-12));
});

void test("the change's name follows the review's seeds too: a renamed or moved thread is another change, a reworded comment is not", async (t) => {
  const root = tmpDir(t, "purr-scenario-seeds-");
  const name = async (dir: string): Promise<string> => demoChangeName(await loadDemoScenario(dir));
  const original = await name(TYPESCRIPT);
  type Thread = { id: string; anchor: { text: string }; comment: { id: string; body: string } };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
  const threadsOf = (meta: Record<string, unknown>): Thread[] => meta.threads as Thread[];
  const renamed = fixture(root, "renamed", (meta) => {
    const first = threadsOf(meta)[0];
    assert.ok(first);
    first.id = "demo-thread-ttl-ceiling";
    meta.inboxThreads = ["demo-thread-ttl-ceiling", "demo-thread-cache-hit"];
  });
  const moved = fixture(root, "moved", (meta) => {
    const first = threadsOf(meta)[0];
    assert.ok(first);
    first.anchor.text = "const candidate = rawTtlMs ?? fallbackMs;";
  });
  const recommented = fixture(root, "recommented", (meta) => {
    const first = threadsOf(meta)[0];
    assert.ok(first);
    first.comment.body = "Reworded, same thread.";
  });
  for (const dir of [renamed, moved]) {
    const changed = await name(dir);
    assert.notEqual(changed.slice(-12), original.slice(-12), dir);
  }
  assert.equal(await name(recommented), original);
});

void test("a change name longer than 51 characters, given or taken from the id, is refused", async (t) => {
  const root = tmpDir(t, "purr-scenario-long-");
  const withoutName = (meta: Record<string, unknown>): void => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
    delete (meta.change as Record<string, unknown>).name;
  };
  has(await problemsOf(fixture(root, "a".repeat(52), withoutName)), "is longer than 51 characters");
  has(
    await problemsOf(
      fixture(root, "given", (meta) => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
        (meta.change as Record<string, unknown>).name = "b".repeat(52);
      }),
    ),
    "is longer than 51 characters",
  );
  // At the limit, the versioned name still fits a locator.
  const longest = await loadDemoScenario(fixture(root, "c".repeat(51), withoutName));
  assert.equal(demoChangeName(longest).length, 64);
});

/** One scenario, TypeScript's story, served from `root`, and the change it offers. */
const serveOne = async (
  t: TestContext,
  root: string,
): Promise<{ base: string; locator: string; close: () => Promise<void> }> => {
  const served = await serveTwo(t, root);
  const boot = await answer(await fetch(`${served.base}/api/boot`));
  const locator = boot.localChanges?.[0]?.ref.locator;
  assert.ok(locator);
  return { ...served, locator };
};

void test("an upgrade whose history differs offers a new change: the old one is no longer served, and its state, marks and drafts stay as they were", async (t) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-demo-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-demo-cache-"),
    PURR_GC: "0",
  });
  const root = tmpDir(t, "purr-scenarios-");
  const dir = fixture(root, "typescript");
  const before = await serveOne(t, root);
  const session = await get(before.base, before.locator, "/session");
  await answer(
    await write(before.base, before.locator, "/marks/batch", epochOf(session), markOf(session)),
  );
  await answer(
    await write(before.base, before.locator, "/review/body", epochOf(session), { body: "mine" }),
  );
  await answer(await write(before.base, before.locator, "/demo/push", epochOf(session), {}));
  await before.close();
  const oldName = before.locator.replace(/^demo:local:/, "").replace(/#\d+$/, "");
  const oldState = localChangeFiles(DEMO_PROVIDER, oldName, 1).provider;
  const stored = readFileSync(oldState, "utf8");

  // The new release changes the history: the fix lands differently.
  const fix = join(dir, "commits", "fix-1", "files", "src", "cache", "ttlStore.ts");
  writeFileSync(fix, `${readFileSync(fix, "utf8")}// clamped\n`);
  const after = await serveOne(t, root);
  assert.notEqual(after.locator, before.locator);
  const gone = await fetch(`${after.base}${path(before.locator)}/session`);
  assert.equal(gone.status, 404, await gone.text());
  const fresh = await get(after.base, after.locator, "/session");
  assert.equal(fresh.provider?.demo?.pushed, false);
  assert.equal(fresh.summary?.reviewed, 0);
  assert.equal((await get(after.base, after.locator, "/review")).pending ?? null, null);
  // Nothing of the old change was rewritten or removed.
  assert.ok(existsSync(oldState));
  assert.equal(readFileSync(oldState, "utf8"), stored);
});

void test("an upgrade that changes only metadata keeps serving the same change, with what was written to it", async (t) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-demo-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-demo-cache-"),
    PURR_GC: "0",
  });
  const root = tmpDir(t, "purr-scenarios-");
  const dir = fixture(root, "typescript");
  const before = await serveOne(t, root);
  const session = await get(before.base, before.locator, "/session");
  await answer(
    await write(before.base, before.locator, "/marks/batch", epochOf(session), markOf(session)),
  );
  await answer(
    await write(before.base, before.locator, "/review/body", epochOf(session), { body: "mine" }),
  );
  await before.close();

  const file = join(dir, "metadata.json");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
  const meta = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's own metadata
  (meta.change as Record<string, unknown>).title = "A clearer title";
  writeFileSync(file, JSON.stringify(meta));
  const after = await serveOne(t, root);
  assert.equal(after.locator, before.locator);
  const kept = await get(after.base, after.locator, "/session");
  assert.ok((kept.summary?.reviewed ?? 0) > 0);
  assert.equal((await get(after.base, after.locator, "/review")).pending?.body, "mine");
});
