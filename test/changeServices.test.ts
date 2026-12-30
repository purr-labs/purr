// The handlers any provider's change is served through, made with no server, engine or account:
// what they answer, the host they ask through the change they are given (`ChangeHost`), and that
// neither they, nor the module local providers' changes are served in, nor anything these import
// knows the server.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type {
  ArtifactContentPayload,
  ArtifactsPayload,
  DiffResponse,
  FileSymbolsPayload,
  NotesPayload,
  SearchResponse,
} from "@purr/api-types";
import { artifactFingerprint } from "../src/artifacts/identity.ts";
import { createArtifactService } from "../src/artifacts/service.ts";
import { createDisposerScope } from "../src/cache.ts";
import type {
  ChangeHost,
  ChangeRouteKey,
  RequestScopes,
  RouteChange,
  ScopeParam,
} from "../src/changeRoutes.ts";
import { createChangeServices } from "../src/changeServices.ts";
import type { InsightService } from "../src/dependencies/insight.ts";
import { HighlightService } from "../src/highlightService.ts";
import { createHighlightSides } from "../src/highlightSides.ts";
import { MoveService } from "../src/moveService.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { createChangeDispatch, type ChangeRef } from "../src/providers/dispatch.ts";
import type { ProviderArtifact } from "../src/providers/operations.ts";
import { createLocalSessions } from "../src/providers/localSessions.ts";
import * as review from "../src/review.ts";
import { BindingGoneError } from "../src/scopedReadGuard.ts";
import { sandboxProviders, TEST_PROVIDER } from "./helpers/localProvider.ts";
import { withEnv } from "./helpers/env.ts";
import { importsOf, namesImportedBy, pathTo, reachedFrom } from "./helpers/moduleImports.ts";
import {
  INSTALL_SOURCES,
  LOCAL_SOURCES,
  NEUTRAL_SOURCES,
  serverSources,
  SHARED_SOURCES,
} from "./helpers/serverSources.ts";
import { tmpDir } from "./helpers/tmp.ts";

const NAME = "alone";
/** A host's binding, as its preview tokens name it: none a server gave. */
const INCARNATION = "hand-made";

const ARTIFACT: ProviderArtifact = {
  id: "77",
  number: 4,
  format: "html",
  name: "Visual diff",
  body: "<p>hi</p>",
  commitOid: null,
  creator: null,
  updatedBy: null,
  createdAt: "2026-12-15T19:40:00Z",
  updatedAt: "2026-12-15T19:44:36Z",
  webUrl: null,
};

/**
 * The services, and change 1 of a temporary repository (`a.ts`, one line changed) on a host made
 * here, which writes down what it is asked. `ask` runs the handler of a route on the change.
 */
const alone = async (t: TestContext, host: Partial<ChangeHost> = {}) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-change-services-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-change-services-cache-"),
  });
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  const dispatch = createChangeDispatch({
    providers: sandboxProviders({
      name: NAME,
      viewer: "me",
      display: { owner: "local", repo: NAME },
    }),
    hosts: new Set(),
  });
  const named = await dispatch.resolveLocator(`${TEST_PROVIDER}:local:${NAME}#1`);
  assert.ok("id" in named && named.id.kind === "local");
  const session = await createLocalSessions({ dispatch, owners, scope }).open(named.id);

  const asked: string[] = [];
  const change: RouteChange = {
    id: named.id,
    display: named.id.display,
    session,
    commitViews: (mode) => review.commitViews(session, mode),
    write: async (run) => await run(),
    host: {
      scopeDeps: () => {
        asked.push("scopeDeps");
        return undefined;
      },
      prepareScopes: () => assert.fail("the scopes were resolved again"),
      ensureHistory: () => void asked.push("ensureHistory"),
      artifactRead: (_change, commit) => {
        asked.push(`artifactRead ${commit}`);
        return {
          ops: {
            ...session.source.operations,
            artifactsPage: async () => {
              asked.push("artifactsPage");
              return { kind: "page", items: [ARTIFACT], hasNext: false, validator: null };
            },
            artifactHistoryPage: async () => ({ versions: [], hasNext: false }),
          },
          account: undefined,
          ctx: {
            commit,
            displayedHead: session.head,
            sessionCommits: [session.head],
            commitsComplete: true,
            upstreamHead: null,
          },
        };
      },
      previewIncarnation: () => {
        asked.push("previewIncarnation");
        return INCARNATION;
      },
      ...host,
    },
  };

  const highlight = new HighlightService({ scope, poolSize: 1 });
  t.after(() => highlight.stop());
  const ahead = new HighlightService({ scope, poolSize: 1 });
  t.after(() => ahead.stop());
  const moves = new MoveService({ scope });
  t.after(() => moves.terminate());
  const services = createChangeServices({
    moves,
    highlight,
    highlightSides: createHighlightSides(highlight, undefined, { scope }),
    aheadSides: createHighlightSides(ahead, undefined, { scope }),
    artifacts: createArtifactService({ scope }),
    insightFor: (id: ChangeRef): InsightService => ({
      insight: async () => assert.fail("a package was looked up"),
      screen: async (items) => {
        asked.push(`screen ${id.kind === "local" ? id.name : id.kind}`);
        return items.map(() => ({ signals: [], unavailable: ["looked up"] }));
      },
    }),
    scope,
  });
  const ask = async <T>(
    key: ChangeRouteKey,
    query = "",
    { body, declared = [] }: { body?: unknown; declared?: ScopeParam[] } = {},
  ): Promise<T> => {
    const handle = services.handlers[key];
    assert.ok(handle, `${key} has no neutral handler`);
    const tail = key.slice(key.indexOf(" ") + 1).replace(":key", ARTIFACT.id);
    const scopes: RequestScopes = { declared, resolved: {}, raw: {} };
    // oxlint-disable-next-line no-unsafe-type-assertion -- the route's payload, as the client reads it
    return (await handle(change, new URL(`http://purr/${tail}?${query}`), body, scopes, {})) as T;
  };
  return { services, session, asked, ask, highlight, ahead };
};

void test("a change's diff, symbols, notes and search answer with no server and no account", async (t) => {
  const { session, ask } = await alone(t);
  const commit: { declared: ScopeParam[] } = { declared: ["query.commit"] };

  const diff = await ask<DiffResponse>("GET diff", "path=a.ts", commit);
  assert.deepEqual(diff.revs, { left: session.base, right: session.head });
  assert.deepEqual(
    diff.files.map((file) => file.path),
    ["a.ts"],
  );

  const symbols = await ask<FileSymbolsPayload>("GET symbols", "path=a.ts", commit);
  assert.deepEqual(
    symbols.changed.map((symbol) => symbol.path.map((part) => part.name)),
    [["a"]],
  );

  const line = { blobSha: symbols.newBlob, line: 1, side: "RIGHT", name: "why" };
  const saved = await ask<NotesPayload>("POST notes", "", { body: line });
  const notes = await ask<NotesPayload>("GET notes");
  assert.deepEqual(notes, saved);
  assert.equal(notes.snapshotId, session.snapshotId);
  assert.deepEqual(
    notes.notes.map((note) => note.name),
    ["why"],
  );

  const found = await ask<SearchResponse>("GET search", "q=const&mode=diff", {
    declared: ["query.scope"],
  });
  assert.deepEqual([...new Set(found.results.map((result) => result.path))], ["a.ts"]);
});

void test("definitions asked for ahead of a click hold no worker a reader waits for", async (t) => {
  const { session, ask, highlight, ahead } = await alone(t);
  const reads = [highlight, ahead].map((service) => ({
    resolve: t.mock.method(service, "resolve"),
    outline: t.mock.method(service, "outline"),
    highlight: t.mock.method(service, "highlight"),
  }));
  const calls = () =>
    reads.map((of) => Object.values(of).reduce((sum, { mock }) => sum + mock.callCount(), 0));
  const scope: { declared: ScopeParam[] } = { declared: ["query.scope"] };

  await ask("GET definitions", `path=a.ts&rev=${session.head}&from=1&to=9`, scope);
  const [shown, before] = calls();
  assert.equal(shown, 0);
  assert.ok(before! > 0);
  await ask("GET definition", `path=a.ts&rev=${session.head}&line=1&column=13`, scope);
  assert.ok(calls()[0]! > 0);
  assert.equal(calls()[1], before);
});

void test("a handler asks the change's own host, and package facts of the change it is given", async (t) => {
  const { services, session, asked, ask } = await alone(t);

  await ask("GET blame", "path=a.ts&from=1&to=1");
  assert.deepEqual(asked.splice(0), ["ensureHistory"]);

  await ask("GET highlight", `path=a.ts&rev=${session.head}`);
  assert.ok(asked.length > 0 && asked.every((name) => name === "scopeDeps"), String(asked));
  asked.length = 0;

  await ask("POST dependency-screen", "", {
    body: { items: [{ lookup: { ecosystem: "npm", name: "left-pad", version: "1.0.0" } }] },
  });
  assert.deepEqual(asked.splice(0), [`screen ${NAME}`]);

  const newest = await ask<ArtifactsPayload>("GET artifacts/newest");
  assert.equal(newest.commit, session.head);
  assert.deepEqual(asked.splice(0), [`artifactRead ${session.head}`, "artifactsPage"]);

  const content = await ask<ArtifactContentPayload>(
    "GET artifacts/:key/content",
    `fingerprint=${newest.artifacts[0]?.newest.fingerprint}`,
    { declared: ["query.scope"] },
  );
  assert.deepEqual(asked, [`artifactRead ${session.head}`, "previewIncarnation"]);
  assert.ok(content.format === "html" && content.previewToken !== null);
  const token = services.frameTokens.redeem(content.previewToken);
  assert.equal(token?.incarnation, INCARNATION);
  assert.equal(token?.key, "77");
});

void test("an artifact's content is not read under a host that has no binding to name", async (t) => {
  const { asked, ask } = await alone(t, {
    previewIncarnation: () => {
      throw new BindingGoneError();
    },
  });
  await assert.rejects(
    ask("GET artifacts/:key/content", `fingerprint=${artifactFingerprint(ARTIFACT)}`, {
      declared: ["query.scope"],
    }),
    BindingGoneError,
  );
  assert.deepEqual(
    asked.filter((name) => name === "artifactsPage"),
    [],
  );
});

/** What a module that handles a change's requests is written with (`changeRoutes.ts`). */
const HANDLER_TYPES = [
  "ChangeHandle",
  "ChangeHost",
  "GitHubHandlers",
  "GitHubRequest",
  "GitHubServe",
  "LocalHandlers",
  "LocalRequest",
  "LocalServe",
  "LocalWritten",
  "NeutralHandlers",
  "RouteChange",
  "*",
];

/** Whether `file` handles a change's requests, by what it is written with, whatever its name. */
const handlesChanges = (file: string): boolean => {
  const names = file.endsWith(".ts") ? namesImportedBy(file).get("changeRoutes.ts") : undefined;
  return names !== undefined && HANDLER_TYPES.some((name) => names.has(name));
};

// What one is served by, and what only a host has: its client, transport, credentials, account,
// sessions and bindings.
const HOSTS = [
  "account/account.ts",
  "deepen.ts",
  "engine.ts",
  "gitAuth.ts",
  "github.ts",
  "githubTransport.ts",
  "identityContexts.ts",
  "poller.ts",
  "server.ts",
  "sessions.ts",
];

const ofOneHost = (name: string): boolean =>
  HOSTS.includes(name) || name.startsWith("providers/github/");

/**
 * What a module may take of a host's own: these names from these files, no other name of them.
 * An entry the module no longer takes fails, so the list only names what is used.
 */
const TAKEN: Readonly<
  Record<string, readonly { from: string; names: readonly string[]; why: string }[]>
> = {
  "changeOperations.ts": [
    {
      from: "githubTransport.ts",
      names: ["MutationAttempt", "createMutationAttempt", "runWithMutationAttempt"],
      why: "whether a write's request was sent is the transport's to say; it settles the operation id",
    },
  ],
  "requestScopes.ts": [
    {
      from: "github.ts",
      names: ["GitHub"],
      why: "a type: the caller hands in the client older reviews are paged with, a local change none",
    },
  ],
  "hostAnswers.ts": [
    {
      from: "providers/github/wireKeys.ts",
      names: ["AskedPr"],
      why: "a type: a PR a host is asked for, with what the request named it by",
    },
  ],
  "installRoutes.ts": [
    {
      from: "providers/github/prKeys.ts",
      names: ["refFromLegacyKey"],
      why: "`?refs=` names a PR as text does, `owner/repo#n`: the one reader of that form",
    },
    {
      from: "providers/github/wireKeys.ts",
      names: ["AskedPr"],
      why: "a type: as in hostAnswers.ts",
    },
  ],
};

/** Asserts that `file` imports nothing of a host's own (`also` included) but what `TAKEN` names. */
const assertNoHost = (file: string, also: readonly string[] = []): void => {
  const taken = TAKEN[file] ?? [];
  const imports = [...namesImportedBy(file)].filter(
    ([name]) => ofOneHost(name) || also.includes(name),
  );
  assert.deepEqual(
    imports.map(([name, names]) => ({ from: name, names: [...names].toSorted() })),
    taken.map(({ from, names }) => ({ from, names })),
    file,
  );
};

void test("the neutral handlers reach a host through the change alone: no server, engine, client or registry", () => {
  // `repoReads.ts` is made with them, and told which clone to read and how it is deepened;
  // `changeAbout.ts` reads what is said of a change for them, from what its provider's path says.
  for (const file of [...NEUTRAL_SOURCES, "repoReads.ts", "changeAbout.ts"]) {
    assertNoHost(file, ["providers/localSessions.ts"]);
  }
});

void test("a local provider's changes are served with no server, engine, client or account", () => {
  for (const file of [...LOCAL_SOURCES, ...SHARED_SOURCES]) assertNoHost(file);
});

void test("the install's routes reach a host through what it answers alone: no client, account or session", () => {
  for (const file of INSTALL_SOURCES) assertNoHost(file);
});

/** Whether `file` has a part in answering requests: it handles a change's, or writes an answer. */
const answersRequests = (file: string): boolean =>
  handlesChanges(file) || (file.endsWith(".ts") && importsOf(file).includes("http.ts"));

void test("every module that answers requests is one the source scans read", () => {
  const listed = serverSources().map(({ file }) => file);
  // Not vacuous: each module of handlers is known as one by what it imports.
  assert.deepEqual(
    [...NEUTRAL_SOURCES, ...LOCAL_SOURCES].filter((file) => !handlesChanges(file)),
    [],
  );
  assert.deepEqual(
    listed.flatMap((file) =>
      importsOf(file)
        .filter((name) => !listed.includes(name) && answersRequests(name))
        .map((name) => `${name}, imported by ${file}`),
    ),
    [],
    "list these in test/helpers/serverSources.ts",
  );
});

void test("nothing the handlers import, types included, leads back to the server", () => {
  const cameFrom = reachedFrom([
    ...LOCAL_SOURCES,
    "changeServices.ts",
    "installRoutes.ts",
    "ai/installRoutes.ts",
  ]);
  // Not vacuous: the walk follows types (`changeRoutes.ts` names the client's) and values.
  assert.ok(cameFrom.has("github.ts") && cameFrom.has("git.ts"));
  for (const file of [...NEUTRAL_SOURCES, ...INSTALL_SOURCES, ...SHARED_SOURCES])
    assert.ok(cameFrom.has(file), `${file} is not one of its modules`);
  for (const name of ["server.ts", "engine.ts", "launch.ts"]) {
    assert.deepEqual(pathTo(cameFrom, name), [], `${name} is imported`);
  }
});
