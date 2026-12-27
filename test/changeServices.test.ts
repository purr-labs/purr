// The handlers any provider's change is served through, made with no server, engine or account:
// what they answer, the host they ask through the change they are given (`ChangeHost`), and that
// neither they nor anything they import knows the server.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseSync } from "oxc-parser";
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
import { NEUTRAL_SOURCES } from "./helpers/serverSources.ts";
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
    host: () => assert.fail("a GitHub host was read"),
    origin: () => assert.fail("a GitHub origin was read"),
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
  const moves = new MoveService({ scope });
  t.after(() => moves.terminate());
  const services = createChangeServices({
    moves,
    highlight,
    highlightSides: createHighlightSides(highlight, undefined, { scope }),
    artifacts: createArtifactService({
      account: { generation: () => 0, registerScoped: () => () => {} },
      scope,
    }),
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
  return { services, session, asked, ask };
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

const SRC = join(import.meta.dirname, "../src");

/**
 * The files of `src/` that `file` imports from, as `src/`-relative names: values and types alike,
 * whether by a statement, a re-export, `import()` or a type's `import("…")`.
 */
const importsOf = (file: string): string[] => {
  const parsed = parseSync(file, readFileSync(join(SRC, file), "utf8"), {
    lang: "ts",
    sourceType: "module",
  });
  assert.equal(parsed.errors.length, 0, `oxc parse errors in ${file}`);
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    if ("type" in node && "source" in node && /^(Import|Export|TSImport)/.test(String(node.type))) {
      const { source } = node;
      if (typeof source === "object" && source !== null && "value" in source) {
        const name = String(source.value);
        if (name.startsWith(".")) found.add(relative(SRC, join(SRC, dirname(file), name)));
      }
    }
    for (const inner of Object.values(node)) walk(inner);
  };
  walk(parsed.program);
  return [...found];
};

void test("the neutral handlers reach a host through the change alone: no server, engine, client or registry", () => {
  // What one is served by, and what only a host has: its client, account, sessions and bindings.
  const HOSTS = [
    "account/account.ts",
    "deepen.ts",
    "engine.ts",
    "github.ts",
    "identityContexts.ts",
    "poller.ts",
    "providers/localSessions.ts",
    "server.ts",
    "sessions.ts",
  ];
  for (const file of NEUTRAL_SOURCES) {
    const imports = importsOf(file);
    assert.deepEqual(
      imports.filter((name) => HOSTS.includes(name)),
      [],
      file,
    );
    // A neutral module added later is listed above, so it is held to this too.
    assert.deepEqual(
      imports.filter((name) => /^change[A-Z]/.test(name) && !NEUTRAL_SOURCES.includes(name)),
      imports.filter((name) => name === "changeRoutes.ts"),
      file,
    );
  }
});

void test("nothing the neutral handlers import, types included, leads back to the server", () => {
  const cameFrom = new Map<string, string>([["changeServices.ts", ""]]);
  const next = ["changeServices.ts"];
  for (let file = next.pop(); file !== undefined; file = next.pop()) {
    for (const name of importsOf(file)) {
      if (cameFrom.has(name)) continue;
      cameFrom.set(name, file);
      if (name.endsWith(".ts")) next.push(name);
    }
  }
  // Not vacuous: the walk follows types (`changeRoutes.ts` names the client's) and values.
  assert.ok(cameFrom.has("github.ts") && cameFrom.has("git.ts"));
  for (const file of NEUTRAL_SOURCES)
    assert.ok(cameFrom.has(file), `${file} is not one of its modules`);
  for (const name of ["server.ts", "engine.ts", "launch.ts"]) {
    const path: string[] = [];
    for (let at = cameFrom.has(name) ? name : ""; at !== ""; at = cameFrom.get(at) ?? "") {
      path.unshift(at);
    }
    assert.deepEqual(path, [], `${name} is imported`);
  }
});
