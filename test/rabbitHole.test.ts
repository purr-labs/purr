import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import type {
  DiffFile,
  RabbitHoleDirection,
  RabbitHoleEdge,
  RabbitHolePayload,
} from "@purr/api-types";
import { languageFor } from "@purr/highlight";

import { createDisposerScope } from "../src/cache.ts";
import { createEngine } from "../src/highlight/engine.ts";
import { HighlightService, OutlineUnavailableError } from "../src/highlightService.ts";
import {
  createRabbitHoleFlowCache,
  traceRabbitHole,
  type RabbitHoleDeps,
  type RabbitHoleRequest,
} from "../src/rabbitHole.ts";
import { routeScopeParams } from "../src/requestScopes.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { attachOutlineBindings, type ServerBlobOutline } from "../src/symbols/extract.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

const sharedEngine = createEngine({ grammarsDir: testGrammarsDir() });

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeMemoryDeps = (
  files: Record<string, string>,
  diffFiles: readonly DiffFile[] = [],
  options?: {
    readonly blobMap?: Record<string, string>;
    readonly flowCache?: ReturnType<typeof createRabbitHoleFlowCache>;
    readonly onFlowCall?: () => void;
  },
): RabbitHoleDeps => {
  const outlines = new Map<string, ServerBlobOutline | null>();
  return {
    fileText: async (_commit, path) => files[path] ?? null,
    fileBlobOid: async (_commit, path) =>
      options?.blobMap?.[path] ?? (path in files ? `blob-${path}` : null),
    outlineFor: async (_commit, path) => {
      if (outlines.has(path)) return outlines.get(path) ?? null;
      const text = files[path];
      const lang = languageFor(path);
      if (text === undefined || !lang) {
        outlines.set(path, null);
        return null;
      }
      const raw = await sharedEngine.extractOutline(text, lang);
      const outline: ServerBlobOutline | null = raw
        ? {
            blob: options?.blobMap?.[path] ?? `blob-${path}`,
            language: lang,
            symbols: attachOutlineBindings(raw, raw.imports, raw.exports),
            ...(raw.imports ? { imports: raw.imports } : {}),
            ...(raw.exports ? { exports: raw.exports } : {}),
          }
        : null;
      outlines.set(path, outline);
      return outline;
    },
    resolveFor: async (_commit, path, line, column, query) => {
      const text = files[path];
      const lang = languageFor(path);
      if (text === undefined || !lang) return null;
      return sharedEngine.resolve(text, lang, line, column, query);
    },
    flowFor: async (_commit, path, query) => {
      options?.onFlowCall?.();
      const text = files[path];
      const lang = languageFor(path);
      if (text === undefined || !lang) return null;
      return sharedEngine.flow(text, lang, query);
    },
    grepFiles: async (_commit, word) => {
      const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      return Object.entries(files)
        .filter(([, content]) => re.test(content))
        .map(([path]) => path);
    },
    scopeDiffFiles: async () => diffFiles,
    ...(options?.flowCache ? { flowCache: options.flowCache } : {}),
  };
};

const runStep = (
  deps: RabbitHoleDeps,
  req: Omit<RabbitHoleRequest, "commit"> & { commit?: string },
): Promise<RabbitHolePayload> => traceRabbitHole({ commit: req.commit ?? "HEAD", ...req }, deps);

const allEdges = (payload: RabbitHolePayload, direction?: RabbitHoleDirection): RabbitHoleEdge[] =>
  payload.appearances.flatMap((a) =>
    direction ? a.edges.filter((e) => e.direction === direction) : a.edges,
  );

void test("flow.ts contains zero language-specific equality branches", () => {
  const flowSrc = readFileSync(join(process.cwd(), "src", "symbols", "flow.ts"), "utf8");
  assert.equal(
    /language\s*===|===\s*["'](python|typescript|javascript|go|rust|java|ruby|php|swift|kotlin|c|cpp|csharp)["']/.test(
      flowSrc,
    ),
    false,
    "src/symbols/flow.ts must be strictly language-agnostic without per-language branches",
  );
});

void test("TypeScript: down trace across destructuring, options carrier { token }, cross-file class field, and external sink; up trace back to caller", async () => {
  const files: Record<string, string> = {
    "src/auth.ts": [
      "export interface VerifyOpts {",
      "  token: string;",
      "}",
      "",
      "export class Session {",
      "  private savedToken = '';",
      "",
      "  constructor(opts: VerifyOpts) {",
      "    const { token } = opts;",
      "    this.savedToken = token;",
      "  }",
      "",
      "  persist() {",
      "    console.log(this.savedToken);",
      "  }",
      "}",
      "",
      "export function verifyJwt(opts: VerifyOpts) {",
      "  return new Session(opts);",
      "}",
      "",
    ].join("\n"),
    "src/handler.ts": [
      'import { verifyJwt } from "./auth.ts";',
      "",
      "export function extractRaw(req: { header: string }): string {",
      "  const val = req.header;",
      "  return val;",
      "}",
      "",
      "export function handleRequest(req: { header: string }) {",
      "  const { header: raw } = req;",
      "  const cleaned = raw.trim();",
      "  return verifyJwt({ token: cleaned });",
      "}",
      "",
    ].join("\n"),
  };

  const deps = makeMemoryDeps(files);

  // 1. Start `down` from `req` parameter in `handleRequest` (line 8, col 30 = `req`)
  const step1 = await runStep(deps, {
    path: "src/handler.ts",
    line: 8,
    column: 30,
    direction: "down",
  });
  assert.equal(step1.language, "typescript");
  assert.equal(step1.binding.displayName, "req");
  assert.ok(step1.appearances.length >= 2, "expected def + read appearances for req");
  assert.equal(step1.appearances[0]?.role, "def");
  assert.equal(step1.appearances[0]?.inlineOrigin, "← param 0");
  const rawAlias = allEdges(step1, "down").find(
    (e) => e.kind === "alias" && e.targetSymbol === "raw",
  );
  assert.ok(rawAlias, "expected destructured alias `raw`");

  // 2. Expand `raw` -> `cleaned`
  const step2 = await runStep(deps, {
    ...rawAlias.cursor,
    direction: "down",
  });
  assert.equal(step2.binding.displayName, "raw");
  assert.equal(step2.scopeKey, rawAlias.destinationKey);
  const cleanedAlias = allEdges(step2, "down").find(
    (e) => e.kind === "alias" && e.targetSymbol === "cleaned",
  );
  assert.ok(cleanedAlias, "expected alias `cleaned`");

  // 3. Expand `cleaned` -> `verifyJwt({ token: cleaned })` (options-object carrier `memberName: "token"`)
  const step3 = await runStep(deps, {
    ...cleanedAlias.cursor,
    direction: "down",
  });
  const callEdge = allEdges(step3, "down").find(
    (e) => e.kind === "call" && e.targetPath === "src/auth.ts",
  );
  assert.ok(callEdge, "expected cross-file call edge into src/auth.ts");
  assert.equal(callEdge.targetSymbol, "opts.token");
  assert.equal(callEdge.confidence, "exact");
  assert.equal(callEdge.cursor.paramIndex, 0);
  assert.equal(callEdge.cursor.memberName, "token");

  // 4. Enter `verifyJwt(opts)` with `paramIndex: 0, memberName: "token"` -> `new Session(opts)`
  const step4 = await runStep(deps, {
    ...callEdge.cursor,
    direction: "down",
  });
  assert.equal(step4.binding.displayName, "opts.token");
  assert.equal(step4.scopeKey, callEdge.destinationKey);
  const ctorCall = allEdges(step4, "down").find((e) => e.kind === "call");
  assert.ok(ctorCall, "expected call edge into Session constructor");
  assert.equal(ctorCall.cursor.paramIndex, 0);
  assert.equal(ctorCall.cursor.memberName, "token");

  // 5. Enter `Session` constructor -> `const { token } = opts;` destructures `memberName: "token"`
  const step5 = await runStep(deps, {
    ...ctorCall.cursor,
    direction: "down",
  });
  const tokenDestructured = allEdges(step5, "down").find(
    (e) => e.kind === "alias" && e.targetSymbol === "token",
  );
  assert.ok(tokenDestructured, "expected destructured `token` from `opts` with memberName=token");
  assert.equal(tokenDestructured.cursor.memberName, undefined);

  // 6. Expand `token` -> `this.savedToken = token` -> `this.savedToken` scope
  const step6 = await runStep(deps, {
    ...tokenDestructured.cursor,
    direction: "down",
  });
  const fieldEdge = allEdges(step6, "down").find((e) => e.kind === "field");
  assert.ok(fieldEdge, "expected class field edge to `this.savedToken` in persist()");
  assert.equal(fieldEdge.targetSymbol, "this.savedToken");
  assert.equal(fieldEdge.targetLine, 14);

  // 7. Expand `this.savedToken` -> shows `write` in `constructor()` and `arg` in `persist()` (`console.log`)
  const step7 = await runStep(deps, {
    ...fieldEdge.cursor,
    direction: "down",
  });
  assert.equal(step7.binding.kind, "field");
  assert.equal(step7.scopeKey, fieldEdge.destinationKey);
  const writeApp = step7.appearances.find((a) => a.line === 10);
  const readApp = step7.appearances.find((a) => a.line === 14);
  assert.equal(writeApp?.role, "write");
  assert.equal(writeApp?.inMethod, "constructor()");
  assert.equal(writeApp?.inlineOrigin, "← token");
  assert.equal(readApp?.role, "arg");
  assert.equal(readApp?.inMethod, "persist()");
  assert.equal(readApp?.edges.length, 0, "external console.log is terminal");

  // 8. Reverse `up` trace from `this.savedToken` -> back to `token` -> `opts` -> `Session` -> `verifyJwt` -> `cleaned`!
  const up1 = await runStep(deps, {
    path: "src/auth.ts",
    line: 14,
    column: 21, // `savedToken` in `console.log(this.savedToken)`
    direction: "up",
  });
  // Switching direction never removes appearances — `writeApp` on line 10 holds the `up` edge!
  assert.equal(up1.appearances.length, step7.appearances.length);
  const upFieldSource = allEdges(up1, "up").find(
    (e) => e.kind === "alias" && e.targetSymbol === "token",
  );
  assert.ok(upFieldSource, "up from this.savedToken should find `token` write in constructor");

  const up2 = await runStep(deps, {
    ...upFieldSource.cursor,
    direction: "up",
  });
  const upOpts = allEdges(up2, "up").find(
    (e) => e.kind === "alias" && e.targetSymbol === "opts.token",
  );
  assert.ok(upOpts, "up from destructured `token` should find `opts.token`");

  const up3 = await runStep(deps, {
    ...upOpts.cursor,
    direction: "up",
  });
  const upCaller = allEdges(up3, "up").find(
    (e) => e.kind === "caller" && e.targetPath === "src/auth.ts",
  );
  assert.ok(upCaller, "up from Session constructor `opts` should find `new Session(opts)` caller");

  // Up from `verifyJwt` parameter `opts` (line 18, col 26) -> cross-file caller in `src/handler.ts`!
  const up4 = await runStep(deps, {
    path: "src/auth.ts",
    line: 18,
    column: 26,
    direction: "up",
  });
  const handlerCaller = allEdges(up4, "up").find(
    (e) => e.kind === "caller" && e.targetPath === "src/handler.ts",
  );
  assert.ok(handlerCaller, "up from verifyJwt(opts) should find caller in src/handler.ts");
  assert.equal(handlerCaller.targetSymbol, "cleaned");
  assert.equal(handlerCaller.confidence, "exact");
});

void test("TypeScript: lexical shadowing in nested blocks never collides with outer variable", async () => {
  const files: Record<string, string> = {
    "src/shadow.ts": [
      "export function outer(x: string) {",
      "  if (x.length > 0) {",
      "    const x = 'shadowed';",
      "    console.warn(x);",
      "  }",
      "  console.info(x);",
      "}",
      "",
    ].join("\n"),
  };
  const deps = makeMemoryDeps(files);
  const res = await runStep(deps, {
    path: "src/shadow.ts",
    line: 1,
    column: 22,
    direction: "down",
  });
  assert.equal(
    res.appearances.some((a) => a.line === 4),
    false,
    "must not include inner shadowed `x` on line 4",
  );
  assert.ok(res.appearances.some((a) => a.line === 6 && a.role === "arg"));
});

void test("Python: down & up across `self` methods, keyword arguments `fn(key=val)`, and `self.attr`", async () => {
  const files: Record<string, string> = {
    "service.py": [
      "class AuthService:",
      "    def __init__(self, secret):",
      "        self.secret = secret",
      "",
      "    def sign(self, payload, *, key=None):",
      "        combined = key + payload",
      "        print(combined)",
      "",
      "    def run(self, user_id):",
      "        self.sign(user_id, key=self.secret)",
      "",
    ].join("\n"),
  };
  const deps = makeMemoryDeps(files);

  // `down` from `secret` param in `__init__` (line 2, col 23) — `self` must be skipped so paramIndex is 0!
  const step1 = await runStep(deps, {
    path: "service.py",
    line: 2,
    column: 23,
    direction: "down",
  });
  assert.equal(step1.language, "python");
  assert.equal(step1.binding.displayName, "secret");
  const selfAttrEdge = allEdges(step1, "down").find((e) => e.kind === "field");
  assert.ok(selfAttrEdge, "expected self.secret field edge in run()");
  assert.equal(selfAttrEdge.targetLine, 10);

  // Expand `self.secret` -> `sign(..., key=self.secret)` matches keyword parameter `key`!
  const step2 = await runStep(deps, {
    ...selfAttrEdge.cursor,
    direction: "down",
  });
  const callEdge = allEdges(step2, "down").find((e) => e.kind === "call");
  assert.ok(callEdge, "expected call edge to sign()");
  assert.equal(callEdge.targetSymbol, "key");
  assert.equal(callEdge.cursor.paramIndex, 1);
  assert.equal(callEdge.cursor.memberName, undefined);

  // `up` from `combined` (line 6, col 8) -> `key` -> caller `self.sign(..., key=self.secret)`!
  const up1 = await runStep(deps, {
    path: "service.py",
    line: 6,
    column: 8,
    direction: "up",
  });
  const keyOrigin = allEdges(up1, "up").find((e) => e.kind === "alias" && e.targetSymbol === "key");
  assert.ok(keyOrigin);

  const up2 = await runStep(deps, {
    ...keyOrigin.cursor,
    direction: "up",
  });
  const callerEdge = allEdges(up2, "up").find((e) => e.kind === "caller");
  assert.ok(callerEdge, "up from keyword param `key` should find caller in run()");
  assert.equal(callerEdge.targetLine, 10);
});

void test("Go & Rust: language-agnostic down & up value flow", async () => {
  const files: Record<string, string> = {
    "server.go": [
      "package main",
      "",
      "type Server struct {",
      "  token string",
      "}",
      "",
      "func sanitize(raw string) string {",
      "  return raw",
      "}",
      "",
      "func (s *Server) SetToken(input string) {",
      "  clean := sanitize(input)",
      "  s.token = clean",
      "}",
      "",
      "func (s *Server) UseToken() {",
      "  println(s.token)",
      "}",
      "",
    ].join("\n"),
    "lib.rs": [
      "struct Store {",
      "    key: String,",
      "}",
      "",
      "impl Store {",
      "    fn store_key(&mut self, raw: String) {",
      "        let normalized = raw.clone();",
      "        self.key = normalized;",
      "    }",
      "",
      "    fn read_key(&self) -> &str {",
      "        &self.key",
      "    }",
      "}",
      "",
    ].join("\n"),
  };
  const deps = makeMemoryDeps(files);

  // Go: `down` from `input` in `(s *Server) SetToken(input string)` (line 11, col 26)
  const goStep1 = await runStep(deps, {
    path: "server.go",
    line: 11,
    column: 26,
    direction: "down",
  });
  assert.equal(goStep1.language, "go");
  assert.equal(goStep1.binding.displayName, "input");
  const goCall = allEdges(goStep1, "down").find((e) => e.kind === "call");
  assert.ok(goCall, "Go: expected call edge into sanitize(raw)");
  assert.equal(goCall.targetSymbol, "raw");
  assert.equal(goCall.cursor.returnTo?.outerSymbol, "clean");

  // Go: enter `sanitize(raw)` with `returnTo` -> returns to `clean` (`:=` short var decl) -> `s.token` -> `UseToken()` read!
  const goSanitize = await runStep(deps, { ...goCall.cursor, direction: "down" });
  const goReturnToClean = allEdges(goSanitize, "down").find((e) => e.kind === "return");
  assert.ok(goReturnToClean, "Go: expected return edge back to `clean`");
  assert.equal(goReturnToClean.targetLine, 12);

  const goClean = await runStep(deps, { ...goReturnToClean.cursor, direction: "down" });
  assert.equal(goClean.binding.displayName, "clean");
  const goField = allEdges(goClean, "down").find((e) => e.kind === "field");
  assert.ok(goField, "Go: expected receiver field edge `s.token` across Go methods");
  assert.equal(goField.targetLine, 17);

  // Rust: `down` from `raw` in `fn store_key(&mut self, raw: String)` (line 6, col 28) — `&mut self` skipped!
  const rsStep1 = await runStep(deps, {
    path: "lib.rs",
    line: 6,
    column: 28,
    direction: "down",
  });
  assert.equal(rsStep1.language, "rust");
  assert.equal(rsStep1.binding.displayName, "raw");
  const rsAlias = allEdges(rsStep1, "down").find(
    (e) => e.kind === "alias" && e.targetSymbol === "normalized",
  );
  assert.ok(rsAlias, "Rust: expected `let normalized = raw.clone()` alias");

  // Rust: `normalized` -> `self.key` -> `read_key()` tail return!
  const rsStep2 = await runStep(deps, { ...rsAlias.cursor, direction: "down" });
  const rsField = allEdges(rsStep2, "down").find((e) => e.kind === "field");
  assert.ok(rsField, "Rust: expected `self.key` edge to `read_key()`");
  assert.equal(rsField.targetLine, 12);

  // Rust: `up` from `normalized` (line 7, col 12) -> `raw`
  const rsUp = await runStep(deps, { path: "lib.rs", line: 7, column: 12, direction: "up" });
  assert.ok(allEdges(rsUp, "up").some((e) => e.kind === "alias" && e.targetSymbol === "raw"));
});

void test("GET /api/pr/:owner/:repo/:number/rabbit-hole & /api/hosts/<host>/repos/:owner/:repo/rabbit-hole: ROUTE_SCOPES, diff.state, footprints, below, round-tripping & 503", async (t) => {
  assert.deepEqual(routeScopeParams("GET rabbit-hole"), ["query.scope"]);

  const root = tmpDir(t, "purr-rabbithole-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const originDir = join(root, "github.com", "octo", "rhsmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");

  mkdirSync(join(cloneDir, "src"), { recursive: true });
  writeFileSync(
    join(cloneDir, "src/app.ts"),
    ["export function existingSink(val: string): void {", "  console.log(val);", "}", ""].join(
      "\n",
    ),
  );
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");

  writeFileSync(
    join(cloneDir, "src/helper.ts"),
    ["export function forwardToken(tok: string): void {", "  console.warn(tok);", "}", ""].join(
      "\n",
    ),
  );
  writeFileSync(
    join(cloneDir, "src/app.ts"),
    [
      'import { forwardToken } from "./helper.ts";',
      "",
      "export function existingSink(val: string): void {",
      "  forwardToken(val);",
      "}",
      "",
    ].join("\n"),
  );
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "pr changes");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);

  writeStateFile(stateDir, "octo/rhsmoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const highlightService = new HighlightService({ cacheDir: join(root, "hl-cache"), poolSize: 1 });
  t.after(() => highlightService.stop());

  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const prUrl = `${baseUrl}${prRoute("octo", "rhsmoke", 1)}`;

  gh.respond(
    rawPrResponse({
      id: "PR_rh1",
      number: 1,
      title: "Rabbit hole PR",
      body: "",
      url: "https://github.com/octo/rhsmoke/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 5,
      deletions: 1,
      changedFiles: 2,
      commits: [
        {
          oid: headOid,
          messageHeadline: "pr changes",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [
        { path: "src/app.ts", additions: 2, deletions: 1 },
        { path: "src/helper.ts", additions: 3, deletions: 0 },
      ],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:01:00Z",
    }),
  );

  const opened = await fetch(`${prUrl}/session`);
  assert.equal(opened.status, 200);

  // 1. PR route `down` from `val` in `src/app.ts` (line 3, col 29)
  const prDownRes = await fetch(
    `${prUrl}/rabbit-hole?rev=head&side=RIGHT&path=src%2Fapp.ts&line=3&column=29&direction=down`,
  );
  assert.equal(prDownRes.status, 200, await prDownRes.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const prDown = (await prDownRes.json()) as RabbitHolePayload;
  assert.equal(prDown.binding.displayName, "val");
  assert.equal(prDown.fileInDiff, true);
  assert.equal(prDown.enclosingChanged, true);
  assert.ok(prDown.blob && /^[0-9a-f]{40}$/.test(prDown.blob));

  const valDef = prDown.appearances.find((a) => a.line === 3);
  const valCall = prDown.appearances.find((a) => a.line === 4);
  assert.equal(valDef?.diff.state, "context");
  assert.deepEqual(valDef?.diff.footprint, []);
  assert.equal(valCall?.diff.state, "modified");
  assert.deepEqual(valCall?.diff.footprint, [
    { side: "LEFT", start: 2, end: 2 },
    { side: "RIGHT", start: 4, end: 4 },
  ]);

  const helperCall = valCall?.edges.find(
    (e) => e.kind === "call" && e.targetPath === "src/helper.ts",
  );
  assert.ok(helperCall);
  assert.equal(helperCall.targetSymbol, "tok");
  assert.deepEqual(helperCall.below, {
    changedCount: 2,
    nearestChangedDepth: 1,
    scannedDepth: 4,
    complete: true,
  });

  // Follow `helperCall.cursor` (including `transferLabel` & `returnTo`) via query params!
  const rtParams = new URLSearchParams({
    rev: "head",
    side: "RIGHT",
    path: helperCall.cursor.path,
    line: String(helperCall.cursor.line),
    column: String(helperCall.cursor.column),
    direction: "down",
  });
  if (helperCall.cursor.paramIndex !== undefined) {
    rtParams.set("paramIndex", String(helperCall.cursor.paramIndex));
  }
  if (helperCall.cursor.transferLabel) {
    rtParams.set("transferLabel", helperCall.cursor.transferLabel);
  }
  if (helperCall.cursor.returnTo) {
    rtParams.set("returnTo", JSON.stringify(helperCall.cursor.returnTo));
  }
  const helperFollowRes = await fetch(`${prUrl}/rabbit-hole?${rtParams.toString()}`);
  assert.equal(helperFollowRes.status, 200, await helperFollowRes.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const helperFollow = (await helperFollowRes.json()) as RabbitHolePayload;
  assert.equal(helperFollow.scopeKey, helperCall.destinationKey);
  assert.equal(helperFollow.transferLabel, helperCall.cursor.transferLabel);

  // 2. PR route `up` from `tok` in `src/helper.ts` (line 1, col 29) -> `src/app.ts`
  const prUpRes = await fetch(
    `${prUrl}/rabbit-hole?rev=head&side=RIGHT&path=src%2Fhelper.ts&line=1&column=29&direction=up`,
  );
  assert.equal(prUpRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const prUp = (await prUpRes.json()) as RabbitHolePayload;
  const appCaller = allEdges(prUp, "up").find(
    (e) => e.kind === "caller" && e.targetPath === "src/app.ts",
  );
  assert.ok(appCaller);
  assert.equal(appCaller.targetSymbol, "val");

  // 3. Repo route `/api/hosts/<host>/repos/:owner/:repo/rabbit-hole` with `diffOid` & JSON `returnTo`
  const repoRes = await fetch(
    `${baseUrl}/api/hosts/github.com/repos/octo/rhsmoke/rabbit-hole?rev=${headOid}&diffOid=${headOid}&path=src%2Fapp.ts&line=3&column=29&direction=down`,
  );
  assert.equal(repoRes.status, 200, await repoRes.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const repoPayload = (await repoRes.json()) as RabbitHolePayload;
  const repoHelperEdge = allEdges(repoPayload, "down").find((e) => e.kind === "call");
  assert.equal(repoHelperEdge?.targetPath, "src/helper.ts");
  assert.deepEqual(repoHelperEdge?.below, {
    changedCount: 2,
    nearestChangedDepth: 1,
    scannedDepth: 4,
    complete: true,
  });

  // 4. Bad request validation
  const badDir = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fapp.ts&line=3&column=29&direction=sideways`,
  );
  assert.equal(badDir.status, 400);

  const badReturnTo = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fapp.ts&line=3&column=29&returnTo=not-json`,
  );
  assert.equal(badReturnTo.status, 400);

  // A call is named by both its line and its column.
  const badCall = { path: "src/app.ts", line: 1, column: 0, calleeName: "fn", callLine: 1 };
  const badReturnCall = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fapp.ts&line=3&column=29&returnTo=${encodeURIComponent(JSON.stringify(badCall))}`,
  );
  assert.equal(badReturnCall.status, 400);

  const badStackJson = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fapp.ts&line=3&column=29&returnStack=not-json`,
  );
  assert.equal(badStackJson.status, 400);

  const badStackNonArray = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fapp.ts&line=3&column=29&returnStack=${encodeURIComponent("{}")}`,
  );
  assert.equal(badStackNonArray.status, 400);

  const tooLongStack = Array.from({ length: 17 }, () => ({
    path: "src/app.ts",
    line: 1,
    column: 0,
    calleeName: "fn",
  }));
  const badStackTooLong = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fapp.ts&line=3&column=29&returnStack=${encodeURIComponent(JSON.stringify(tooLongStack))}`,
  );
  assert.equal(badStackTooLong.status, 400);

  const frame = {
    path: "src/app.ts",
    line: 4,
    column: 15,
    calleeName: "forwardToken",
    callLine: 4,
    callColumn: 2,
  };
  const stack12 = Array.from({ length: 12 }, () => frame);
  const stack12Res = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fhelper.ts&line=1&column=29&returnStack=${encodeURIComponent(JSON.stringify(stack12))}`,
  );
  assert.equal(stack12Res.status, 200);

  // Every field of a frame survives the trip.
  const outer = { ...frame, path: "src/helper.ts", outerSymbol: "tok" };
  const nestedRes = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fapp.ts&line=3&column=29&returnTo=${encodeURIComponent(JSON.stringify(outer))}`,
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const nested = allEdges((await nestedRes.json()) as RabbitHolePayload, "down");
  assert.deepEqual(nested.find((e) => e.kind === "call")?.cursor.returnStack?.[1], outer);

  for (const badQuery of [
    "maxCallsiteFiles=0",
    "maxCallsiteFiles=257",
    "maxCallsiteFiles=abc",
    "maxCandidates=0",
    "maxCandidates=49",
    "maxCandidates=1.5",
  ]) {
    const badRes = await fetch(
      `${prUrl}/rabbit-hole?rev=head&path=src%2Fapp.ts&line=3&column=29&${badQuery}`,
    );
    assert.equal(badRes.status, 400, `expected 400 for ${badQuery}`);
  }

  const badStackField = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fapp.ts&line=3&column=29&returnStack=${encodeURIComponent(JSON.stringify([{ path: "src/app.ts", line: 0, column: 0, calleeName: "fn" }]))}`,
  );
  assert.equal(badStackField.status, 400);

  const validStack = [
    { path: "src/app.ts", line: 4, column: 15, calleeName: "forwardToken", outerSymbol: "val" },
  ];
  const stackOkRes = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fhelper.ts&line=1&column=29&elementCarrier=true&returnStack=${encodeURIComponent(JSON.stringify(validStack))}`,
  );
  assert.equal(stackOkRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const stackOkPayload = (await stackOkRes.json()) as RabbitHolePayload;
  assert.equal(stackOkPayload.binding.elementCarrier, true);
  assert.equal(stackOkPayload.binding.displayName, "tok[]");

  // 5. `OutlineUnavailableError` maps to 503 (using an uncached line/col position)
  const origFlow = highlightService.flow.bind(highlightService);
  highlightService.flow = () =>
    Promise.reject(new OutlineUnavailableError("simulated flow outage"));
  t.after(() => {
    highlightService.flow = origFlow;
  });
  const unavailableRes = await fetch(
    `${prUrl}/rabbit-hole?rev=head&path=src%2Fhelper.ts&line=2&column=15&direction=down`,
  );
  assert.equal(unavailableRes.status, 503);
  assert.deepEqual(await unavailableRes.json(), {
    error: "simulated flow outage",
    code: "outline_unavailable",
  });
});

void test("line placement never lands one line above on wrapped arrows, hooks, decorators, JSX props, or multi-line returns", async () => {
  const files: Record<string, string> = {
    "src/View.tsx": [
      'import { runWrapped, ChildCard } from "./Child.tsx";',
      "export function ParentView(inputToken: string) {",
      "  const onAction = useCallback(",
      "    (innerTok: string) => {",
      "      console.warn(",
      '        "tag",',
      "        innerTok,",
      "      );",
      "    },",
      "    [],",
      "  );",
      "  onAction(inputToken);",
      "  runWrapped(inputToken);",
      "  const box = {",
      "    other: 1,",
      "    token: inputToken,",
      "  };",
      "  return (",
      "    <ChildCard",
      "      label={box.token}",
      "      direct={inputToken}",
      "    />",
      "  );",
      "}",
    ].join("\n"),
    "src/Child.tsx": [
      "export const runWrapped =",
      "  (wrappedParam: string) => {",
      "    return {",
      "      ok: true,",
      "      wrappedParam,",
      "    };",
      "  };",
      "",
      "export const ChildCard = ({",
      "  label,",
      "  direct,",
      "}: {",
      "  label: string;",
      "  direct: string;",
      "}) => {",
      "  return <span>{direct}:{label}</span>;",
      "};",
    ].join("\n"),
    "src/handler.py": [
      "@app.post('/auth')",
      "def handle_login(",
      "    raw_token: str,",
      "):",
      "    return raw_token.strip()",
      "",
      "def entry(tok: str):",
      "    return handle_login(tok)",
    ].join("\n"),
  };

  const deps = makeMemoryDeps(files);

  // 1. Trace `inputToken` in `ParentView` (line 2, col 27)
  const root = await traceRabbitHole(
    { commit: "c", path: "src/View.tsx", line: 2, column: 27, direction: "down" },
    deps,
  );

  // `onAction(inputToken)` -> must land on line 4 (`(innerTok: string) =>`)!
  const hookCall = allEdges(root, "down").find(
    (e) => e.kind === "call" && e.targetPath === "src/View.tsx",
  );
  assert.ok(hookCall, "expected call edge to inner useCallback onAction");
  assert.equal(hookCall.targetSymbol, "innerTok");
  assert.equal(hookCall.targetLine, 4);

  // Drill down into `innerTok` -> multi-line `console.warn(...)` appearance is on line 7!
  const innerSlice = await traceRabbitHole(
    { commit: "c", ...hookCall.cursor, direction: "down" },
    deps,
  );
  assert.equal(innerSlice.appearances[0]?.line, 4);
  const warnApp = innerSlice.appearances.find((a) => a.line === 7);
  assert.ok(warnApp);
  assert.equal(warnApp.role, "arg");

  // `runWrapped(inputToken)` -> must land on line 2 of Child.tsx!
  const wrappedCall = allEdges(root, "down").find(
    (e) =>
      e.kind === "call" && e.targetPath === "src/Child.tsx" && e.targetSymbol === "wrappedParam",
  );
  assert.ok(wrappedCall, "expected call edge to multi-line const arrow runWrapped");
  assert.equal(wrappedCall.targetLine, 2);

  // Drill down into `wrappedParam` -> multi-line `return {\n ok: true,\n wrappedParam,\n}` is on line 5!
  const wrappedSlice = await traceRabbitHole(
    { commit: "c", ...wrappedCall.cursor, direction: "down" },
    deps,
  );
  const retApp = wrappedSlice.appearances.find((a) => a.line === 5 && a.role === "return");
  assert.ok(retApp);

  // Multi-line object packing `const box = {\n other: 1,\n token: inputToken,\n}` -> line 16!
  const boxApp = root.appearances.find((a) => a.line === 16);
  assert.ok(boxApp);
  assert.ok(boxApp.edges.some((e) => e.kind === "alias" && e.targetSymbol.startsWith("box")));

  // JSX prop `<ChildCard ... direct={inputToken} />` -> drills into `direct` on line 11 of Child.tsx!
  const jsxCall = allEdges(root, "down").find(
    (e) => e.kind === "call" && e.targetPath === "src/Child.tsx" && e.targetSymbol === "direct",
  );
  assert.ok(jsxCall, "expected JSX prop edge to ChildCard({ direct })");
  assert.equal(jsxCall.targetLine, 11);

  // Decorated Python function `@app.post('/auth')\ndef handle_login(\n    raw_token: str,\n):` -> lands on line 3 (`raw_token`)!
  const pyRoot = await traceRabbitHole(
    { commit: "c", path: "src/handler.py", line: 7, column: 10, direction: "down" },
    deps,
  );
  const pyCall = allEdges(pyRoot, "down").find((e) => e.kind === "call");
  assert.ok(pyCall);
  assert.equal(pyCall.targetSymbol, "raw_token");
  assert.equal(pyCall.targetLine, 3);
});

void test("object rest destructuring ({a, ...params}: {a: string, b: number}) follows `b` from call property key, value var, inline type, and `params.b` (down & up)", async () => {
  const files: Record<string, string> = {
    "src/rest.ts": [
      "const consumeB = ({ b }: { a?: string; b: number }) => {",
      "  console.info(b);",
      "};",
      "const foo = ({",
      "  a,",
      "  ...params",
      "}: {",
      "  a: string;",
      "  b: number;",
      "}) => {",
      "  console.debug((params as Record<string, unknown>).other);",
      "  const direct = params.b;",
      "  consumeB(params);",
      "  return direct;",
      "};",
      "export function caller(bInput: number) {",
      '  foo({ a: "", b: 2 });',
      '  foo({ a: "", b: bInput });',
      "}",
    ].join("\n"),
  };

  const deps = makeMemoryDeps(files);

  // 1. Clicking property key `b` directly in `foo({ a: "", b: 2 })` (line 17, col 15)
  const fromKey = await traceRabbitHole(
    { commit: "c", path: "src/rest.ts", line: 17, column: 15, direction: "down" },
    deps,
  );
  assert.equal(fromKey.binding.displayName, "b");
  const keyToFoo = allEdges(fromKey, "down").find((e) => e.kind === "call");
  assert.ok(keyToFoo, "expected call edge from object property key `b` into `foo`");
  assert.equal(keyToFoo.targetLine, 6, "must land on `...params` (line 6), NOT `a` on line 5!");
  assert.equal(keyToFoo.targetSymbol, "params.b");

  // 2. Drill down into `params.b` inside `foo`: follows `params.b` (line 12) and `consumeB(params)` -> `b` (line 1), ignoring `.other`!
  const insideFoo = await traceRabbitHole(
    { commit: "c", ...keyToFoo.cursor, direction: "down" },
    deps,
  );
  assert.equal(insideFoo.scopeKey, keyToFoo.destinationKey);
  assert.equal(
    insideFoo.appearances.some((a) => a.line === 11),
    false,
    "must ignore `params.other` on line 11",
  );
  const directAlias = allEdges(insideFoo, "down").find(
    (e) => e.kind === "alias" && e.targetSymbol === "direct",
  );
  assert.ok(directAlias, "expected alias edge `const direct = params.b` on line 12");
  const forwardedCall = allEdges(insideFoo, "down").find(
    (e) => e.kind === "call" && e.targetSymbol === "b",
  );
  assert.ok(
    forwardedCall,
    "expected forwarded `consumeB(params)` to resolve to destructured `b` on line 1",
  );
  assert.equal(forwardedCall.targetLine, 1);

  // 3. Tracing variable `bInput` in `foo({ a: "", b: bInput })` (line 16, col 23) also lands on `params.b` (line 6)!
  const fromVar = await traceRabbitHole(
    { commit: "c", path: "src/rest.ts", line: 16, column: 23, direction: "down" },
    deps,
  );
  const varToFoo = allEdges(fromVar, "down").find((e) => e.kind === "call");
  assert.ok(varToFoo);
  assert.equal(varToFoo.targetLine, 6);
  assert.equal(varToFoo.targetSymbol, "params.b");

  // 4. Clicking `b` inside inline parameter type `{ a: string; b: number }` (line 9, col 2) traces `params.b` down!
  const fromTypeProp = await traceRabbitHole(
    { commit: "c", path: "src/rest.ts", line: 9, column: 2, direction: "down" },
    deps,
  );
  assert.equal(fromTypeProp.binding.displayName, "params.b");
  assert.ok(
    allEdges(fromTypeProp, "down").some((e) => e.kind === "alias" && e.targetSymbol === "direct"),
  );

  // 5. Clicking `b` in `params.b` (line 12, col 24) in `up` direction traces back through `...params` to both `b: 2` (line 17) and `bInput` (line 18)!
  const upFromMember = await traceRabbitHole(
    { commit: "c", path: "src/rest.ts", line: 12, column: 24, direction: "up" },
    deps,
  );
  assert.equal(upFromMember.binding.displayName, "params.b");
  assert.ok(
    allEdges(upFromMember, "up").some((e) => e.kind === "caller" && e.targetLine === 17),
    "expected caller edge to `b: 2` on line 17",
  );
  assert.ok(
    allEdges(upFromMember, "up").some(
      (e) => e.kind === "caller" && e.targetLine === 18 && e.targetSymbol === "bInput",
    ),
    "expected caller edge to `bInput` on line 18",
  );
});

void test("OfflineIndicator.tsx: ordered appearances, ordinalOnLine, guard/controls vs derived vs arg, innermost call boundary, call-context returnTo, and toast appearances", async () => {
  const files: Record<string, string> = {
    "src/store.ts": [
      "export const toast = (message: string, action?: string): void => {",
      "  useUi.setState({ toast: action ? { message, action } : { message } });",
      "};",
    ].join("\n"),
    "src/OfflineIndicator.tsx": [
      'import { toast } from "./store.ts";',
      'const plural = (count: number): string => (count === 1 ? "" : "s");',
      "export function OfflineIndicator(lastSync: { synced: number; failed: number }) {",
      "  const { synced, failed } = lastSync;",
      "  if (failed > 0) {",
      "    toast(",
      "      `Couldn't sync ${failed} comment${plural(failed)}` +",
      '        (synced > 0 ? ` (${synced} synced)` : ""),',
      "    );",
      "  } else if (synced > 0) {",
      "    toast(`Synced ${synced} comment${plural(synced)}`);",
      "  }",
      "}",
    ].join("\n"),
  };

  const deps = makeMemoryDeps(files);
  const step1 = await traceRabbitHole(
    { commit: "c", path: "src/OfflineIndicator.tsx", line: 4, column: 10, direction: "down" },
    deps,
  );

  // All 6 syntactic appearances in strict `(line, col)` order; `"synced"` inside `" synced)"` excluded!
  assert.equal(step1.appearances.length, 6);
  assert.equal(step1.initialAppearanceIndex, 0);

  const [aDef, aTernaryGuard, aTernaryTpl, aBlockGuard, aToastTpl, aPluralArg] = step1.appearances;

  // 1. Line 4: def
  assert.equal(aDef?.line, 4);
  assert.equal(aDef?.ordinalOnLine, undefined);
  assert.equal(aDef?.role, "def");
  assert.equal(aDef?.inlineOrigin, "← lastSync.synced");
  const upToLastSync = aDef?.edges.find((e) => e.direction === "up" && e.kind === "alias");
  assert.ok(upToLastSync);
  assert.equal(upToLastSync.targetSymbol, "lastSync.synced");

  // 2. Line 8 · 1: ternary condition -> `guard` with `controls` edge to `toast` (NEVER normal `arg`)!
  assert.equal(aTernaryGuard?.line, 8);
  assert.equal(aTernaryGuard?.ordinalOnLine, 1);
  assert.equal(aTernaryGuard?.role, "guard");
  assert.equal(aTernaryGuard?.edges.length, 1);
  assert.equal(aTernaryGuard?.edges[0]?.kind, "controls");
  assert.equal(aTernaryGuard?.edges[0]?.qualifier, "controls value");
  assert.equal(aTernaryGuard?.edges[0]?.targetPath, "src/store.ts");

  // 3. Line 8 · 2: template substitution inside ternary -> `derived` with `call` edge to `toast` (`in template`)!
  assert.equal(aTernaryTpl?.line, 8);
  assert.equal(aTernaryTpl?.ordinalOnLine, 2);
  assert.equal(aTernaryTpl?.role, "derived");
  assert.equal(aTernaryTpl?.edges.length, 1);
  assert.equal(aTernaryTpl?.edges[0]?.kind, "call");
  assert.equal(aTernaryTpl?.edges[0]?.qualifier, "in template");
  assert.equal(aTernaryTpl?.edges[0]?.targetPath, "src/store.ts");
  assert.ok(aTernaryTpl?.edges[0]?.cursor.transferLabel?.includes("contains synced"));
  assert.ok(aTernaryGuard?.excerptSpan && aTernaryTpl?.excerptSpan);
  assert.equal(
    aTernaryGuard.excerpt.slice(aTernaryGuard.excerptSpan.start, aTernaryGuard.excerptSpan.end),
    "synced",
  );
  assert.equal(
    aTernaryTpl.excerpt.slice(aTernaryTpl.excerptSpan.start, aTernaryTpl.excerptSpan.end),
    "synced",
  );
  assert.ok(aTernaryTpl.excerptSpan.start > aTernaryGuard.excerptSpan.start);

  // 4. Line 10: `else if (synced > 0)` plain block guard -> strictly terminal (`edges: []`)!
  assert.equal(aBlockGuard?.line, 10);
  assert.equal(aBlockGuard?.ordinalOnLine, undefined);
  assert.equal(aBlockGuard?.role, "guard");
  assert.deepEqual(aBlockGuard?.edges, []);

  // 5. Line 11 · 1: `Synced ${synced}` -> `derived` with `call` edge to `toast` (`in template`)!
  assert.equal(aToastTpl?.line, 11);
  assert.equal(aToastTpl?.ordinalOnLine, 1);
  assert.equal(aToastTpl?.role, "derived");
  assert.equal(aToastTpl?.edges.length, 1);
  assert.equal(aToastTpl?.edges[0]?.kind, "call");
  assert.equal(aToastTpl?.edges[0]?.qualifier, "in template");
  assert.equal(aToastTpl?.edges[0]?.targetPath, "src/store.ts");

  // 6. Line 11 · 2: `plural(synced)` -> `arg` ONLY to `plural` (NOT `toast`!), carrying `returnTo`!
  assert.equal(aPluralArg?.line, 11);
  assert.equal(aPluralArg?.ordinalOnLine, 2);
  assert.equal(aPluralArg?.role, "arg");
  assert.equal(aPluralArg?.edges.length, 1);
  const pluralEdge = aPluralArg?.edges[0];
  assert.equal(pluralEdge?.kind, "call");
  assert.equal(pluralEdge?.targetSymbol, "count");
  assert.deepEqual(pluralEdge?.cursor.returnTo, {
    path: "src/OfflineIndicator.tsx",
    line: 11,
    column: aPluralArg.col,
    calleeName: "plural",
    callLine: 11,
    callColumn: 37,
    outerSymbol: "toast",
  });

  // Expand `plural` WITH `returnTo`: `count === 1` has single targeted `controls` return edge back to `11:col` (NO fan-out to `plural(failed)`)!
  assert.ok(pluralEdge);
  const pluralWithCtx = await traceRabbitHole(
    { commit: "c", ...pluralEdge.cursor, direction: "down" },
    deps,
  );
  assert.equal(pluralWithCtx.appearances.length, 2);
  const countGuard = pluralWithCtx.appearances[1];
  assert.equal(countGuard?.role, "guard");
  assert.equal(countGuard?.edges.length, 1);
  const retEdge = countGuard?.edges[0];
  assert.equal(retEdge?.kind, "controls");
  assert.equal(retEdge?.qualifier, "controls return");
  assert.equal(retEdge?.label, "↩ back to OfflineIndicator.tsx:11");
  assert.equal(retEdge?.targetPath, "src/OfflineIndicator.tsx");
  assert.equal(retEdge?.targetLine, 11);
  assert.equal(retEdge?.cursor.line, 11);
  assert.equal(retEdge?.cursor.column, aPluralArg.col);

  // Query `plural` WITHOUT `returnTo`: fans out to both `plural(failed)` (line 7) and `plural(synced)` (line 11)!
  const pluralRooted = await traceRabbitHole(
    { commit: "c", path: "src/OfflineIndicator.tsx", line: 2, column: 16, direction: "down" },
    deps,
  );
  const rootedReturnEdges = pluralRooted.appearances[1]?.edges ?? [];
  assert.equal(rootedReturnEdges.length, 2);
  assert.ok(rootedReturnEdges.some((e) => e.targetLine === 7));
  assert.ok(rootedReturnEdges.some((e) => e.targetLine === 11));

  // Verify `scopeKey === destinationKey` for all 3 edges targeting `toast`!
  const toastCursor = aTernaryTpl?.edges[0]?.cursor;
  assert.ok(toastCursor);
  const toastPayload = await traceRabbitHole(
    { commit: "c", ...toastCursor, direction: "down" },
    deps,
  );
  assert.equal(toastPayload.scopeKey, aTernaryGuard?.edges[0]?.destinationKey);
  assert.equal(toastPayload.scopeKey, aTernaryTpl?.edges[0]?.destinationKey);
  assert.equal(toastPayload.scopeKey, aToastTpl?.edges[0]?.destinationKey);

  // `toast` preserves ALL 3 appearances (`line 1 def`, `line 2 · 1`, `line 2 · 2`)!
  assert.equal(toastPayload.appearances.length, 3);
  assert.equal(toastPayload.appearances[0]?.line, 1);
  assert.equal(toastPayload.appearances[0]?.role, "def");
  assert.equal(toastPayload.appearances[1]?.line, 2);
  assert.equal(toastPayload.appearances[1]?.ordinalOnLine, 1);
  assert.equal(toastPayload.appearances[2]?.line, 2);
  assert.equal(toastPayload.appearances[2]?.ordinalOnLine, 2);
});

void test("diff.state, both-side statement diff.footprint, untouched file, edge.below 1-hop lookahead, and per-blob flow cache", async () => {
  const files: Record<string, string> = {
    "src/caller.ts": [
      'import { callee } from "./callee.ts";',
      "export function run(input: string) {",
      "  const unchanged = input;",
      "  callee(",
      "    unchanged,",
      "  );",
      "}",
    ].join("\n"),
    "src/callee.ts": [
      "export function callee(param: string) {",
      "  const kept = param;",
      "  const added = kept.trim();",
      "  return added;",
      "}",
    ].join("\n"),
    "src/untouched.ts": ["export function untouchedFn(x: string) {", "  return x;", "}"].join("\n"),
  };

  const diffFiles: DiffFile[] = [
    {
      oldPath: "src/caller.ts",
      path: "src/caller.ts",
      oldBlob: "0".repeat(40),
      newBlob: "1".repeat(40),
      status: "modified",
      binary: false,
      displayPath: "src/caller.ts",
      additions: 3,
      deletions: 1,
      hunks: [
        {
          header: "@@ -3,3 +3,5 @@",
          oldStart: 3,
          newStart: 3,
          lines: [
            { type: "context", oldNumber: 3, newNumber: 3, text: "  const unchanged = input;" },
            { type: "del", oldNumber: 4, newNumber: null, text: "  oldCall(unchanged);" },
            { type: "add", oldNumber: null, newNumber: 4, text: "  callee(" },
            { type: "add", oldNumber: null, newNumber: 5, text: "    unchanged," },
            { type: "add", oldNumber: null, newNumber: 6, text: "  );" },
          ],
        },
      ],
    },
    {
      oldPath: "src/callee.ts",
      path: "src/callee.ts",
      oldBlob: "2".repeat(40),
      newBlob: "3".repeat(40),
      status: "modified",
      binary: false,
      displayPath: "src/callee.ts",
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "@@ -2,2 +2,3 @@",
          oldStart: 2,
          newStart: 2,
          lines: [
            { type: "context", oldNumber: 2, newNumber: 2, text: "  const kept = param;" },
            { type: "add", oldNumber: null, newNumber: 3, text: "  const added = kept.trim();" },
            { type: "context", oldNumber: 3, newNumber: 4, text: "  return added;" },
          ],
        },
      ],
    },
  ];

  const cacheScope = createDisposerScope();
  const flowCache = createRabbitHoleFlowCache(cacheScope);
  let flowCallCount = 0;

  const deps = makeMemoryDeps(files, diffFiles, {
    blobMap: {
      "src/caller.ts": "1".repeat(40),
      "src/callee.ts": "3".repeat(40),
      "src/untouched.ts": "4".repeat(40),
    },
    flowCache,
    onFlowCall: () => {
      flowCallCount++;
    },
  });

  // 1. Check `unchanged` in `src/caller.ts`: line 3 is context (`footprint: []`), line 5 is modified (`footprint` has BOTH LEFT line 4 and RIGHT lines 4..6)!
  const callerRes = await traceRabbitHole(
    { commit: "c", path: "src/caller.ts", line: 3, column: 8, direction: "down" },
    deps,
  );
  assert.equal(callerRes.fileInDiff, true);
  assert.equal(callerRes.enclosingChanged, true);
  assert.equal(callerRes.appearances[0]?.diff.state, "context");
  assert.deepEqual(callerRes.appearances[0]?.diff.footprint, []);
  assert.equal(callerRes.appearances[1]?.diff.state, "modified");
  assert.deepEqual(callerRes.appearances[1]?.diff.footprint, [
    { side: "LEFT", start: 4, end: 4 },
    { side: "RIGHT", start: 4, end: 6 },
  ]);

  // 2. Check `edge.below` multi-hop lookahead into `src/callee.ts` (`param` -> `kept` -> `added` on line 3 at depth 2!)
  const calleeEdge = callerRes.appearances[1]?.edges[0];
  assert.ok(calleeEdge);
  assert.deepEqual(calleeEdge.below, {
    changedCount: 2,
    nearestChangedDepth: 2,
    scannedDepth: 4,
    complete: true,
  });

  // Stepping into `kept` in `src/callee.ts` has `added` appearance on line 3 at depth 1!
  const keptEdgeCheck = await traceRabbitHole(
    { commit: "c", path: "src/callee.ts", line: 1, column: 23, direction: "down" },
    deps,
  );
  const toKeptEdge = allEdges(keptEdgeCheck, "down").find((e) => e.targetSymbol === "kept");
  assert.ok(toKeptEdge);
  assert.deepEqual(toKeptEdge.below, {
    changedCount: 2,
    nearestChangedDepth: 1,
    scannedDepth: 4,
    complete: true,
  });

  // 3. Untouched file (`src/untouched.ts`) has `fileInDiff: false`, `enclosingChanged: false`, `state: "untouched"`, `footprint: []`
  const untouchedRes = await traceRabbitHole(
    { commit: "c", path: "src/untouched.ts", line: 1, column: 28, direction: "down" },
    deps,
  );
  assert.equal(untouchedRes.fileInDiff, false);
  assert.equal(untouchedRes.enclosingChanged, false);
  assert.ok(untouchedRes.appearances.every((a) => a.diff.state === "untouched"));
  assert.ok(untouchedRes.appearances.every((a) => a.diff.footprint.length === 0));

  // 4. Per-blob cache hit: re-running exact same query with real 40-hex oid `blob` makes 0 `flowFor` calls!
  const countBefore = flowCallCount;
  await traceRabbitHole(
    { commit: "c", path: "src/caller.ts", line: 3, column: 8, direction: "down" },
    deps,
  );
  assert.equal(
    flowCallCount,
    countBefore,
    "repeated query on immutable blob oid should hit flowCache",
  );
});

void test("JSX spread <Card {...params} />, if-return controls guard, and Python **kwargs", async () => {
  const files: Record<string, string> = {
    "src/Card.tsx": [
      "export function Card({ b }: { b: number }) {",
      "  if (b === 0) return 'zero';",
      "  return String(b);",
      "}",
      "export function Wrapper({ a, ...params }: { a: string; b: number }) {",
      "  return <Card {...params} />;",
      "}",
      "export function Host(bVal: number) {",
      "  return <Card b={bVal} />;",
      "}",
    ].join("\n"),
    "src/kw.py": [
      "def sink(token=None):",
      "    return token",
      "",
      "def forward(**kwargs):",
      "    return sink(**kwargs)",
      "",
      "def caller(secret):",
      "    return forward(token=secret)",
    ].join("\n"),
  };

  const deps = makeMemoryDeps(files);

  // 1. JSX spread `<Card {...params} />` when tracking `params.b`
  const wrapperRes = await traceRabbitHole(
    { commit: "c", path: "src/Card.tsx", line: 5, column: 32, memberName: "b", direction: "down" },
    deps,
  );
  const spreadApp = wrapperRes.appearances.find((a) => a.line === 6);
  assert.equal(spreadApp?.role, "spread");
  assert.equal(spreadApp?.edges[0]?.qualifier, "carries .b");
  assert.equal(spreadApp?.edges[0]?.targetSymbol, "b");

  // 2. `if (b === 0) return 'zero';` -> `guard` with `controls return`
  const cardRes = await traceRabbitHole(
    { commit: "c", path: "src/Card.tsx", line: 1, column: 23, direction: "down" },
    deps,
  );
  const ifReturnApp = cardRes.appearances.find((a) => a.line === 2);
  assert.equal(ifReturnApp?.role, "guard");
  assert.equal(ifReturnApp?.edges[0]?.kind, "controls");
  assert.equal(ifReturnApp?.edges[0]?.qualifier, "controls return");

  // 3. Python `caller(secret)` -> `forward(token=secret)` -> `forward(**kwargs)` with `memberName: "token"`
  const pyCaller = await traceRabbitHole(
    { commit: "c", path: "src/kw.py", line: 7, column: 11, direction: "down" },
    deps,
  );
  const forwardEdge = allEdges(pyCaller, "down").find((e) => e.kind === "call");
  assert.ok(forwardEdge);
  assert.equal(forwardEdge.cursor.memberName, "token");
  assert.equal(forwardEdge.targetSymbol, "kwargs.token");
});

void test("Multi-frame returnStack (3+ levels) unwinds A -> B -> C -> B -> A without fanning out", async () => {
  const files: Record<string, string> = {
    "src/stack.ts": [
      "export function leafC(y: string) {",
      "  return y;",
      "}",
      "export function midB(x: string) {",
      "  const z = leafC(x);",
      "  return z;",
      "}",
      "export function callerA(raw: string) {",
      "  const out = midB(raw);",
      "  console.log(out);",
      "}",
      "export function otherCallerOfMidB(alt: string) {",
      "  return midB(alt);",
      "}",
      "export function otherCallerOfLeafC(alt2: string) {",
      "  return leafC(alt2);",
      "}",
    ].join("\n"),
  };
  const deps = makeMemoryDeps(files);

  // 1. Start at `raw` in `callerA` (line 8, col 25) -> enters `midB(x)` with 1-frame stack
  const stepA = await runStep(deps, {
    path: "src/stack.ts",
    line: 8,
    column: 25,
    direction: "down",
  });
  const callB = allEdges(stepA, "down").find((e) => e.kind === "call" && e.targetSymbol === "x");
  assert.ok(callB);
  assert.equal(callB.cursor.returnStack?.length, 1);
  assert.equal(callB.cursor.returnStack?.[0]?.outerSymbol, "out");
  assert.equal(callB.cursor.returnStack?.[0]?.line, 9);

  // 2. Inside `midB(x)` -> enters `leafC(y)` with 2-frame stack [frame_midB, frame_callerA]
  const stepB = await runStep(deps, { ...callB.cursor, direction: "down" });
  const callC = allEdges(stepB, "down").find((e) => e.kind === "call" && e.targetSymbol === "y");
  assert.ok(callC);
  assert.equal(callC.cursor.returnStack?.length, 2);
  assert.equal(callC.cursor.returnStack?.[0]?.outerSymbol, "z");
  assert.equal(callC.cursor.returnStack?.[0]?.line, 5);
  assert.equal(callC.cursor.returnStack?.[1]?.outerSymbol, "out");
  assert.equal(callC.cursor.returnStack?.[1]?.line, 9);

  // 3. Inside `leafC(y)` -> returns ONLY to `z` in `midB` (line 5), popping top frame -> 1 frame left!
  const stepC = await runStep(deps, { ...callC.cursor, direction: "down" });
  const retEdgesFromC = allEdges(stepC, "down").filter((e) => e.kind === "return");
  assert.equal(
    retEdgesFromC.length,
    1,
    "must unwind solely to midB, never fan out to otherCallerOfLeafC",
  );
  assert.equal(retEdgesFromC[0]?.targetLine, 5);
  assert.equal(retEdgesFromC[0]?.cursor.returnStack?.length, 1);
  assert.equal(retEdgesFromC[0]?.cursor.returnStack?.[0]?.outerSymbol, "out");

  // 4. Resume `z` in `midB` -> returns ONLY to `out` in `callerA` (line 9), popping last frame!
  const stepBackB = await runStep(deps, { ...retEdgesFromC[0].cursor, direction: "down" });
  const retEdgesFromB = allEdges(stepBackB, "down").filter((e) => e.kind === "return");
  assert.equal(
    retEdgesFromB.length,
    1,
    "must unwind solely to callerA, never fan out to otherCallerOfMidB",
  );
  assert.equal(retEdgesFromB[0]?.targetLine, 9);
  assert.equal(retEdgesFromB[0]?.cursor.returnStack, undefined);
  assert.equal(retEdgesFromB[0]?.cursor.returnTo, undefined);

  // 5. Resume `out` in `callerA` -> reaches `console.log(out)` on line 10!
  const stepBackA = await runStep(deps, { ...retEdgesFromB[0].cursor, direction: "down" });
  assert.equal(stepBackA.binding.displayName, "out");
  assert.ok(stepBackA.appearances.some((a) => a.line === 10 && a.role === "arg"));
});

void test("Blood: down & up across files, method receivers of any name, and fields", async () => {
  const deps = makeMemoryDeps({
    "clean.blood": [
      "namespace app",
      "pub fn app.sanitize(raw: str) -> str { raw }",
      "pub fn unrelated(raw: str) -> str { raw }",
    ].join("\n"),
    "server.blood": [
      "namespace app",
      "pub struct Server { token: str }",
      "pub fn Server.set_token(mut s: Server, input: str) {",
      "    let clean = app.sanitize(input)",
      "    s.token = clean",
      "}",
      "pub fn Server.use_token(srv: Server) -> str { srv.token }",
      "pub fn main(input: str) {",
      "    let server = Server { token: input }",
      "    server.set_token(input)",
      "}",
    ].join("\n"),
  });
  const down = await runStep(deps, {
    path: "server.blood",
    line: 3,
    column: "pub fn Server.set_token(mut s: Server, ".length,
    direction: "down",
  });
  assert.equal(down.binding.displayName, "input");
  assert.deepEqual(
    down.appearances.map((a) => [a.line, a.role]),
    [
      [3, "def"],
      [4, "arg"],
    ],
    "main's own `input` is another variable",
  );
  const call = allEdges(down, "down").find((e) => e.kind === "call");
  assert.ok(call);
  assert.equal(call.targetPath, "clean.blood");
  assert.equal(call.targetSymbol, "raw");
  const callee = await runStep(deps, { ...call.cursor, direction: "down" });
  assert.deepEqual(
    callee.appearances.map((a) => a.line),
    [2, 2],
  );

  // The receiver takes no argument slot: `server.set_token(input)` passes `input` to `input`.
  const caller = allEdges(down, "up").find((e) => e.kind === "caller");
  assert.ok(caller, "expected the call in main");
  assert.equal(caller.targetLine, 10);
  assert.equal(caller.targetSymbol, "input");

  // `s.token` and `srv.token` are one field of `Server`.
  const clean = await runStep(deps, {
    path: "server.blood",
    line: 4,
    column: 8,
    direction: "down",
  });
  const field = allEdges(clean, "down").find((e) => e.kind === "field");
  assert.ok(field);
  const token = await runStep(deps, { ...field.cursor, direction: "down" });
  assert.deepEqual(
    token.appearances.map((a) => [a.line, a.role]),
    [
      [5, "write"],
      [7, "return"],
    ],
  );
});

void test("Blood: patterns, interpolated strings, results and test bodies", async () => {
  const lines = [
    "fn report(k: u64) -> str {",
    "    let (a, b) = pair(k)",
    '    let msg = "k=$a and ${b}"',
    "    match find(k) { .Some(hit) => use(hit), .None => stop() }",
    "    if k > 9 { return msg }",
    "    render(msg)",
    "}",
    "fn notify(msg: str) {",
    "    render(msg)",
    "}",
    'test "one" { let z = 1; use(z) }',
    'test "two" { let z = 2; use(z) }',
  ];
  const deps = makeMemoryDeps({ "a.blood": lines.join("\n") });
  const rolesOf = async (line: number, text: string): Promise<[number, string][]> => {
    const column = lines[line - 1]!.indexOf(text);
    const step = await runStep(deps, { path: "a.blood", line, column, direction: "down" });
    return step.appearances.map((a) => [a.line, a.role]);
  };

  const a = await rolesOf(2, "a,");
  assert.deepEqual(a[0], [2, "def"]);
  assert.deepEqual(
    a.map(([line]) => line),
    [2, 3],
  );
  const b = await rolesOf(2, "b)");
  assert.deepEqual(
    b.map(([line]) => line),
    [2, 3],
  );
  // `.Some(hit)` binds `hit`; it doesn't pass it to a function called `Some`.
  assert.deepEqual(await rolesOf(4, "hit)"), [
    [4, "def"],
    [4, "arg"],
  ]);
  // Only a function that returns something ends in its result.
  const returnsAt = async (line: number) => {
    const res = await sharedEngine.flow(lines.join("\n"), "blood", { mode: "returns", line });
    return res?.mode === "returns" ? res.returns.map((r) => r.line) : null;
  };
  assert.deepEqual(await returnsAt(1), [5, 6]);
  assert.deepEqual(await returnsAt(8), []);
  // Each test body is a scope of its own.
  assert.deepEqual(await rolesOf(12, "z ="), [
    [12, "def"],
    [12, "arg"],
  ]);
});

void test("Blood: owners, field labels, comments and parentheses give no false links", async () => {
  // `§` marks the name to trace.
  const trace = async (
    direction: RabbitHoleDirection,
    marked: readonly string[],
  ): Promise<{ payload: RabbitHolePayload; edges: [string, number, string | undefined][] }> => {
    const row = marked.findIndex((l) => l.includes("§"));
    const deps = makeMemoryDeps({ "a.blood": marked.join("\n").replace("§", "") });
    const payload = await runStep(deps, {
      path: "a.blood",
      line: row + 1,
      column: marked[row]!.indexOf("§"),
      direction,
    });
    return {
      payload,
      edges: allEdges(payload, direction).map((e) => [e.kind, e.targetLine, e.targetSymbol]),
    };
  };

  // `A.new` and `B.new` are two functions, as `A::new` and `B::new` are in Rust.
  const owners = [
    "struct A { val: u64 }",
    "struct B { val: u64 }",
    "fn A.new(§n: u64) -> A { A { val: n } }",
    "fn B.new(m: u64) -> B { B { val: m } }",
    "fn demo(x: u64, y: u64) {",
    "    let a = A.new(x)",
    "    let b = B.new(y)",
    "}",
  ];
  assert.deepEqual((await trace("up", owners)).edges, [["caller", 6, "x"]]);
  assert.deepEqual((await trace("down", owners)).edges, [["return", 6, "a"]]);

  // `Event.Row(y)` makes an event; it doesn't call `Row.new`.
  const variant = [
    "enum Event { Row(u64) }",
    "fn Row.new(§n: u64) -> Row { Row { v: n } }",
    "fn demo(x: u64, y: u64) {",
    "    let a = Row.new(x)",
    "    let b = Event.Row(y)",
    "}",
  ];
  assert.deepEqual((await trace("up", variant)).edges, [["caller", 4, "x"]]);
  assert.deepEqual((await trace("down", variant)).edges, [["return", 4, "a"]]);

  // Another namespace's `Map` is an ordinary first argument, not the receiver.
  const foreign = [
    "fn alpha.Map.convert(src: beta.Map, §by: u64) -> u64 { src.n * by }",
    "fn demo(data: beta.Map, factor: u64) {",
    "    alpha.Map.convert(data, factor)",
    "}",
  ];
  assert.deepEqual((await trace("up", foreign)).edges, [["caller", 3, "factor"]]);
  // The type may be written shorter or longer than the owner.
  for (const type of ["Map", "std.Map<u64>", "view a.std.Map"]) {
    const own = [
      `fn std.Map.grow(m: ${type}, §by: u64) {}`,
      "fn demo(m: Map, k: u64) {",
      "    m.grow(k)",
      "}",
    ];
    assert.deepEqual((await trace("up", own)).edges, [["caller", 3, "k"]], type);
  }

  // The label `x:` isn't the parameter `x`; the shorthand `x` is.
  const labels = await trace("down", [
    "fn demo(§x: u64) {",
    "    let p = Pair { x: 42, y: 1 }",
    "    let q = Pair { x, y: 1 }",
    "}",
  ]);
  assert.deepEqual(
    labels.payload.appearances.map((a) => a.line),
    [1, 3],
  );

  // A comment may split a path.
  const split = await trace("down", [
    "struct Server { token: str }",
    "fn Server.set(mut s: Server, v: str) {",
    "    s.§token = v",
    "}",
    "fn Server.read(srv: Server) -> str {",
    "    srv // the server",
    "        .token",
    "}",
  ]);
  assert.deepEqual(
    split.payload.appearances.map((a) => [a.line, a.role]),
    [
      [3, "write"],
      [7, "return"],
    ],
  );

  // `(x)` is `x`; `(x, 1)` is a tuple holding it.
  const group = await trace("down", ["fn f(§x: u64) {", "    let a = (x)", "    use(a)", "}"]);
  assert.deepEqual(group.edges, [["alias", 2, "a"]]);
  const noted = await trace("up", [
    "fn id(n: u64) -> u64 {",
    "    ( // keep",
    "        n)",
    "}",
    "fn demo() {",
    "    let §z = id(1)",
    "}",
  ]);
  assert.deepEqual(noted.edges, [["return", 3, "n"]]);
  const tuple = await trace("down", ["fn f(§x: u64) {", "    let a = (x, 1)", "    use(a)", "}"]);
  assert.deepEqual(tuple.edges, [["element", 2, "a[]"]]);
});

/** Traces the name after `§` in one file: its appearances and its edges, as short strings. */
const traceMarked = async (
  path: string,
  direction: RabbitHoleDirection,
  marked: string,
): Promise<{ seen: string[]; edges: string[] }> => {
  const before = marked.slice(0, marked.indexOf("§")).split("\n");
  const payload = await runStep(makeMemoryDeps({ [path]: marked.replace("§", "") }), {
    path,
    line: before.length,
    column: before.at(-1)!.length,
    direction,
  });
  return {
    seen: payload.appearances.map((a) => `${a.line} ${a.role}`),
    edges: allEdges(payload, direction).map((e) => `${e.kind} ${e.targetLine} ${e.targetSymbol}`),
  };
};

void test("a receiver passed by hand takes the first argument's place", async () => {
  const samples: Record<string, (mark: "n" | "arg" | "receiver") => string> = {
    "a.rs": (m) =>
      [
        "struct Pot { v: u64 }",
        `impl Pot { fn plus(self, ${m === "n" ? "§" : ""}n: u64) -> u64 { self.v + n } }`,
        `fn demo(${m === "receiver" ? "§" : ""}pot: Pot, ${m === "arg" ? "§" : ""}x: u64) {`,
        "    Pot::plus(pot, x);",
        "}",
      ].join("\n"),
    "a.go": (m) =>
      [
        "package p",
        `func (self Pot) plus(${m === "n" ? "§" : ""}n int) int { return self.v + n }`,
        `func demo(${m === "receiver" ? "§" : ""}pot Pot, ${m === "arg" ? "§" : ""}x int) {`,
        "    Pot.plus(pot, x)",
        "}",
      ].join("\n"),
    "a.py": (m) =>
      [
        "class Pot:",
        `    def plus(self, ${m === "n" ? "§" : ""}n): return self.v + n`,
        `def demo(${m === "receiver" ? "§" : ""}pot, ${m === "arg" ? "§" : ""}x):`,
        "    Pot.plus(pot, x)",
      ].join("\n"),
    "a.blood": (m) =>
      [
        "struct Pot { v: u64 }",
        `fn Pot.plus<T>(self: Pot, ${m === "n" ? "§" : ""}n: u64) -> u64 { self.v + n }`,
        `fn demo(${m === "receiver" ? "§" : ""}pot: Pot, ${m === "arg" ? "§" : ""}x: u64) {`,
        "    Pot.plus<u64>(pot, x)",
        "}",
      ].join("\n"),
  };
  for (const [path, sample] of Object.entries(samples)) {
    assert.deepEqual((await traceMarked(path, "up", sample("n"))).edges, ["caller 4 x"], path);
    assert.deepEqual((await traceMarked(path, "down", sample("arg"))).edges, ["call 2 n"], path);
    assert.deepEqual(
      (await traceMarked(path, "down", sample("receiver"))).edges,
      ["call 2 self"],
      path,
    );
  }
  // A static method has no receiver to pass, so nothing moves.
  const fixed = await traceMarked(
    "a.py",
    "up",
    "class Pot:\n    @staticmethod\n    def make(§n): return n\ndef demo(x, y):\n    Pot.make(x, y)\n",
  );
  assert.deepEqual(fixed.edges, ["caller 5 x"]);
});

void test("a call through a type reaches that type's own method, from either end", async () => {
  const code: Record<string, string> = {
    "a.rs": [
      "struct A { v: u64 }",
      "struct B { v: u64 }",
      "impl A { fn open(n: u64) -> A { let p = n; A { v: p } } }",
      "impl B { fn open(m: u64) -> B { let q = m; B { v: q } } }",
      "fn demo(x: u64) {",
      "    let a = A::open(x);",
      "}",
    ].join("\n"),
    "a.blood": [
      "struct A { v: u64 }",
      "struct B { v: u64 }",
      "fn A.open(n: u64) -> u64 { n }",
      "fn B.open(m: u64) -> u64 { m }",
      "fn demo(x: u64) {",
      "    let a = A.open(x)",
      "}",
    ].join("\n"),
  };
  for (const [path, text] of Object.entries(code)) {
    const down = await traceMarked(path, "down", text.replace("(x: u64)", "(§x: u64)"));
    assert.deepEqual(down.edges, ["call 3 n"], path);
    const up = await traceMarked(path, "up", text.replace("let a", "let §a"));
    assert.deepEqual(
      up.edges.filter((e) => e.startsWith("return")).map((e) => e.split(" ")[1]),
      ["3"],
      path,
    );
  }
});

/** Traces each `[start, expected edges]` in turn; `start` is the text to click, marked with `§`. */
const assertTraces = async (
  path: string,
  code: string,
  cases: readonly [RabbitHoleDirection, string, readonly string[]][],
): Promise<void> => {
  for (const [direction, marked, expected] of cases) {
    const plain = marked.replace("§", "");
    assert.equal(code.split(plain).length, 2, `${path}: ${plain} occurs once`);
    const { edges } = await traceMarked(path, direction, code.replace(plain, marked));
    assert.deepEqual(edges, expected, `${path} ${direction} ${marked}`);
  }
};

void test("a capital doesn't make a type: a call through a value passes no receiver", async () => {
  await assertTraces(
    "a.go",
    [
      "package p",
      "func (p *Client) Fetch(id, limit int) int { return id + limit }",
      "func Run(cfg Config, x, y int) {",
      "    cfg.Client.Fetch(x, y)",
      "}",
    ].join("\n"),
    [
      ["down", "§x, y int", ["call 2 id"]],
      ["down", "x, §y int", ["call 2 limit"]],
      ["up", "§id, limit int", ["caller 4 x"]],
      ["up", "id, §limit int", ["caller 4 y"]],
    ],
  );
  const store = (receiver: string, param: string): string =>
    [
      "class Client { static fetch(id: number) { return id; } }",
      "class Store { fetch(key: number) { return key; } }",
      `function run(${param}, x: number) {`,
      `  const result = ${receiver}.fetch(x);`,
      "}",
    ].join("\n");
  // The parameter's type is known: only `Store` will do, from both ends.
  const typed = store("Client", "Client: Store");
  await assertTraces("a.ts", typed, [["down", "§x: number", ["call 2 key"]]]);
  const up = await traceMarked("a.ts", "up", typed.replace("result", "§result"));
  assert.deepEqual(
    up.edges.filter((e) => e.startsWith("return")),
    ["return 2 key"],
  );
  // A field's type isn't: both remain, as guesses.
  const field = store("cfg.Client", "cfg: Config");
  const payload = await runStep(makeMemoryDeps({ "a.ts": field }), {
    path: "a.ts",
    line: 3,
    column: field.split("\n")[2]!.indexOf("x: number"),
    direction: "down",
  });
  assert.deepEqual(
    allEdges(payload, "down").map((e) => [e.targetSymbol, e.confidence]),
    [
      ["id", "heuristic"],
      ["key", "heuristic"],
    ],
  );
});

void test("Go: a pointer's method and a lowercase type's take their receiver by hand", async () => {
  for (const [type, receiver, callee] of [
    ["Pot", "*Pot", "(*Pot)"],
    ["pot", "pot", "pot"],
  ] as const) {
    await assertTraces(
      "a.go",
      [
        "package p",
        `func (p ${receiver}) Plus(n int) int { return p.v + n }`,
        `func run(o ${receiver}, x int) {`,
        `    ${callee}.Plus(o, x)`,
        "}",
        `type ${type} struct { v int }`,
      ].join("\n"),
      [
        ["down", "§x int", ["call 2 n"]],
        ["up", "§n int", ["caller 4 x"]],
      ],
    );
  }
});

void test("a type's name on a value passes no receiver, however the value is declared", async () => {
  const fetch = "func (p *cache) fetch(id, limit int) int { return id + limit }";
  const go = (...lines: string[]): string =>
    ["package p", "type cache struct { v int }", fetch, ...lines].join("\n");
  const samples: [string, string, number][] = [
    ["a.go", go("func run(cfg Config, x, y int) {", "    cfg.cache.fetch(x, y)", "}"), 5],
    ["a.go", go("func run(x, y int) {", "    cfg.cache.fetch(x, y)", "}", "var cfg Config"), 5],
    ["a.go", go("func (cfg *Config) run(x, y int) {", "    cfg.cache.fetch(x, y)", "}"), 5],
    ["a.go", go("func (cache *cache) run(x, y int) {", "    cache.fetch(x, y)", "}"), 5],
    [
      "a.rs",
      [
        "struct Cache { v: i32 }",
        "static CFG: Config = Config::new();",
        "impl Cache { fn fetch(&self, id: i32, limit: i32) -> i32 { id + limit } }",
        "fn run(x: i32, y: i32) {",
        "    CFG.Cache.fetch(x, y);",
        "}",
      ].join("\n"),
      5,
    ],
    [
      "a.blood",
      [
        "struct Cache { v: u64 }",
        "const CFG: Config = make()",
        "fn Cache.fetch(self: Cache, id: u64, limit: u64) -> u64 { id + limit }",
        "fn run(x: u64, y: u64) {",
        "    CFG.Cache.fetch(x, y)",
        "}",
      ].join("\n"),
      5,
    ],
    [
      "a.py",
      [
        "cfg = load()",
        "class Client:",
        "    def fetch(self, id, limit): return id + limit",
        "def run(x, y):",
        "    cfg.Client.fetch(x, y)",
      ].join("\n"),
      5,
    ],
  ];
  for (const [path, code, callLine] of samples) {
    const mark = (text: string, name: string): string =>
      code
        .split("\n")
        .map((l) =>
          l.includes(text) ? l.replace(new RegExp(`\\b${name}\\b(?=[,:)]| int)`), `§${name}`) : l,
        )
        .join("\n");
    assert.deepEqual(
      (await traceMarked(path, "down", mark("run(", "x"))).edges,
      ["call 3 id"],
      code,
    );
    assert.deepEqual(
      (await traceMarked(path, "down", mark("run(", "y"))).edges,
      ["call 3 limit"],
      code,
    );
    for (const [param, arg] of [
      ["id", "x"],
      ["limit", "y"],
    ] as const) {
      const definition = path === "a.py" ? "def fetch" : path === "a.go" ? "p *cache" : "fn ";
      const at = code.split("\n")[2]!;
      assert.ok(at.includes(definition));
      const up = await traceMarked(path, "up", mark(at, param));
      assert.deepEqual(up.edges, [`caller ${callLine} ${arg}`], code);
    }
  }
});

void test("what a name is bound to is read the same way from both ends", async () => {
  // Only Python's own scopes know that `as Client` and an unknown `cfg` aren't the class.
  await assertTraces(
    "a.py",
    [
      "class Client:",
      "    def fetch(self, id, limit): return id + limit",
      "def run(x, y):",
      "    with load() as Client:",
      "        Client.fetch(x, y)",
    ].join("\n"),
    [
      ["down", "§x, y):", ["call 2 id"]],
      ["down", "x, §y):", ["call 2 limit"]],
      ["up", "self, §id", ["caller 5 x"]],
      ["up", "id, §limit)", ["caller 5 y"]],
    ],
  );
  await assertTraces(
    "a.py",
    [
      "class Client:",
      "    def fetch(self, id, limit): return id + limit",
      "def run(x, y):",
      "    cfg.Client.fetch(x, y)",
    ].join("\n"),
    [
      ["down", "x, §y):", ["call 2 limit"]],
      ["up", "id, §limit)", ["caller 4 y"]],
    ],
  );
  // A package variable's declared type picks the method.
  await assertTraces(
    "a.go",
    [
      "package p",
      "func (o *Other) Fetch(key int) int { return key }",
      "func (c *Config) Fetch(id int) int { return id }",
      "func run(x int) {",
      "    cfg.Fetch(x)",
      "}",
      "var cfg Config",
    ].join("\n"),
    [["down", "§x int", ["call 3 id"]]],
  );
});

void test("an imported type isn't this file's type of the same name", async () => {
  const targets = async (
    path: string,
    code: string,
    files: Record<string, string>,
  ): Promise<string[]> => {
    const before = code.slice(0, code.indexOf("§")).split("\n");
    const payload = await runStep(makeMemoryDeps({ ...files, [path]: code.replace("§", "") }), {
      path,
      line: before.length,
      column: before.at(-1)!.length,
      direction: "down",
    });
    return allEdges(payload, "down").map(
      (e) => `${e.targetPath} ${e.targetSymbol} ${e.confidence}`,
    );
  };
  const local = "class Client { static build(local: number) { return local; } }";
  const sdk = {
    "sdk.ts": "export class Client { static build(theirs: number) { return theirs; } }",
  };
  assert.deepEqual(
    await targets(
      "a.ts",
      `import * as sdk from "./sdk";\n${local}\nfunction run(§x: number) { sdk.Client.build(x); }`,
      {},
    ).then((found) => found.filter((f) => f.endsWith("exact"))),
    [],
  );
  assert.deepEqual(
    await targets(
      "a.ts",
      `import { Client } from "./sdk";\nfunction other() { ${local} }\nfunction run(§x: number) { Client.build(x); }`,
      sdk,
    ),
    ["sdk.ts theirs heuristic"],
  );
  assert.deepEqual(
    await targets(
      "a.ts",
      `import { Client } from "./sdk";\nfunction run(§x: number) { Client.build(x); }`,
      sdk,
    ),
    ["sdk.ts theirs exact"],
  );
  assert.deepEqual(
    (
      await targets(
        "a.py",
        "import sdk\nclass Client:\n    @staticmethod\n    def build(local): return local\ndef run(§x):\n    sdk.Client.build(x)\n",
        {},
      )
    ).filter((f) => f.endsWith("exact")),
    [],
  );
  assert.deepEqual(
    (
      await targets(
        "A.java",
        [
          "import sdk.Client;",
          "class Other { static class Client { static int build(int local) { return local; } } }",
          "class A { void run(int §x) { Client.build(x); } }",
        ].join("\n"),
        {},
      )
    ).filter((f) => f.endsWith("exact")),
    [],
  );
});

void test("a value's type is looked for where the calling code would find it", async () => {
  const targets = async (
    files: Record<string, string>,
    direction: RabbitHoleDirection,
    marked: string,
  ): Promise<string[]> => {
    const path = Object.keys(files)[0]!;
    const plain = marked.replace("§", "");
    const code = files[path]!;
    assert.equal(code.split(plain).length, 2, `${plain} occurs once`);
    const before = code.slice(0, code.indexOf(plain) + marked.indexOf("§")).split("\n");
    const payload = await runStep(makeMemoryDeps(files), {
      path,
      line: before.length,
      column: before.at(-1)!.length,
      direction,
    });
    return allEdges(payload, direction)
      .filter((e) => e.kind === "call" || e.kind === "return")
      .map((e) => `${e.targetPath} ${e.targetSymbol} ${e.confidence}`);
  };

  // An imported class isn't the one an unrelated function declares.
  const hidden = "function unused() { class Client { build(bad: number) { return bad; } } }";
  const sdk = "export class Client { build(good: number) { return good; } }";
  for (const body of [
    "function load(x: number) { const client = new Client(); const result = client.build(x); }",
    "function load(x: number, client: Client) { const result = client.build(x); }",
  ]) {
    const files = {
      "a.ts": `import { Client } from "./sdk";\n${hidden}\n${body}`,
      "sdk.ts": sdk,
    };
    assert.deepEqual(await targets(files, "down", "§x: number"), ["sdk.ts good heuristic"], body);
    assert.deepEqual(await targets(files, "up", "§result"), ["sdk.ts good heuristic"], body);
  }

  // A field hides a type of its name.
  const field = {
    "Demo.java": [
      "class Client { static int fetch(int wrong) { return wrong; } }",
      "class Store { int fetch(int key) { return key; } }",
      "class Demo {",
      "  Store Client = new Store();",
      "  int run(int x) { int result = Client.fetch(x); return result; }",
      "}",
    ].join("\n"),
  };
  assert.deepEqual(await targets(field, "down", "run(int §x"), ["Demo.java key exact"]);
  assert.deepEqual(await targets(field, "up", "int §result"), ["Demo.java key exact"]);

  // The innermost of two fields, wherever the outer one is written.
  for (const [before, after] of [
    ["  A obj;", ""],
    ["", "  A obj;"],
  ] as const) {
    const nested = {
      "Outer.java": [
        "class A { int f(int wrong) { return wrong; } }",
        "class B { int f(int right) { return right; } }",
        "class Outer {",
        before,
        "  class Inner {",
        "    B obj;",
        "    int run(int x) { int result = obj.f(x); return result; }",
        "  }",
        after,
        "}",
      ].join("\n"),
    };
    assert.deepEqual(await targets(nested, "down", "run(int §x"), ["Outer.java right exact"]);
    assert.deepEqual(await targets(nested, "up", "int §result"), ["Outer.java right exact"]);
  }

  // `sdk.Client` isn't this file's own `Client`.
  const qualified: Record<string, string>[] = [
    {
      "a.ts": [
        'import * as sdk from "./sdk";',
        "class Client { build(local: number) { return local; } }",
        "function f(x: number) { const c = new sdk.Client(); const result = c.build(x); }",
      ].join("\n"),
      "sdk.ts": "export class Client { build(remote: number) { return remote; } }",
    },
    {
      "a.py": [
        "import sdk",
        "class Client:",
        "    def build(self, local): return local",
        "def f(x: int, c: sdk.Client):",
        "    result = c.build(x)",
      ].join("\n"),
      "sdk.py": "class Client:\n    def build(self, remote): return remote\n",
    },
    ...["sdk.Client", "sdk /* legacy */ .Client"].map((type) => ({
      "Demo.java": [
        "class Client { int build(int local) { return local; } }",
        "class Demo {",
        `  ${type} service;`,
        "  int f(int x) { int result = service.build(x); return result; }",
        "}",
      ].join("\n"),
      "sdk/Client.java": "class Client { int build(int remote) { return remote; } }",
    })),
  ];
  for (const files of qualified) {
    const [path, code] = Object.entries(files)[0]!;
    const start = path === "Demo.java" ? "f(int §x" : "f(§x";
    for (const [direction, marked] of [
      ["down", start],
      [
        "up",
        code.includes("const result")
          ? "const §result"
          : code.includes("int result")
            ? "int §result"
            : "    §result =",
      ],
    ] as const) {
      const found = await targets(files, direction, marked);
      assert.ok(
        found.some((f) => f.includes(" remote ")),
        `${path} ${direction}: ${found.join()}`,
      );
      assert.ok(
        !found.some((f) => f.endsWith("local exact")),
        `${path} ${direction}: ${found.join()}`,
      );
    }
  }

  // A class declared in one method can't be called from another.
  for (const call of ["Client.fetch(x)", "new Client().fetch(x)"]) {
    const local = {
      "Demo.java": [
        "import foo.Client;",
        "class Demo {",
        "  void ignored() { class Client { int fetch(int local) { return local; } } }",
        `  int run(int x) { int result = ${call}; return result; }`,
        "}",
      ].join("\n"),
      "foo/Client.java": "class Client { int fetch(int other) { return other; } }",
    };
    for (const [direction, marked] of [
      ["down", "run(int §x"],
      ["up", "int §result"],
    ] as const) {
      const found = await targets(local, direction, marked);
      assert.ok(
        found.includes("foo/Client.java other heuristic"),
        `${call} ${direction}: ${found.join()}`,
      );
      assert.ok(!found.some((f) => f.endsWith("exact")), `${call} ${direction}: ${found.join()}`);
    }
  }
});

void test("Python: what an imported name holds isn't assumed to be a type", async () => {
  const client = "class Client:\n    def fetch(self, item, limit): return item + limit\n";
  const step = async (
    files: Record<string, string>,
    path: string,
    direction: RabbitHoleDirection,
    before: string,
  ): Promise<string[]> => {
    const lines = files[path]!.slice(0, files[path]!.indexOf(before) + before.length).split("\n");
    const payload = await runStep(makeMemoryDeps(files), {
      path,
      line: lines.length,
      column: lines.at(-1)!.length,
      direction,
    });
    return allEdges(payload, direction).map((e) => `${e.targetPath} ${e.targetSymbol}`);
  };
  const imported = {
    "a.py": "from config import settings\ndef run(x, y):\n    settings.Client.fetch(x, y)\n",
    "config.py": client,
  };
  assert.deepEqual(await step(imported, "a.py", "down", "run("), ["config.py item"]);
  assert.deepEqual(await step(imported, "a.py", "down", "run(x, "), ["config.py limit"]);
  assert.deepEqual(await step(imported, "config.py", "up", "(self, "), ["a.py x"]);
  assert.deepEqual(await step(imported, "config.py", "up", "(self, item, "), ["a.py y"]);
  // Nor does calling an instance by its class's name make it the class.
  const alias = {
    "a.py": "from config import default as Client\ndef run(x, y):\n    Client.fetch(x, y)\n",
    "config.py": `${client}default = Client()\n`,
  };
  assert.deepEqual(await step(alias, "a.py", "down", "run("), ["config.py item"]);
  assert.deepEqual(await step(alias, "a.py", "down", "run(x, "), ["config.py limit"]);
  assert.deepEqual(await step(alias, "config.py", "up", "(self, "), ["a.py x"]);
  assert.deepEqual(await step(alias, "config.py", "up", "(self, item, "), ["a.py y"]);
  // Nor is an import still the class once its name holds an instance.
  const reassigned = {
    "a.py": "from config import Client as api\napi = api()\ndef run(x, y):\n    api.fetch(x, y)\n",
    "config.py": client,
  };
  assert.deepEqual(await step(reassigned, "a.py", "down", "run("), ["config.py item"]);
  assert.deepEqual(await step(reassigned, "a.py", "down", "run(x, "), ["config.py limit"]);
  assert.deepEqual(await step(reassigned, "config.py", "up", "(self, "), ["a.py x"]);
  assert.deepEqual(await step(reassigned, "config.py", "up", "(self, item, "), ["a.py y"]);
  // The class itself, and the class of an imported module, do take the receiver.
  for (const [line, callee] of [
    ["from config import Client", "Client"],
    ["import config", "config.Client"],
    ["from config import Client as Other", "Other"],
  ]) {
    const files = {
      "a.py": `${line}\ndef run(o, x):\n    ${callee}.fetch(o, x)\n`,
      "config.py": client,
    };
    assert.deepEqual(await step(files, "a.py", "down", "run(o, "), ["config.py item"], callee);
    assert.deepEqual(await step(files, "config.py", "up", "(self, "), ["a.py x"], callee);
  }
});

void test("Python: a class method's first parameter is its class, whatever its name", async () => {
  await assertTraces(
    "a.py",
    [
      "class Pot:",
      "    @builtins.classmethod",
      "    def make(self, a): return a",
      "    @classmethod",
      "    def build(klass, b): return b",
      "    def plus(self, n, **rest): return n",
      "def run(x, y, k, o):",
      "    Pot.make(x)",
      "    Pot.build(y)",
      "    Pot.plus(n=k, self=o)",
    ].join("\n"),
    [
      ["down", "§x, y", ["call 3 a"]],
      ["down", "x, §y", ["call 5 b"]],
      ["down", "k, §o)", ["call 6 self"]],
      ["down", "y, §k, o", ["call 6 n"]],
      ["up", "klass, §b", ["caller 9 y"]],
    ],
  );
});

void test("Python: a class method's `*args` takes what the caller passes", async () => {
  for (const params of ["*args", "*args: object", "*args: object, flag=False"]) {
    await assertTraces(
      "a.py",
      [
        "class Api:",
        "    @classmethod",
        `    def choose(${params}): return args[1]`,
        "def run(x):",
        "    Api.choose(x)",
      ].join("\n"),
      [
        ["down", "run(§x)", ["call 3 args[]"]],
        ["up", "(*§args", ["caller 5 x"]],
      ],
    );
  }
});

void test("what is matched isn't returned, even when it has a value of its own", async () => {
  const code = [
    "fn f(x: u64, a: u64, b: u64) -> u64 {",
    "    match match x { 0 => 1, _ => 0 } { 1 => a, _ => b }",
    "}",
    "fn run() {",
    "    let z = f(1, 2, 3)",
    "}",
  ].join("\n");
  await assertTraces("a.blood", code, [
    ["down", "§x: u64", []],
    ["up", "let §z", ["return 2 a", "return 2 b"]],
  ]);
});

void test("overloads and same-named types are guesses for a returned value too", async () => {
  const code = [
    "class Store { int pull(int a) { return a; } int pull(String b) { return 1; } }",
    "class Run { void run(Store store) {",
    "    int got = store.pull(1);",
    "} }",
  ].join("\n");
  const payload = await runStep(makeMemoryDeps({ "A.java": code }), {
    path: "A.java",
    line: 3,
    column: "    int ".length,
    direction: "up",
  });
  const returned = allEdges(payload, "up").filter((e) => e.kind === "return");
  assert.ok(returned.length > 0);
  assert.deepEqual([...new Set(returned.map((e) => e.confidence))], ["heuristic"]);
});

void test("Python: a class method's receiver is never passed, and `self=` is", async () => {
  await assertTraces(
    "a.py",
    [
      "class Pot:",
      "    @classmethod",
      "    def make(self, a, b): return a + b",
      "    def plus(self, n): return n",
      "def run(x, y, o, k):",
      "    Pot.make(x, y)",
      "    Pot.plus(n=k, self=o)",
    ].join("\n"),
    [
      ["down", "§x, y, o", ["call 3 a"]],
      ["down", "x, §y, o", ["call 3 b"]],
      ["down", "y, §o, k", ["call 4 self"]],
      ["down", "o, §k)", ["call 4 n"]],
      ["up", "self, §a, b", ["caller 6 x"]],
      ["up", "self, §n", ["caller 7 k"]],
    ],
  );
});

void test("PHP's `match` and Blood's `else if` return each branch", async () => {
  await assertTraces(
    "a.php",
    [
      "<?php",
      "function pick($c, $a, $b) {",
      "    return match($c) { 1 => $a, default => $b };",
      "}",
      "function run() {",
      "    $z = pick(1, 2, 3);",
      "}",
    ].join("\n"),
    [
      ["down", "($c, §$a, $b)", ["return 6 $z"]],
      ["down", "(§$c, $a, $b)", []],
      ["up", "§$z =", ["return 3 $a", "return 3 $b"]],
    ],
  );
  await assertTraces(
    "a.blood",
    [
      "fn pick(c: bool, d: bool, a: u64, b: u64, e: u64) -> u64 {",
      "    if c { a } else if d { b } else { e }",
      "}",
      "fn run() {",
      "    let z = pick(true, true, 1, 2, 3)",
      "}",
    ].join("\n"),
    [
      ["down", "§b: u64", ["return 5 z"]],
      ["down", "§d: bool", []],
      ["up", "let §z", ["return 2 a", "return 2 b", "return 2 e"]],
    ],
  );
});

void test("several types of one name are guesses", async () => {
  const code = [
    "fn left.Map.new(n: u64) -> u64 { n }",
    "fn right.Map.new(m: u64) -> u64 { m }",
    "fn f(x: u64) {",
    "    left.Map.new(x)",
    "}",
  ].join("\n");
  const payload = await runStep(makeMemoryDeps({ "a.blood": code }), {
    path: "a.blood",
    line: 3,
    column: "fn f(".length,
    direction: "down",
  });
  assert.deepEqual(
    allEdges(payload, "down").map((e) => [e.targetSymbol, e.confidence]),
    [
      ["n", "heuristic"],
      ["m", "heuristic"],
    ],
  );
});

void test("what picks a branch isn't returned, in either direction", async () => {
  await assertTraces(
    "a.rs",
    [
      "fn choose(c: bool, a: i32, b: i32) -> i32 {",
      "    match c { true => a, false => b }",
      "}",
      "fn demo() {",
      "    let z = choose(true, 1, 2);",
      "}",
    ].join("\n"),
    [
      ["down", "§c: bool", []],
      ["down", "§a: i32", ["return 5 z"]],
      ["up", "let §z", ["return 2 a", "return 2 b"]],
    ],
  );
  const returnsOf = async (path: string, code: string): Promise<(string | undefined)[]> => {
    const res = await sharedEngine.flow(code, languageFor(path), { mode: "returns", line: 1 });
    assert.ok(res?.mode === "returns");
    return res.returns.map((r) => r.identName);
  };
  // No `else`, no value.
  assert.deepEqual(
    await returnsOf("a.rs", "fn log(c: bool, a: i32) {\n    if c { sink(a); }\n}"),
    [],
  );
  // A branch's own `return` counts inside an explicit one too.
  for (const expr of [
    "if c { return a; } else { b }",
    "match c { true => return a, false => b }",
  ]) {
    assert.deepEqual(
      await returnsOf("a.rs", `fn f(c: bool, a: i32, b: i32) -> i32 {\n    return ${expr};\n}`),
      ["a", "b"],
      expr,
    );
  }
  assert.deepEqual(
    await returnsOf(
      "a.py",
      "def f(c, a, b):\n    return (a  # first\n            if c  # then\n            else b)\n",
    ),
    ["a", "b"],
  );
  // Go's bare `return` returns the named results; a plain function has none.
  assert.deepEqual(
    await returnsOf("a.go", "func f(x int) (out int, err error) {\n    out = x\n    return\n}"),
    ["out", "err"],
  );
  assert.deepEqual(await returnsOf("a.go", "func f(x int) {\n    g(x)\n    return\n}"), []);

  // A getter's result follows the same rule.
  const getter = [
    "class Bag {",
    "  flag = false; left = 1; right = 2;",
    "  get choice() { return this.flag ? this.left : this.right; }",
    "  run() { return this.choice; }",
    "}",
  ].join("\n");
  const { edges } = await traceMarked(
    "a.ts",
    "up",
    getter.replace("return this.choice", "return this.§choice"),
  );
  assert.deepEqual(
    edges.map((e) => e.split(" ").at(-1)),
    ["this.left", "this.right"],
  );
});

void test("a pattern in a condition binds only what comes after it", async () => {
  for (const [path, condition] of [
    ["a.rs", "x > 0 && let Some(x) = z && x > 1"],
    ["a.blood", "x > 0 && z is .Some(x) && x > 1"],
  ] as const) {
    const code = [
      "fn f(x: u64) {",
      `    if ${condition} {`,
      "        foo(x)",
      "    } else {",
      "        bar(x)",
      "    }",
      "}",
    ].join("\n");
    const seen = async (marked: string): Promise<string[]> =>
      (
        await runStep(makeMemoryDeps({ [path]: code }), {
          path,
          line: code.slice(0, code.indexOf(marked.replace("§", ""))).split("\n").length,
          column: code
            .slice(0, code.indexOf(marked.replace("§", "")) + marked.indexOf("§"))
            .split("\n")
            .at(-1)!.length,
          direction: "down",
        })
      ).appearances.map((a) => `${a.line}:${a.col}`);
    const at = (text: string): number => code.split("\n")[1]!.indexOf(text);
    const inner = [`2:${at("Some(x)") + 5}`, `2:${at("x > 1")}`, "3:12"];
    assert.deepEqual(await seen("f(§x: u64"), ["1:5", `2:${at("x > 0")}`, "5:12"], path);
    assert.deepEqual(await seen("foo(§x)"), inner, path);
    assert.deepEqual(await seen("§x > 1"), inner, path);
  }
});

void test("a matched name belongs to its own arm or `if let`", async () => {
  const both = [
    ["a.rs", "Some(", "None"],
    ["a.blood", ".Some(", ".None"],
  ] as const;
  for (const [path, some, none] of both) {
    const arms = [
      "fn f(hit: u64) {",
      `    match a { ${some}§hit) if hit > 1 => g(hit), ${none} => h(hit) }`,
      `    match b { ${some}hit) => g(hit), ${none} => h() }`,
      "}",
    ].join("\n");
    assert.deepEqual(
      (await traceMarked(path, "down", arms)).seen,
      ["2 def", "2 derived", "2 arg"],
      path,
    );
    // The parameter of the same name is seen only where no arm rebinds it.
    const outer = arms.replace("§", "").replace("hit: u64", "§hit: u64");
    assert.deepEqual((await traceMarked(path, "down", outer)).seen, ["1 def", "2 arg"], path);
  }

  const ifLet = (condition: string): string =>
    [
      "fn f(§x: u64) {",
      `    if ${condition} {`,
      "        g(x)",
      "    } else {",
      "        h(x)",
      "    }",
      "}",
    ].join("\n");
  for (const [path, condition] of [
    ["a.rs", "let Some(x) = find(x)"],
    ["a.blood", "find(x) is .Some(x)"],
  ] as const) {
    assert.deepEqual(
      (await traceMarked(path, "down", ifLet(condition))).seen.map((s) => Number.parseInt(s, 10)),
      [1, 2, 5],
      path,
    );
    const inner = ifLet(condition).replace("§", "").replace("g(x)", "g(§x)");
    assert.deepEqual((await traceMarked(path, "down", inner)).seen, ["2 def", "3 arg"], path);
  }

  const struct =
    "fn f() {\n    match a { P { §y } => g(y), _ => 0 };\n    match b { P { y } => g(y), _ => 0 };\n}";
  assert.deepEqual((await traceMarked("a.rs", "down", struct)).seen, ["2 def", "2 arg"]);
});

void test("a result comes from the branches, not from what picks one", async () => {
  const up = async (path: string, code: string): Promise<string[]> =>
    (await traceMarked(path, "up", code)).edges;
  assert.deepEqual(
    await up(
      "a.rs",
      "fn f(c: bool, a: u64, b: u64) -> u64 {\n    if c { return a; } else { b } // done\n}\nfn m() {\n    let §got = f(true, 1, 2);\n}",
    ),
    ["return 2 a", "return 2 b"],
  );
  assert.deepEqual(
    await up(
      "a.blood",
      "fn f(c: u64, a: u64, b: u64) -> u64 {\n    match c { 1 => a, _ => { b } }\n}\nfn m() {\n    let §got = f(1, 2, 3)\n}",
    ),
    ["return 2 a", "return 2 b"],
  );
  assert.deepEqual(
    await up(
      "a.ts",
      "function f(c: boolean, a: string, b: string) {\n  return c ? a : b;\n}\nfunction m() {\n  const §got = f(true, '', '');\n}",
    ),
    ["return 2 a", "return 2 b"],
  );
  assert.deepEqual(
    await up(
      "a.py",
      "def f(c, a, b):\n    return a if c else b\ndef m():\n    §got = f(1, 2, 3)\n",
    ),
    ["return 2 a", "return 2 b"],
  );
  // Go returns only what it says it does, not the first name in the body.
  assert.deepEqual(
    await up(
      "a.go",
      "package p\nfunc f(a, b int) int {\n    log(a)\n    return b\n}\nfunc m() {\n    §got := f(1, 2)\n}",
    ),
    ["return 4 b"],
  );
  // A field of the receiver, whatever the receiver is called.
  assert.deepEqual(
    await up(
      "a.go",
      "package p\nfunc (s *S) Get() string { return s.token }\nfunc m(s *S) {\n    §got := s.Get()\n}",
    ),
    ["return 2 token", "alias 4 s"],
  );
});

void test("a comment after the last value doesn't hide it, and raw names trace", async () => {
  for (const path of ["a.rs", "a.blood"]) {
    const { seen, edges } = await traceMarked(
      path,
      "down",
      "fn f(§r#type: u64) -> u64 {\n    r#type // done\n}\nfn m() {\n    let got = f(1)" +
        (path === "a.rs" ? ";" : "") +
        "\n}",
    );
    assert.deepEqual(seen, ["1 def", "2 return"], path);
    assert.deepEqual(edges, ["return 5 got"], path);
  }
});

void test("each name takes its own part of a result, in every language", async () => {
  const samples: [string, string, number, number][] = [
    [
      "a.go",
      "package p\nfunc f(a, b int) (int, int) {\n\treturn a, b\n}\nfunc run() {\n\tx, y := f(1, 2)\n}",
      3,
      6,
    ],
    ["a.py", "def f(a, b):\n    return a, b\ndef run():\n    x, y = f(1, 2)", 2, 4],
    ["a.py", "def f(a, b):\n    return (a, b)\nasync def run():\n    [x, y] = await f(1, 2)", 2, 4],
    [
      "a.rs",
      "fn f(a: u8, b: u8) -> (u8, u8) {\n    (a, b)\n}\nfn run() {\n    let (x, y) = f(1, 2);\n}",
      2,
      5,
    ],
    [
      "a.rs",
      "fn f(a: u8, b: u8) -> R {\n    Ok((a, b))\n}\nfn run() {\n    let (x, y) = f(1, 2)?;\n}",
      2,
      5,
    ],
    [
      "a.rs",
      "fn f(a: u8, b: u8) -> P {\n    P { x: a, y: b }\n}\nfn run() {\n    let P { x, y } = f(1, 2);\n}",
      2,
      5,
    ],
    [
      "a.ts",
      "function f(a: number, b: number) {\n  return [a, b];\n}\nasync function run() {\n  const [x, y] = await f(1, 2);\n}",
      2,
      5,
    ],
    [
      "a.ts",
      "function f(a: number, b: number) {\n  return { k: b, x: a };\n}\nfunction run() {\n  const { x, k: y } = f(1, 2);\n}",
      2,
      5,
    ],
    [
      "a.blood",
      "fn f(a: u64, b: u64) -> (u64, u64) {\n    (a, b)\n}\nfn run() {\n    let (x, y) = f(1, 2)\n}",
      2,
      5,
    ],
  ];
  for (const [path, code, returnLine, callLine] of samples) {
    for (const [param, name] of [
      ["a", "x"],
      ["b", "y"],
    ] as const) {
      const down = code.replace(new RegExp(`(f\\(.*?)\\b${param}\\b`), `$1§${param}`);
      assert.deepEqual(
        (await traceMarked(path, "down", down)).edges,
        [`return ${callLine} ${name}`],
        down,
      );
      // Tracing up from a name in a Rust struct pattern isn't supported, whatever it takes.
      if (code.includes("let P {")) continue;
      const lines = code.split("\n");
      lines[callLine - 1] = lines[callLine - 1]!.replace(new RegExp(`\\b${name}\\b`), `§${name}`);
      const up = lines.join("\n");
      assert.deepEqual(
        (await traceMarked(path, "up", up)).edges,
        [`return ${returnLine} ${param}`],
        up,
      );
    }
  }
});

void test("a value assigned part by part reaches only its own name", async () => {
  await assertTraces("a.py", "def f(a, b):\n    x, y = a, b\n", [
    ["down", "§a, b)", ["alias 2 x"]],
    ["down", "a, §b)", ["alias 2 y"]],
    ["up", "§x, y", ["alias 2 a"]],
    ["up", "x, §y", ["alias 2 b"]],
  ]);
  await assertTraces(
    "a.py",
    "def g(a): return a\ndef h(b): return b\ndef f():\n    x, y = g(1), h(2)\n",
    [
      ["up", "x, §y", ["return 2 b"]],
      ["down", "h(§b)", ["return 4 y"]],
    ],
  );
  await assertTraces(
    "a.ts",
    "function f(a: number, b: number[], c: object) {\n  const [p, , q, ...r] = [a, 1, ...b];\n  const { x, ...o } = { ...c, x: a };\n}\n",
    [
      ["up", "[§p", ["alias 2 a"]],
      ["up", ", §q", ["element 2 b[]"]],
      ["down", "§c: object", ["alias 3 o"]],
      ["down", "§a: number", ["alias 2 p", "alias 3 x"]],
      ["up", "{ §x", ["alias 3 a"]],
    ],
  );
});

void test("an error comes from where errors are returned, and named results keep their place", async () => {
  await assertTraces(
    "a.go",
    [
      "package p",
      "func load(a int) (int, error) {",
      "\tif a > 0 {",
      "\t\treturn 0, fail",
      "\t}",
      "\treturn a, nil",
      "}",
      "func run() {",
      "\tv, err := load(1)",
      "}",
    ].join("\n"),
    [
      ["up", "§v, err", ["return 6 a"]],
      ["up", "v, §err", ["return 4 fail"]],
    ],
  );
  await assertTraces(
    "a.go",
    "package p\nfunc f() (left, right int) {\n\treturn\n}\nfunc run() {\n\tx, y := f()\n}",
    [
      ["up", "§x, y", ["return 2 left"]],
      ["up", "x, §y", ["return 2 right"]],
    ],
  );
});

void test("a trace that enters a call comes back to the part it left with", async () => {
  for (const code of [
    "def f(a, b):\n    return a, b\ndef run(q, r):\n    x, y = f(q, r)\n",
    // The second of two calls gives the second name.
    "def f(b):\n    return b\ndef run(q, r):\n    x, y = f(q), f(r)\n",
  ]) {
    const deps = makeMemoryDeps({ "a.py": code });
    const column = "def run(q, ".length;
    const into = allEdges(
      await runStep(deps, { path: "a.py", line: 3, column, direction: "down" }),
      "down",
    );
    assert.deepEqual(
      into.map((e) => e.targetSymbol),
      ["b"],
    );
    const back = allEdges(await runStep(deps, { ...into[0]!.cursor, direction: "down" }), "down");
    assert.deepEqual(
      back.map((e) => [e.targetLine, e.targetSymbol]),
      [[4, "y"]],
      code,
    );
  }
  // Two calls of one function in one assignment: each comes back to its own name.
  for (const [path, code] of [
    [
      "a.py",
      "def pair(a):\n    return 0, a\ndef run(c, x, y):\n    p, q = pair(x) if c else (pair(y), 0)\n",
    ],
    [
      "a.ts",
      "function pair(a: any) {\n  return [0, a];\n}\nfunction run(c: any, x: any, y: any) {\n  const [p, q] = c ? pair(x) : [pair(y), 0];\n}\n",
    ],
    // The two are named in the same column.
    [
      "a.py",
      "def pair(a):\n    return 0, a\ndef run(c, x, y):\n    p, q = (\n         pair(x) if c else\n        (pair(y), 0)\n    )\n",
    ],
  ] as const) {
    const deps = makeMemoryDeps({ [path]: code });
    const lines = code.split("\n");
    const line = lines.findIndex((l) => l.includes("run(")) + 1;
    for (const [arg, name] of [
      ["x", "q"],
      ["y", "p"],
    ] as const) {
      const column = lines[line - 1]!.search(new RegExp(`\\b${arg}\\b`));
      const into = allEdges(await runStep(deps, { path, line, column, direction: "down" }), "down");
      assert.equal(into.length, 1, `${path} ${arg}`);
      const back = allEdges(await runStep(deps, { ...into[0]!.cursor, direction: "down" }), "down");
      assert.deepEqual(
        back.map((e) => e.targetSymbol?.replace("[]", "")),
        [name],
        `${path} ${arg}`,
      );
    }
  }
});

void test("when the part isn't known, every name stays linked", async () => {
  const branch = await traceMarked(
    "a.ts",
    "up",
    "function f(c: boolean, a: number, items: number[]) {\n  const [x, §y] = c ? [1, a] : items;\n}\n",
  );
  assert.ok(branch.edges.includes("element 2 items[]"), branch.edges.join());
  // `other()` may return anything, and a branch that isn't taken apart hides its parts.
  await assertTraces(
    "a.ts",
    "function f(a: number[], c: boolean) {\n  return c ? [1, 2] : a;\n}\nfunction run() {\n  const [x, y] = f([], true);\n}",
    [["down", "§a: number[]", ["return 5 x", "return 5 y"]]],
  );
  await assertTraces(
    "a.ts",
    "function f(a: number[], b: number) {\n  return [...a, b];\n}\nfunction run() {\n  const [x, y] = f([], 1);\n}",
    [
      ["down", ", §b: number", ["return 5 x", "return 5 y"]],
      ["up", "[x, §y", ["return 2 a", "return 2 b"]],
    ],
  );
});

void test("a spread may be empty, so what follows it can come that much earlier", async () => {
  await assertTraces(
    "a.ts",
    "function f(more: number[], a: number, b: number) {\n  const [x, y] = [...more, a, b];\n}",
    [
      ["down", "§a: number", ["alias 2 x", "alias 2 y"]],
      ["down", "§b: number", ["alias 2 y"]],
      ["up", "[§x", ["element 2 more[]", "alias 2 a"]],
      ["up", ", §y", ["element 2 more[]", "alias 2 a", "alias 2 b"]],
    ],
  );
  // An empty slot after it still counts.
  await assertTraces(
    "a.ts",
    "function f(more: number[], b: number) {\n  const [x, y] = [...more, , b];\n}",
    [["down", "§b: number", ["alias 2 y"]]],
  );
  await assertTraces("a.py", "def f(a, b, c):\n    x, *more, y = a, b, c\n", [
    ["up", "§x, *", ["alias 2 a"]],
    ["up", "more, §y", ["alias 2 b", "alias 2 c"]],
    ["down", "f(§a", ["alias 2 x"]],
    ["down", "f(a, §b", ["element 2 more[]", "alias 2 y"]],
  ]);
});

void test("the items of a rest pattern lead back to where they were added", async () => {
  for (const [path, code, line, column] of [
    [
      "a.ts",
      "function f(a: number) {\n  const items: number[] = [];\n  items.push(a);\n  const [head, ...tail] = [...items];\n}",
      4,
      18,
    ],
    ["a.py", "def f(a):\n    items = []\n    items.append(a)\n    head, *tail = [*items]\n", 4, 11],
  ] as const) {
    const deps = makeMemoryDeps({ [path]: code });
    const from = { path, line, column, elementCarrier: true };
    const items = allEdges(await runStep(deps, { ...from, direction: "up" }), "up");
    assert.deepEqual(
      items.map((e) => e.targetSymbol),
      ["items[]"],
      path,
    );
    const added = allEdges(await runStep(deps, { ...items[0]!.cursor, direction: "up" }), "up");
    assert.ok(
      added.some((e) => e.targetLine === 3 && e.targetSymbol === "a"),
      path,
    );
  }
  // An item that is written out is one of them too.
  const written = makeMemoryDeps({ "a.py": "def f(a, b):\n    head, *tail = a, b\n" });
  const from = { path: "a.py", line: 2, column: 11, elementCarrier: true };
  assert.deepEqual(
    allEdges(await runStep(written, { ...from, direction: "up" }), "up").map(
      (e) => `${e.kind} ${e.targetSymbol}`,
    ),
    ["element b"],
  );
});

void test("a struct's base gives the fields that aren't written out", async () => {
  for (const [path, end] of [
    ["a.blood", ""],
    ["a.rs", ";"],
  ] as const) {
    await assertTraces(
      path,
      `struct P { x: u64, y: u64 }\nfn f(base: P, a: u64) {\n    let P { x, y } = P { x: a, ..base }${end}\n}\n`,
      [
        ["down", "§base: P", ["alias 3 y"]],
        ["down", "§a: u64)", ["alias 3 x"]],
      ],
    );
  }
  await assertTraces(
    "a.blood",
    "struct P { x: u64, y: u64 }\nfn f(base: P, a: u64) {\n    let P { x, y } = P { x: a, ..base }\n}\n",
    [["up", ", §y } =", ["alias 3 base"]]],
  );
});

void test("a key is the same key however it is spelled", async () => {
  await assertTraces(
    "a.ts",
    'function f(a: number, b: number, c: number) {\n  const { x, 16: y, z } = { "\\u0078": a, 0x10: b, [k()]: c };\n}',
    [
      ["down", "§a: number", ["alias 2 x"]],
      ["down", "§b: number", ["alias 2 y"]],
      // What `k()` gives isn't known.
      ["down", "§c: number", ["alias 2 x", "alias 2 y", "alias 2 z"]],
    ],
  );
  // `r#x` is `x` as a raw name, but not in quotes.
  await assertTraces(
    "a.ts",
    'function f(a: number, b: number) {\n  const { x, ...rest } = { "r#x": a, x: b };\n}',
    [
      ["down", "§a: number", ["alias 2 rest"]],
      ["down", "§b: number", ["alias 2 x"]],
    ],
  );
  await assertTraces(
    "a.rs",
    "struct P { x: u64, y: u64 }\nfn f(a: u64, b: u64) {\n    let P { x, y } = P { r#x: a, y: b };\n}",
    [["down", "§a: u64, b", ["alias 3 x"]]],
  );
});

void test("an argument reaches the parameter that takes it, and back, in every language", async () => {
  // `§` marks the argument in one trace and the parameter in the other.
  const samples: [string, string, string, string][] = [
    // A parameter without a name takes an argument too.
    ["a.rs", "fn f(_: u8, b: u8) {}\nfn run(x: u8) {\n    f(1, x);\n}", "f(1, §x)", "§b: u8"],
    [
      "a.go",
      "package p\nfunc f(_ int, b int) {}\nfunc run(x int) {\n\tf(1, x)\n}",
      "f(1, §x)",
      "§b int",
    ],
    // By name.
    [
      "a.cs",
      "class A {\n  void f(int a, int b) {}\n  void run(int x) { f(b: x, a: 1); }\n}",
      "b: §x",
      "int §b",
    ],
    [
      "a.php",
      "<?php\nfunction f($a, $b) {}\nfunction run($x) { f(b: $x, a: 1); }",
      "b: $§x",
      "$a, $§b",
    ],
    ["a.py", "def f(a, *, b): pass\ndef run(x):\n    f(1, b=x)\n", "b=§x", "*, §b"],
    ["a.rb", "def f(a, b:)\n  b\nend\ndef run(x)\n  f(1, b: x)\nend\n", "b: §x", "a, §b:"],
  ];
  for (const [path, code, arg, param] of samples) {
    const at = (marked: string): string => code.replace(marked.replace("§", ""), marked);
    const down = (await traceMarked(path, "down", at(arg))).edges;
    assert.deepEqual(
      down.map((e) => e.replace(/^call \d+ \$?/, "")),
      ["b"],
      `${path} down`,
    );
    const up = (await traceMarked(path, "up", at(param))).edges;
    assert.deepEqual(
      up.map((e) => e.replace(/^caller \d+ \$?/, "")),
      ["x"],
      `${path} up`,
    );
  }
});

void test("a field stays followed through a named argument", async () => {
  const deps = makeMemoryDeps({
    "a.py": "def f(p):\n    print(p.id)\ndef run(obj):\n    print(obj.id)\n    f(p=obj)\n",
  });
  const symbols = async (line: number, direction: "up" | "down"): Promise<string[]> =>
    allEdges(
      await runStep(deps, {
        path: "a.py",
        line,
        column: 6 + (line > 2 ? 2 : 0),
        memberName: "id",
        direction,
      }),
      direction,
    ).map((e) => e.targetSymbol);
  assert.deepEqual(await symbols(3, "down"), ["p.id"]);
  assert.deepEqual(await symbols(1, "up"), ["obj.id"]);
});

void test("one entry of `**named` comes from the argument of that name", async () => {
  const deps = makeMemoryDeps({
    "a.py": "def f(**named): pass\ndef run(x, y):\n    f(k=x, other=y)\n",
  });
  const from = { path: "a.py", line: 1, column: "def f(**".length };
  const up = async (memberName?: string): Promise<string[]> =>
    allEdges(
      await runStep(deps, { ...from, ...(memberName ? { memberName } : {}), direction: "up" }),
      "up",
    ).map((e) => e.targetSymbol);
  assert.deepEqual(await up("k"), ["x"]);
  assert.deepEqual(await up(), ["x", "y"]);
});

void test("a closure's unnamed parameter keeps its place", async () => {
  const deps = makeMemoryDeps({
    "a.rs":
      "fn run(first: u8) {\n    let items = vec![first];\n    items.iter().reduce(|_, x| show(x));\n}",
  });
  const from = { path: "a.rs", line: 2, column: 8, elementCarrier: true };
  assert.deepEqual(
    allEdges(await runStep(deps, { ...from, direction: "down" }), "down").map(
      (e) => e.targetSymbol,
    ),
    ["x"],
  );
});

void test("a rest parameter takes every argument from its place on", async () => {
  await assertTraces(
    "a.py",
    "def f(a, *rest, **named): pass\ndef run(x, y, z, k):\n    f(x, y, z, k=k)\n",
    [
      ["down", "run(§x", ["call 1 a"]],
      ["down", "x, §y, z, k):", ["call 1 rest[]"]],
      ["down", "y, §z, k):", ["call 1 rest[]"]],
      ["down", "z, §k):", ["call 1 named.k"]],
      ["up", "f(§a", ["caller 3 x"]],
      ["up", "*§rest", ["caller 3 y", "caller 3 z"]],
      ["up", "**§named", ["caller 3 k"]],
    ],
  );
  await assertTraces(
    "a.ts",
    "function f(a: any, ...rest: any[]) {}\nfunction run(x: any, y: any, z: any) {\n  f(x, y, z);\n}",
    [
      ["down", "§z: any)", ["call 1 rest[]"]],
      ["up", "...§rest", ["caller 3 y", "caller 3 z"]],
    ],
  );
  await assertTraces(
    "A.java",
    "class A {\n  void f(int a, int... rest) {}\n  void run(int x, int y) { f(1, x, y); }\n}",
    [
      ["down", "int §y)", ["call 2 rest[]"]],
      ["up", "... §rest", ["caller 3 x", "caller 3 y"]],
    ],
  );
});

void test("a list written out in a spread passes its items one by one", async () => {
  const py = "def f(a, b): pass\ndef run(x, y):\n    f(*(x, y))\n";
  await assertTraces("a.py", py, [
    ["down", "run(§x", ["call 1 a"]],
    ["down", "x, §y):", ["call 1 b"]],
    ["up", "f(§a", ["caller 3 x"]],
    ["up", "a, §b", ["caller 3 y"]],
  ]);
  await assertTraces(
    "a.ts",
    "function f(a: any, b: any) {}\nfunction run(x: any, y: any) {\n  f(...([x, y] as const));\n}",
    [
      ["down", "§y: any) {", ["call 1 b"]],
      ["up", "§b: any", ["caller 3 y"]],
    ],
  );
  await assertTraces(
    "a.ts",
    "function f(a: any, b: any) {}\nfunction run(x: any, y: any) {\n  f(.../* two */ [x, y]);\n}",
    [["up", "§b: any", ["caller 3 y"]]],
  );
  // An empty slot takes a place.
  await assertTraces(
    "a.ts",
    "function f(a: any, b: any, c: any, d: any) {}\nfunction run(x: any, y: any) {\n  f(...[...[x, 1], , y]);\n}",
    [
      ["down", "§y: any) {", ["call 1 d"]],
      ["up", "f(§a", ["caller 3 x"]],
      ["up", "§c: any", []],
      ["up", "§d: any", ["caller 3 y"]],
    ],
  );
});

void test("only a parameter that surely takes the argument is an exact match", async () => {
  const deps = makeMemoryDeps({
    "a.py":
      "def f(a, b, c): pass\ndef run(x, items, y):\n    f(x, *items, y)\ndef all(items):\n    f(*items)\n",
  });
  const from = async (
    line: number,
    column: number,
    direction: RabbitHoleDirection,
  ): Promise<string[]> =>
    allEdges(await runStep(deps, { path: "a.py", line, column, direction }), direction).map(
      (e) => `${e.targetSymbol} ${e.confidence}`,
    );
  assert.deepEqual(await from(2, 8, "down"), ["a exact"]);
  assert.deepEqual(await from(2, 18, "down"), ["b heuristic", "c heuristic"]);
  assert.deepEqual(await from(4, 8, "down"), ["a exact", "b exact", "c exact"]);
  assert.deepEqual(await from(1, 12, "up"), ["items[] heuristic", "y heuristic", "items[] exact"]);
  // The first one may go to `a`, unless nothing follows the spread.
  const rest = async (call: string): Promise<string[]> =>
    allEdges(
      await runStep(
        makeMemoryDeps({
          "a.py": `def f(a, *rest): pass\ndef run(items, y):\n    ${call}\n`,
        }),
        { path: "a.py", line: 1, column: 10, direction: "up" },
      ),
      "up",
    ).map((e) => `${e.targetSymbol} ${e.confidence}`);
  assert.deepEqual(await rest("f(*items, y)"), ["items heuristic", "y heuristic"]);
  assert.deepEqual(await rest("f(*items)"), ["items exact"]);
  assert.deepEqual(await rest("f(1, *items, y)"), ["items exact", "y exact"]);
});

void test("a rest inside of a list pattern takes no more arguments", async () => {
  await assertTraces(
    "a.ts",
    "function f([first, ...tail]: number[], limit: number) {}\nfunction run(values: number[], n: number) {\n  f(values, n);\n}",
    [
      ["down", "§values: number[]", ["call 1 first"]],
      ["down", "§n: number) {\n", ["call 1 limit"]],
      ["up", "[§first", ["caller 3 values"]],
      ["up", "§limit", ["caller 3 n"]],
    ],
  );
});

void test("Python's names before `/` stay free for `**named`", async () => {
  await assertTraces(
    "a.py",
    "def f(name, /, **options): pass\ndef run(x, y):\n    f(x, name=y)\n",
    [
      ["down", "x, §y):", ["call 1 options.name"]],
      ["up", "f(§name", ["caller 3 x"]],
      ["up", "**§options", ["caller 3 y"]],
    ],
  );
  await assertTraces(
    "a.py",
    "class C:\n    def f(self, /, **options): pass\ndef run(obj: C, y):\n    obj.f(self=y)\n",
    [
      ["down", "C, §y):", ["call 2 options.self"]],
      ["up", "**§options", ["caller 4 y"]],
    ],
  );
});

void test("Ruby's parameters after `*rest` take the last arguments", async () => {
  await assertTraces(
    "a.rb",
    "def f(*rest, last, &blk)\nend\ndef run(x, y, z, b)\n  f(x, y, z, &b)\nend\n",
    [
      ["down", "run(§x", ["call 1 rest[]"]],
      ["down", "y, §z, b)", ["call 1 last"]],
      ["down", "z, §b)", ["call 1 blk"]],
      ["up", "*§rest", ["caller 4 x", "caller 4 y"]],
      ["up", "§last", ["caller 4 z"]],
      ["up", "&§blk", ["caller 4 b"]],
    ],
  );
  // How many arguments a spread passes isn't known.
  const deps = makeMemoryDeps({
    "a.rb": "def f(*rest, last)\nend\ndef run(x, y)\n  f(*x, y)\nend\n",
  });
  const down = await runStep(deps, { path: "a.rb", line: 3, column: 11, direction: "down" });
  const up = await runStep(deps, { path: "a.rb", line: 1, column: 13, direction: "up" });
  assert.deepEqual(
    allEdges(up, "up").map((e) => `${e.targetSymbol} ${e.confidence}`),
    ["x[] heuristic", "y heuristic"],
  );
  assert.deepEqual(
    allEdges(down, "down").map((e) => e.targetSymbol),
    ["rest[]", "last"],
  );
});

void test("a field of what `**named` holds goes by the parameter's name", async () => {
  const deps = makeMemoryDeps({
    "a.py":
      "def f(user, other): pass\ndef run(x):\n    f(**x)\ndef g(**named):\n    print(named.k)\ndef h(o):\n    g(k=o)\n    f(user=o, other=1)\n",
  });
  const from = async (
    line: number,
    column: number,
    memberName: string | undefined,
    direction: RabbitHoleDirection,
  ): Promise<string[]> =>
    allEdges(
      await runStep(deps, {
        path: "a.py",
        line,
        column,
        ...(memberName ? { memberName } : {}),
        direction,
      }),
      direction,
    ).map((e) => e.targetSymbol);
  assert.deepEqual(await from(2, 8, "user", "down"), ["user"]);
  assert.deepEqual(await from(1, 6, undefined, "up"), ["x.user", "o"]);
  // The argument's name isn't the field's, even if they are spelled the same.
  assert.deepEqual(await from(1, 6, "user", "up"), ["x.user", "o.user"]);
  assert.deepEqual(await from(4, 8, "k", "up"), ["o"]);
});

void test("an argument that another may stand in for is no exact match", async () => {
  const deps = makeMemoryDeps({
    "a.py": [
      "def f(a, b): pass",
      "def run(*args, **kwargs):",
      "    f(*args, **kwargs)",
      "def g(a, b): pass",
      "def two(x, one, other):",
      "    g(x, **one, **other)",
      "def h(**named): pass",
      "def three(one, other):",
      "    h(**one, **other)",
    ].join("\n"),
  });
  const from = async (
    line: number,
    column: number,
    direction: RabbitHoleDirection,
    memberName?: string,
  ): Promise<string[]> =>
    allEdges(
      await runStep(deps, {
        path: "a.py",
        line,
        column,
        direction,
        ...(memberName ? { memberName } : {}),
      }),
      direction,
    ).map((e) => `${e.targetSymbol} ${e.confidence}`);
  assert.deepEqual(await from(1, 6, "up"), ["args[] heuristic", "kwargs.a heuristic"]);
  assert.deepEqual(await from(1, 9, "up"), ["args[] heuristic", "kwargs.b heuristic"]);
  assert.deepEqual(await from(2, 9, "down"), ["a heuristic", "b heuristic"]);
  assert.deepEqual(await from(2, 17, "down"), ["a heuristic", "b heuristic"]);
  assert.deepEqual(await from(4, 6, "up"), ["x exact"]);
  assert.deepEqual(await from(4, 9, "up"), ["one.b heuristic", "other.b heuristic"]);
  assert.deepEqual(await from(5, 11, "down", "b"), ["b heuristic"]);
  // Both ways agree on one entry, and on all of them.
  assert.deepEqual(await from(7, 8, "up", "k"), ["one.k heuristic", "other.k heuristic"]);
  assert.deepEqual(await from(8, 10, "down", "k"), ["named.k heuristic"]);
  assert.deepEqual(await from(7, 8, "up"), ["one exact", "other exact"]);
});

void test("`**named` holds no entry that a parameter takes by name", async () => {
  const deps = makeMemoryDeps({
    "a.py": "def f(a, **extra): pass\ndef run(data):\n    f(**data)\n",
  });
  const from = async (
    line: number,
    column: number,
    memberName: string,
    direction: RabbitHoleDirection,
  ): Promise<string[]> =>
    allEdges(
      await runStep(deps, { path: "a.py", line, column, memberName, direction }),
      direction,
    ).map((e) => e.targetSymbol);
  assert.deepEqual(await from(2, 8, "a", "down"), ["a"]);
  assert.deepEqual(await from(2, 8, "other", "down"), ["extra.other"]);
  assert.deepEqual(await from(1, 11, "a", "up"), []);
  assert.deepEqual(await from(1, 11, "other", "up"), ["data.other"]);
});

void test("a spread after a named argument starts at the first place", async () => {
  await assertTraces("a.py", "def f(a, b, c): pass\ndef run(x, y, z):\n    f(c=z, *(x, y))\n", [
    ["down", "run(§x", ["call 1 a"]],
    ["down", "x, §y, z)", ["call 1 b"]],
    ["up", "f(§a", ["caller 3 x"]],
    ["up", "a, §b", ["caller 3 y"]],
    ["up", "b, §c", ["caller 3 z"]],
  ]);
  // A named argument in its own place counts.
  await assertTraces(
    "a.cs",
    "class A {\n  void f(int a, int b) {}\n  void run(int x) { f(a: 1, x); }\n}",
    [["up", "int a, int §b", ["caller 3 x"]]],
  );
});

void test("entries written out in a spread go by their names", async () => {
  await assertTraces("a.py", 'def f(a, b): pass\ndef run(x, y):\n    f(**{"b": x, "a": y})\n', [
    ["down", "run(§x", ["call 1 b"]],
    ["up", "f(§a", ["caller 3 y"]],
    ["up", "a, §b", ["caller 3 x"]],
  ]);
  // A later entry replaces an earlier one, also one out of a spread.
  await assertTraces("a.py", 'def f(a, b): pass\ndef run(d, y):\n    f(**{**d, "b": y})\n', [
    ["down", "run(§d", ["call 1 a"]],
    ["down", "d, §y", ["call 1 b"]],
    ["up", "f(§a", ["caller 3 d.a"]],
    ["up", "a, §b", ["caller 3 y"]],
  ]);
  await assertTraces("a.py", 'def f(a, b): pass\ndef run(d, y):\n    f(**{"b": y, **d})\n', [
    ["up", "a, §b", ["caller 3 y", "caller 3 d.b"]],
  ]);
  await assertTraces(
    "a.py",
    'def f(a, b): pass\ndef run(x, y):\n    f(**{**{"a": x, "b": x}, "b": y})\n',
    [
      ["up", "f(§a", ["caller 3 x"]],
      ["up", "a, §b", ["caller 3 y"]],
    ],
  );
  await assertTraces(
    "a.py",
    'def f(a, b): pass\ndef run(d, x):\n    f(**{**d, "b": 1, **{"b": x}})\n',
    [
      ["down", "run(§d", ["call 1 a"]],
      ["up", "a, §b", ["caller 3 x"]],
    ],
  );
  // A key in a variable may be any.
  const deps = makeMemoryDeps({
    "a.py": "def f(a=0, k=0): pass\ndef run(k, x):\n    f(**{k: x})\n",
  });
  const down = await runStep(deps, { path: "a.py", line: 2, column: 11, direction: "down" });
  const up = await runStep(deps, { path: "a.py", line: 1, column: 6, direction: "up" });
  assert.deepEqual(
    [...allEdges(down, "down"), ...allEdges(up, "up")].map(
      (e) => `${e.targetSymbol} ${e.confidence}`,
    ),
    ["a heuristic", "k heuristic", "x heuristic"],
  );
  const field = await runStep(deps, {
    path: "a.py",
    line: 2,
    column: 11,
    memberName: "id",
    direction: "down",
  });
  assert.deepEqual(
    allEdges(field, "down").map((e) => e.cursor.memberName),
    ["id", "id"],
  );
  // `*` passes the keys, not what they hold.
  await assertTraces("a.py", 'def f(a, k): pass\ndef run(x):\n    f(*{"k": x})\n', [
    ["up", "a, §k", ['caller 3 *{"k": x}[]']],
  ]);
});

void test("a block and `**named` don't take each other's arguments", async () => {
  await assertTraces("a.rb", "def f(**opts, &blk)\nend\ndef run(data)\n  f(**data)\nend\n", [
    ["down", "run(§data", ["call 1 opts"]],
    ["up", "&§blk", []],
  ]);
  await assertTraces("a.rb", "def f(**opts)\nend\ndef run(b)\n  f(&b)\nend\n", [
    ["up", "**§opts", []],
  ]);
});

void test("Ruby passes by name only to a parameter declared so", async () => {
  await assertTraces(
    "a.rb",
    "def f(a, b: 0, **kw)\nend\ndef run(x, y, z)\n  f(x, a: y, b: z)\nend\n",
    [
      ["down", "run(§x", ["call 1 a"]],
      ["down", "x, §y, z)", ["call 1 kw.a"]],
      ["down", "y, §z)", ["call 1 b"]],
      ["up", "f(§a", ["caller 4 x"]],
      ["up", "a, §b: 0", ["caller 4 z"]],
      ["up", "**§kw", ["caller 4 y"]],
    ],
  );
  // A later `**d` may replace what is passed before it, but not after.
  const ruby = "def f(b: 0, **kw)\nend\ndef run(x, d)\n  f(CALL)\nend\n";
  await assertTraces("a.rb", ruby.replace("CALL", "b: x, **d"), [
    ["up", "§b: 0", ["caller 4 x", "caller 4 d.b"]],
    ["down", "x, §d", ["call 1 b", "call 1 kw"]],
  ]);
  await assertTraces("a.rb", ruby.replace("CALL", "**d, b: x"), [
    ["up", "§b: 0", ["caller 4 x"]],
    ["down", "x, §d", ["call 1 kw"]],
  ]);
  const passedToB = async (call: string): Promise<string[]> => {
    const deps = makeMemoryDeps({ "a.rb": ruby.replace("CALL", call) });
    const step = { path: "a.rb", line: 1, column: 6, direction: "up" } as const;
    return allEdges(await runStep(deps, step), "up").map((e) => e.confidence);
  };
  assert.deepEqual(await passedToB("b: x, **d"), ["heuristic", "heuristic"]);
  assert.deepEqual(await passedToB("**d, b: x"), ["exact"]);
  // `a:` is short for `a: a`.
  await assertTraces("a.rb", "def f(a: 0, b: 0, **kw)\nend\ndef run(a, b)\n  f(a:, b:)\nend\n", [
    ["up", "f(§a: 0", ["caller 4 a"]],
    ["up", "0, §b: 0", ["caller 4 b"]],
  ]);
  // The key `"b"` isn't `b:`, so it is as unsure as any that can't be read.
  const deps = makeMemoryDeps({
    "a.rb": 'def f(b: 0, **kw)\nend\ndef run(y)\n  f(**{"b" => y})\n  f(**{b: y})\nend\n',
  });
  const up = await runStep(deps, { path: "a.rb", line: 1, column: 6, direction: "up" });
  assert.deepEqual(
    allEdges(up, "up").map((e) => `${e.targetLine} ${e.targetSymbol} ${e.confidence}`),
    ["4 y heuristic", "5 y exact"],
  );
});

void test("a receiver before `/` takes no argument by name", async () => {
  await assertTraces(
    "a.py",
    "class C:\n    def f(self, /, **options): pass\ndef run(o, x):\n    C.f(o, self=x)\n",
    [
      ["down", "o, §x):", ["call 2 options.self"]],
      ["up", "**§options", ["caller 4 x"]],
    ],
  );
});

void test("what the worker couldn't answer is asked for again", async () => {
  const scope = createDisposerScope();
  try {
    const flowCache = createRabbitHoleFlowCache(scope);
    const code =
      "function pair(a: any, b: any) {\n  return b;\n}\nfunction run(x: any, y: any) {\n  return pair(x, y);\n}";
    for (const mode of ["parameters", "callsites"] as const) {
      const base = makeMemoryDeps({ "a.ts": code }, [], {
        blobMap: { "a.ts": "a".repeat(40) },
        flowCache,
      });
      let isDown = true;
      const deps: RabbitHoleDeps = {
        ...base,
        flowFor: (commit, path, query) =>
          isDown && query.mode === mode
            ? Promise.reject(new OutlineUnavailableError("down"))
            : base.flowFor(commit, path, query),
      };
      const step = async (): Promise<[string[], boolean]> => {
        const direction = mode === "parameters" ? "down" : "up";
        const payload = await runStep(deps, {
          path: "a.ts",
          line: mode === "parameters" ? 4 : 1,
          column: mode === "parameters" ? 21 : 22,
          direction,
        });
        return [allEdges(payload, direction).map((e) => e.targetSymbol), payload.complete];
      };
      assert.deepEqual(await step(), [mode === "parameters" ? ["pair"] : [], false]);
      isDown = false;
      assert.deepEqual(await step(), [[mode === "parameters" ? "b" : "y"], true]);
    }
  } finally {
    scope.dispose();
  }
});

void test("a spread argument may fill any parameter that nothing else does", async () => {
  await assertTraces(
    "a.ts",
    "function f(a: any, b: any, c: any) {}\nfunction run(x: any, items: any[], y: any) {\n  f(x, ...items, y);\n}",
    [
      ["down", "§x: any", ["call 1 a"]],
      ["down", "§items: any[]", ["call 1 b", "call 1 c"]],
      ["down", "§y: any)", ["call 1 b", "call 1 c"]],
      ["up", "f(§a", ["caller 3 x"]],
      ["up", "§c: any)", ["caller 3 items[]", "caller 3 y"]],
    ],
  );
  await assertTraces(
    "a.py",
    "def f(a, b, c): pass\ndef run(x, y, more):\n    f(x, c=y, **more)\n",
    [
      ["down", "y, §more", ["call 1 b"]],
      ["up", "f(§a", ["caller 3 x"]],
      ["up", "a, §b", ["caller 3 more.b"]],
      ["up", "b, §c", ["caller 3 y"]],
    ],
  );
  // A list with a spread in it is one argument.
  await assertTraces("a.py", "def f(a, b): pass\ndef run(items, y):\n    f([*items], y)\n", [
    ["down", "run(§items", ["call 1 a[]"]],
    ["down", "items, §y):", ["call 1 b"]],
    ["up", "a, §b", ["caller 3 y"]],
  ]);
  await assertTraces(
    "a.php",
    "<?php\nfunction f($a, $b) {}\nfunction run($items) { f(...$items); }",
    [["up", "$a, $§b", ["caller 3 $items[]"]]],
  );
  // The items of a list that is passed on stay its items.
  await assertTraces(
    "a.go",
    "package p\nfunc f(a int, rest ...int) {}\nfunc run(items []int) {\n\tf(1, items...)\n}",
    [["up", "§rest ...", ["caller 4 items"]]],
  );
});

void test("items on lines of their own each have a place, with or without commas", async () => {
  await assertTraces(
    "a.blood",
    "fn f(a: u64, b: u64, c: u64) {\n    let (x, y, z) = (\n        a,\n        b\n        c\n    )\n}",
    [
      ["down", "§c: u64", ["alias 2 z"]],
      ["up", "x, §y", ["alias 4 b"]],
      ["up", "y, §z", ["alias 5 c"]],
    ],
  );
  await assertTraces("a.blood", "fn f(a: u64, b: u64) {\n    let (x\n         y) = (a, b)\n}", [
    ["down", "§a: u64", ["alias 2 x"]],
    ["down", "§b: u64", ["alias 3 y"]],
  ]);
  await assertTraces(
    "a.blood",
    "fn f(a: u64, b: u64, c: u64) -> (u64, u64, u64) {\n    (\n        a,\n        b\n        c\n    )\n}\nfn run() {\n    let (x, y, z) = f(1, 2, 3)\n}",
    [
      ["down", "§c: u64", ["return 9 z"]],
      ["up", "x, §y", ["return 4 b"]],
    ],
  );
});

void test("an attribute on an item takes no place of its own", async () => {
  await assertTraces(
    "a.rs",
    "fn f(a: i32, b: i32) {\n    let (x, y) = (#[allow(unused)] a, b);\n}",
    [
      ["down", "§a: i32", ["alias 2 x"]],
      ["down", "§b: i32", ["alias 2 y"]],
      ["up", "x, §y", ["alias 2 b"]],
    ],
  );
  await assertTraces(
    "a.rs",
    "fn f(a: i32, b: i32) -> (i32, i32) {\n    (#[allow(unused)] a, b)\n}\nfn run() {\n    let (x, y) = f(1, 2);\n}",
    [
      ["down", "§b: i32", ["return 5 y"]],
      ["up", "x, §y", ["return 2 b"]],
    ],
  );
  // Without the feature, `a` comes first.
  await assertTraces(
    "a.rs",
    'fn f(a: i32, b: i32) {\n    let (x, y, ..) = (#[cfg(feature = "extra")] 0, a, b);\n}',
    [
      ["down", "§a: i32", ["alias 2 x", "alias 2 y"]],
      ["down", "§b: i32", ["alias 2 x", "alias 2 y"]],
    ],
  );
  await assertTraces(
    "a.rs",
    "fn f(a: i32, b: i32) -> (i32, i32) {\n    (#[cfg(any())] 0, a, b)\n}\nfn run() {\n    let (x, y) = f(1, 2);\n}",
    [["down", "§b: i32", ["return 5 x", "return 5 y"]]],
  );
});

void test("a line continued with a backslash holds no value", async () => {
  await assertTraces("a.py", "def f(a, b):\n    x, y = a, \\\n        b\n", [
    ["down", "f(a, §b", ["alias 2 y"]],
    ["up", "x, §y", ["alias 3 b"]],
  ]);
  await assertTraces("a.py", "def f(a, b):\n    x, \\\n        y = a, b\n", [
    ["down", "f(a, §b", ["alias 3 y"]],
    ["up", "§y =", ["alias 3 b"]],
  ]);
  await assertTraces(
    "a.py",
    "def f(a, b):\n    return a, \\\n        b\ndef run():\n    x, y = f(1, 2)\n",
    [
      ["down", "f(a, §b", ["return 5 y"]],
      ["up", "x, §y", ["return 3 b"]],
    ],
  );
  await assertTraces(
    "a.py",
    "def f(c, a, b):\n    return a if c \\\n        else b\ndef run():\n    x = f(1, 2, 3)\n",
    [["up", "§x =", ["return 2 a", "return 3 b"]]],
  );
  // Nor is it an argument or a parameter.
  const deps = makeMemoryDeps({
    "a.py": "def g(a, \\\n      b):\n    print(b)\ndef run(x, y):\n    g(x, \\\n      y)\n",
  });
  const at = { path: "a.py", line: 4, column: "def run(x, ".length };
  assert.deepEqual(
    allEdges(await runStep(deps, { ...at, direction: "down" }), "down").map((e) => e.targetSymbol),
    ["b"],
  );
});

void test("Collection, iterator, & higher-order callback element flow across TS, Python, Go, and Rust", async () => {
  const files: Record<string, string> = {
    "src/collections.ts": [
      "function render(row: string) {",
      "  console.log(row);",
      "}",
      "function transform(row: string) {",
      "  return row.trim();",
      "}",
      "function processBatch(batch: string[]) {",
      "  batch.map((row) => render(row));",
      "  const mapped = batch.map((r) => {",
      "    return r;",
      "  });",
      "  return mapped;",
      "}",
      "export function runTs(secret: string, key: string) {",
      "  const items: string[] = [];",
      "  items.push(secret);",
      "  for (const item of items) {",
      "    console.info(item);",
      "  }",
      "  const [first] = items;",
      "  const second = items[1];",
      "  const bucket = new Map<string, string>();",
      "  bucket.set(key, secret);",
      "  const picked = bucket.get(key);",
      "  processBatch(items);",
      "  return [first, second, picked];",
      "}",
    ].join("\n"),
    "src/col.py": [
      "def run_py(secret):",
      "    items = []",
      "    items.append(secret)",
      "    for item in items:",
      "        print(item)",
      "    for idx, val in enumerate(items):",
      "        print(val)",
    ].join("\n"),
    "src/col.go": [
      "package main",
      "func runGo(secret string) {",
      "  var items []string",
      "  items = append(items, secret)",
      "  for _, item := range items {",
      "    println(item)",
      "  }",
      "}",
    ].join("\n"),
    "src/col.rs": [
      "fn render_rs(item: &String) {}",
      "fn run_rs(secret: String) {",
      "    let items = vec![secret];",
      "    items.iter().map(|row| render_rs(row));",
      "    for elem in &items {",
      '        println!("{}", elem);',
      "    }",
      "}",
    ].join("\n"),
  };
  const deps = makeMemoryDeps(files);

  // 1. TS: `secret` -> `items.push(secret)` -> `items[]` -> `for (const item of items)` -> `item`
  const tsSecret = await runStep(deps, {
    path: "src/collections.ts",
    line: 14,
    column: 22,
    direction: "down",
  });
  const pushEdge = allEdges(tsSecret, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "items[]",
  );
  assert.ok(pushEdge, "expected `element` edge from secret to items[]");
  assert.equal(pushEdge.cursor.elementCarrier, true);

  const itemsCarrier = await runStep(deps, { ...pushEdge.cursor, direction: "down" });
  assert.equal(itemsCarrier.binding.elementCarrier, true);
  assert.equal(itemsCarrier.binding.displayName, "items[]");
  assert.equal(itemsCarrier.scopeKey, pushEdge.destinationKey);

  // `items[]` has `write` appearance on `items.push(secret)` with `up` edge to `secret`!
  const pushWriteApp = itemsCarrier.appearances.find((a) => a.line === 16);
  assert.equal(pushWriteApp?.role, "write");
  const upToSecret = pushWriteApp?.edges.find((e) => e.direction === "up" && e.kind === "element");
  assert.ok(upToSecret);
  assert.equal(upToSecret.targetSymbol, "secret");
  assert.equal(upToSecret.cursor.elementCarrier, undefined);

  // `items[]` unpacks to `item` in `for (const item of items)`, `first` in `[first] = items`, `second` in `items[1]`, and passes `batch[]` to `processBatch(items)`!
  const forEachEdge = allEdges(itemsCarrier, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "item",
  );
  assert.ok(forEachEdge);
  assert.equal(Boolean(forEachEdge.cursor.elementCarrier), false);

  const destructEdge = allEdges(itemsCarrier, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "first",
  );
  assert.ok(destructEdge);
  assert.equal(Boolean(destructEdge.cursor.elementCarrier), false);

  const subReadEdge = allEdges(itemsCarrier, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "second",
  );
  assert.ok(subReadEdge);
  assert.equal(Boolean(subReadEdge.cursor.elementCarrier), false);

  // Upward from `item` in `for (const item of items)` -> points back to `items[]`!
  const upFromItem = await runStep(deps, { ...forEachEdge.cursor, direction: "up" });
  const upToItems = allEdges(upFromItem, "up").find(
    (e) => e.kind === "element" && e.targetSymbol === "items[]",
  );
  assert.ok(upToItems);
  assert.equal(upToItems.cursor.elementCarrier, true);

  // Cross-function container carrier: `processBatch(items)` -> `batch[]` -> `batch.map((row) => render(row))` & `mapped[]`!
  const batchCall = allEdges(itemsCarrier, "down").find(
    (e) => e.kind === "call" && e.targetPath === "src/collections.ts" && e.targetLine === 7,
  );
  assert.ok(batchCall);
  assert.equal(batchCall.cursor.elementCarrier, true);
  assert.equal(batchCall.targetSymbol, "batch[]");

  const batchSlice = await runStep(deps, { ...batchCall.cursor, direction: "down" });
  assert.equal(batchSlice.binding.displayName, "batch[]");
  const mapRowEdge = allEdges(batchSlice, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "row",
  );
  assert.ok(mapRowEdge, "expected batch.map((row) => ...) element edge");
  assert.equal(Boolean(mapRowEdge.cursor.elementCarrier), false);

  // `r` inside `const mapped = batch.map((r) => { return r; })` flows back to `mapped[]`!
  const mapREdge = allEdges(batchSlice, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "r",
  );
  assert.ok(mapREdge);
  const rSlice = await runStep(deps, { ...mapREdge.cursor, direction: "down" });
  const toMapped = allEdges(rSlice, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "mapped[]",
  );
  assert.ok(toMapped, "return inside .map callback should flow into mapped[]");
  assert.equal(toMapped.cursor.elementCarrier, true);

  // Map `bucket.set(key, secret)` -> `bucket.get(key)` -> `picked`
  const setEdge = allEdges(tsSecret, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "bucket[]",
  );
  assert.ok(setEdge);
  const bucketSlice = await runStep(deps, { ...setEdge.cursor, direction: "down" });
  const getEdge = allEdges(bucketSlice, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "picked",
  );
  assert.ok(getEdge);
  assert.equal(Boolean(getEdge.cursor.elementCarrier), false);

  // 2. Python: `items.append(secret)` -> `for item in items:` & `for idx, val in enumerate(items):`
  const pySecret = await runStep(deps, {
    path: "src/col.py",
    line: 1,
    column: 11,
    direction: "down",
  });
  const pyAppend = allEdges(pySecret, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "items[]",
  );
  assert.ok(pyAppend);
  const pyItems = await runStep(deps, { ...pyAppend.cursor, direction: "down" });
  assert.ok(
    allEdges(pyItems, "down").some((e) => e.kind === "element" && e.targetSymbol === "item"),
  );
  assert.ok(
    allEdges(pyItems, "down").some((e) => e.kind === "element" && e.targetSymbol === "val"),
  );

  // 3. Go: `items = append(items, secret)` -> `for _, item := range items`
  const goSecret = await runStep(deps, {
    path: "src/col.go",
    line: 2,
    column: 11,
    direction: "down",
  });
  const goAppend = allEdges(goSecret, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "items[]",
  );
  assert.ok(goAppend);
  const goItems = await runStep(deps, { ...goAppend.cursor, direction: "down" });
  const goFor = allEdges(goItems, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "item",
  );
  assert.ok(goFor);
  const goUpItem = await runStep(deps, { ...goFor.cursor, direction: "up" });
  assert.ok(
    allEdges(goUpItem, "up").some((e) => e.kind === "element" && e.targetSymbol === "items[]"),
  );

  // 4. Rust: `let items = vec![secret];` -> `items.iter().map(|row| ...)` & `for elem in &items`
  const rsSecret = await runStep(deps, {
    path: "src/col.rs",
    line: 2,
    column: 10,
    direction: "down",
  });
  const rsVec = allEdges(rsSecret, "down").find(
    (e) => e.kind === "element" && e.targetSymbol === "items[]",
  );
  assert.ok(rsVec);
  const rsItems = await runStep(deps, { ...rsVec.cursor, direction: "down" });
  assert.ok(
    allEdges(rsItems, "down").some((e) => e.kind === "element" && e.targetSymbol === "row"),
  );
  assert.ok(
    allEdges(rsItems, "down").some((e) => e.kind === "element" && e.targetSymbol === "elem"),
  );
});

void test("Async / Result / Option unwrapping & class getters/setters", async () => {
  const files: Record<string, string> = {
    "src/async.ts": [
      "async function loadToken(raw: string): Promise<string> {",
      "  return Promise.resolve(raw);",
      "}",
      "function verify(tok: string) {",
      "  console.log(tok);",
      "}",
      "export async function run(raw: string, promise: Promise<string>) {",
      "  const tok = await loadToken(raw);",
      "  verify(tok);",
      "  loadToken(raw).then((res) => verify(res));",
      "  promise.then((resolved) => verify(resolved));",
      "}",
      "export class SecretBox {",
      "  private _t = '';",
      "  get token() {",
      "    return this._t;",
      "  }",
      "  set token(v: string) {",
      "    this._t = v;",
      "  }",
      "  store(val: string) {",
      "    this.token = val;",
      "  }",
      "  read() {",
      "    verify(this.token);",
      "  }",
      "}",
    ].join("\n"),
    "src/res.rs": [
      "fn parse(raw: String) -> Result<String, ()> {",
      "    Ok(raw)",
      "}",
      "fn use_rs(raw: String, opt: Option<String>) -> Result<String, ()> {",
      "    let tok = parse(raw)?;",
      "    let u = opt.unwrap();",
      "    Ok(tok)",
      "}",
    ].join("\n"),
  };
  const deps = makeMemoryDeps(files);

  // 1. TS `await loadToken(raw)` & `.then((res) => verify(res))`
  const tsRun = await runStep(deps, {
    path: "src/async.ts",
    line: 7,
    column: 26,
    direction: "down",
  });
  const loadCalls = allEdges(tsRun, "down").filter((e) => e.kind === "call" && e.targetLine === 1);
  assert.equal(loadCalls.length, 2);
  // Second call is `loadToken(raw).then((res) => ...)` -> `returnTo` points to `res`!
  const thenCall = loadCalls[1]!;
  assert.equal(thenCall.cursor.returnTo?.outerSymbol, "res");
  const insideLoad = await runStep(deps, { ...thenCall.cursor, direction: "down" });
  const retToRes = allEdges(insideLoad, "down").find((e) => e.kind === "return");
  assert.ok(retToRes);
  assert.equal(retToRes.targetSymbol, "res");
  assert.equal(retToRes.targetLine, 10);

  // `promise.then((resolved) => verify(resolved))`
  const promiseSlice = await runStep(deps, {
    path: "src/async.ts",
    line: 7,
    column: 39,
    direction: "down",
  });
  const toResolved = allEdges(promiseSlice, "down").find((e) => e.targetSymbol === "resolved");
  assert.ok(toResolved);

  // Upward from `tok = await loadToken(raw)` (line 8, col 8) -> `← loadToken()`
  const upTok = await runStep(deps, { path: "src/async.ts", line: 8, column: 8, direction: "up" });
  assert.ok(allEdges(upTok, "up").some((e) => e.kind === "return" && e.targetLine === 2));

  // 2. TS getters & setters: `this.token = val` -> `set token(v)` -> `this._t` -> `get token()` -> `this.token`
  const storeVal = await runStep(deps, {
    path: "src/async.ts",
    line: 21,
    column: 8,
    direction: "down",
  });
  const toSetter = allEdges(storeVal, "down").find((e) => e.label.includes("set token(v)"));
  assert.ok(toSetter, "this.token = val should flow into set token(v) param 0");

  // `return this._t;` inside `get token()` flows down to `this.token` read on line 25
  const fieldT = await runStep(deps, {
    path: "src/async.ts",
    line: 16,
    column: 16,
    direction: "down",
  });
  assert.ok(
    allEdges(fieldT, "down").some((e) => e.kind === "field" && e.targetSymbol === "this.token"),
  );

  // `up` from `this.token` in `verify(this.token)` (line 25, col 16) -> finds `this._t` via `get token()`!
  const upTokenGetter = await runStep(deps, {
    path: "src/async.ts",
    line: 25,
    column: 16,
    direction: "up",
  });
  assert.ok(
    allEdges(upTokenGetter, "up").some((e) => e.kind === "field" && e.targetSymbol === "this._t"),
  );

  // 3. Rust `let tok = parse(raw)?;` & `opt.unwrap()` & `Ok(raw)`
  const rsUp = await runStep(deps, { path: "src/res.rs", line: 5, column: 8, direction: "up" });
  assert.ok(allEdges(rsUp, "up").some((e) => e.kind === "return" && e.targetLine === 2));
  const rsOptUp = await runStep(deps, { path: "src/res.rs", line: 6, column: 8, direction: "up" });
  assert.ok(allEdges(rsOptUp, "up").some((e) => e.kind === "alias" && e.targetSymbol === "opt"));

  // 4. Python @property / @token.setter
  const pyPropFiles: Record<string, string> = {
    "src/prop.py": [
      "class Box:",
      "    @property",
      "    def token(self):",
      "        return self._t",
      "    @token.setter",
      "    def token(self, v):",
      "        self._t = v",
      "    def store(self, val):",
      "        self.token = val",
      "    def read(self):",
      "        print(self.token)",
    ].join("\n"),
  };
  const pyPropDeps = makeMemoryDeps(pyPropFiles);
  const pyStore = await runStep(pyPropDeps, {
    path: "src/prop.py",
    line: 8,
    column: 20,
    direction: "down",
  });
  assert.ok(allEdges(pyStore, "down").some((e) => e.label.includes("set token(v)")));
  const pyReadUp = await runStep(pyPropDeps, {
    path: "src/prop.py",
    line: 11,
    column: 19,
    direction: "up",
  });
  assert.ok(
    allEdges(pyReadUp, "up").some((e) => e.kind === "field" && e.targetSymbol === "this._t"),
  );
});

void test("Explicit receiver type & constructor resolution disambiguates identically named methods", async () => {
  const files: Record<string, string> = {
    "src/authService.ts": [
      "export class AuthService {",
      "  save(token: string) {",
      "    console.log(token);",
      "  }",
      "}",
    ].join("\n"),
    "src/unrelatedCache.ts": [
      "export class UnrelatedCache {",
      "  save(val: string) {",
      "    console.warn(val);",
      "  }",
      "}",
    ].join("\n"),
    "src/useAuth.ts": [
      'import { AuthService } from "./authService.ts";',
      "",
      "export function runTyped(svc: AuthService, token: string) {",
      "  svc.save(token);",
      "}",
      "export function runWrappedType(svc: Readonly<AuthService>, token: string) {",
      "  svc.save(token);",
      "}",
      "export function runCtor(token: string) {",
      "  const client = new AuthService();",
      "  client.save(token);",
      "}",
    ].join("\n"),
  };
  const deps = makeMemoryDeps(files);

  for (const [label, line, col] of [
    ["annotated param", 3, 43],
    ["Readonly<AuthService>", 6, 59],
    ["new AuthService()", 9, 24],
  ] as const) {
    const res = await runStep(deps, {
      path: "src/useAuth.ts",
      line,
      column: col,
      direction: "down",
    });
    const saveEdges = allEdges(res, "down").filter((e) => e.kind === "call");
    assert.equal(saveEdges.length, 1, `${label}: must resolve ONLY to AuthService.save`);
    assert.equal(saveEdges[0]?.targetPath, "src/authService.ts");
    assert.equal(saveEdges[0]?.targetLine, 2);
    assert.equal(saveEdges[0]?.confidence, "exact");
  }
});

void test("Bounded multi-hop edge.below lookahead reports depth, counts diamonds once, and handles cycles", async () => {
  const files: Record<string, string> = {
    "src/entry.ts": [
      'import { passThrough } from "./passThrough.ts";',
      "export function entry(x: string) {",
      "  passThrough(x);",
      "}",
    ].join("\n"),
    "src/passThrough.ts": [
      'import { leafChanged } from "./leafChanged.ts";',
      "export function passThrough(mid: string) {",
      "  leafChanged(mid);",
      "}",
    ].join("\n"),
    "src/leafChanged.ts": [
      "export function leafChanged(y: string) {",
      "  console.log(y);",
      "}",
    ].join("\n"),
    "src/cycle.ts": [
      "export function cycA(a: string) { return cycB(a); }",
      "export function cycB(b: string) { return cycA(b); }",
    ].join("\n"),
  };
  const diffFiles: DiffFile[] = [
    {
      oldPath: "src/leafChanged.ts",
      path: "src/leafChanged.ts",
      oldBlob: "a".repeat(40),
      newBlob: "b".repeat(40),
      status: "modified",
      binary: false,
      displayPath: "src/leafChanged.ts",
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -2,1 +2,1 @@",
          oldStart: 2,
          newStart: 2,
          lines: [
            { type: "del", oldNumber: 2, newNumber: null, text: "  console.info(y);" },
            { type: "add", oldNumber: null, newNumber: 2, text: "  console.log(y);" },
          ],
        },
      ],
    },
  ];
  const deps = makeMemoryDeps(files, diffFiles);

  // 1. 3-hop chain: entry.ts (unchanged) -> passThrough.ts (unchanged) -> leafChanged.ts (1 modified appearance at depth 2!)
  const entryRes = await runStep(deps, {
    path: "src/entry.ts",
    line: 2,
    column: 22,
    direction: "down",
  });
  const passEdge = allEdges(entryRes, "down").find((e) => e.targetPath === "src/passThrough.ts");
  assert.ok(passEdge);
  assert.deepEqual(passEdge.below, {
    changedCount: 1,
    nearestChangedDepth: 2,
    scannedDepth: 4,
    complete: true,
  });

  // 2. Cycle `cycA -> cycB -> cycA` terminates cleanly with `complete: true` and `changedCount: 0`
  const cycRes = await runStep(deps, {
    path: "src/cycle.ts",
    line: 1,
    column: 21,
    direction: "down",
  });
  const cycEdge = allEdges(cycRes, "down").find((e) => e.kind === "call");
  assert.ok(cycEdge);
  assert.deepEqual(cycEdge.below, {
    changedCount: 0,
    scannedDepth: 4,
    complete: true,
  });

  // 3. Diamond `dRoot -> (dLeft & dRight) -> leafChanged` counts shared leaf once and caps at MAX_BELOW_SCOPES=20
  const diamondFiles: Record<string, string> = {
    ...files,
    "src/diamond.ts": [
      'import { leafChanged } from "./leafChanged.ts";',
      "function dLeft(a: string) { leafChanged(a); }",
      "function dRight(b: string) { leafChanged(b); }",
      "export function dRoot(x: string) {",
      "  dLeft(x);",
      "  dRight(x);",
      "}",
    ].join("\n"),
    "src/wide.ts": [
      ...Array.from({ length: 11 }, (_, i) => [
        `function s${i + 1}(x: string) { s${i + 1}b(x); }`,
        `function s${i + 1}b(x: string) { console.log(x); }`,
      ]).flat(),
      "export function wide(x: string) {",
      "  s1(x); s2(x); s3(x); s4(x); s5(x); s6(x); s7(x); s8(x); s9(x); s10(x); s11(x);",
      "}",
    ].join("\n"),
  };
  const diamondDeps = makeMemoryDeps(diamondFiles, diffFiles);
  const dRes = await runStep(diamondDeps, {
    path: "src/diamond.ts",
    line: 4,
    column: 22,
    direction: "down",
  });
  const dLeftEdge = allEdges(dRes, "down").find((e) => e.targetLine === 2);
  const dRightEdge = allEdges(dRes, "down").find((e) => e.targetLine === 3);
  assert.deepEqual(dLeftEdge?.below, {
    changedCount: 1,
    nearestChangedDepth: 2,
    scannedDepth: 4,
    complete: true,
  });
  assert.deepEqual(dRightEdge?.below, {
    changedCount: 1,
    nearestChangedDepth: 2,
    scannedDepth: 4,
    complete: true,
  });

  // Wide fanout > 20 scopes hits budget cap (`complete: false`, `truncatedReason: "budget"` on later edges)
  const wRes = await runStep(diamondDeps, {
    path: "src/wide.ts",
    line: 23,
    column: 21,
    direction: "down",
  });
  const wEdges = allEdges(wRes, "down");
  assert.equal(wEdges.length, 11);
  assert.ok(
    wEdges.some(
      (e) =>
        e.below?.complete === false &&
        e.below.truncatedReason === "budget" &&
        e.below.scannedDepth === 4,
    ),
    "expected budget cap to mark overflow edge below.complete = false with truncatedReason='budget'",
  );
});

void test("Call-site file cap (> 16 callers) emits honest truncations and supports progressive maxCallsiteFiles", async (t) => {
  const files: Record<string, string> = {
    "src/logger.ts": [
      "export function sharedLog(msg: string) {",
      "  console.log(msg);",
      "}",
      "",
    ].join("\n"),
  };
  for (let i = 1; i <= 20; i++) {
    const tag = String(i).padStart(2, "0");
    files[`src/callers/c${tag}.ts`] = [
      'import { sharedLog } from "../logger.ts";',
      `export function run${tag}(x${tag}: string) {`,
      `  sharedLog(x${tag});`,
      "}",
      "",
    ].join("\n");
  }

  const deps = makeMemoryDeps(files);
  const cappedRes = await runStep(deps, {
    path: "src/logger.ts",
    line: 1,
    column: 26,
    direction: "up",
  });
  assert.equal(cappedRes.complete, false);
  const expectedCap = [
    {
      kind: "callsite_files",
      direction: "up",
      scanned: 16,
      total: 20,
      nextLimit: 20,
    },
  ];
  assert.deepEqual(cappedRes.appearances[0]?.truncations, expectedCap);
  assert.deepEqual(cappedRes.truncations, expectedCap);
  assert.equal(allEdges(cappedRes, "up").length, 16);

  const fullRes = await runStep(deps, {
    path: "src/logger.ts",
    line: 1,
    column: 26,
    direction: "up",
    maxCallsiteFiles: 20,
  });
  assert.equal(fullRes.complete, true);
  assert.equal(fullRes.appearances[0]?.truncations, undefined);
  assert.equal(fullRes.truncations, undefined);
  assert.equal(allEdges(fullRes, "up").length, 20);

  // Also verify HTTP GET /rabbit-hole?maxCallsiteFiles=20 end-to-end
  const root = tmpDir(t, "purr-rabbithole-callsite-cap-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const originDir = join(root, "github.com", "octo", "rhcap.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(cloneDir, relPath);
    mkdirSync(join(absPath, ".."), { recursive: true });
    writeFileSync(absPath, content);
  }
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "20 callers");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/heads/main`);

  const highlightService = new HighlightService({ cacheDir: join(root, "hl-cache"), poolSize: 1 });
  t.after(() => highlightService.stop());
  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // Wait for repo registration via startServer? Wait: repos route needs the repo registered or cloned via state.
  // Check if /api/hosts/<host>/repos/octo/rhcap resolves from PURR_STATE_DIR or PR session:
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  writeStateFile(stateDir, "octo/rhcap", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });
  gh.respond(
    rawPrResponse({
      id: "PR_rhcap",
      number: 1,
      title: "Callsite cap",
      body: "",
      url: "https://github.com/octo/rhcap/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      commits: [
        {
          oid: headOid,
          messageHeadline: "20 callers",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [{ path: "src/logger.ts", additions: 1, deletions: 0 }],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:01:00Z",
    }),
  );
  const opened = await fetch(`${baseUrl}${prRoute("octo", "rhcap", 1)}/session`);
  assert.equal(opened.status, 200);

  const httpDefaultRes = await fetch(
    `${baseUrl}${prRoute("octo", "rhcap", 1)}/rabbit-hole?rev=head&path=src%2Flogger.ts&line=1&column=26&direction=up`,
  );
  assert.equal(httpDefaultRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const httpDefault = (await httpDefaultRes.json()) as RabbitHolePayload;
  assert.equal(httpDefault.complete, false);
  assert.deepEqual(httpDefault.truncations, expectedCap);

  const httpMoreRes = await fetch(
    `${baseUrl}${prRoute("octo", "rhcap", 1)}/rabbit-hole?rev=head&path=src%2Flogger.ts&line=1&column=26&direction=up&maxCallsiteFiles=20`,
  );
  assert.equal(httpMoreRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const httpMore = (await httpMoreRes.json()) as RabbitHolePayload;
  assert.equal(httpMore.complete, true);
  assert.equal(httpMore.truncations, undefined);
  assert.equal(allEdges(httpMore, "up").length, 20);
});

void test("Definition candidate cap (> 4 classes) emits honest truncations and supports progressive maxCandidates", async () => {
  const files: Record<string, string> = {
    "src/host.ts": [
      "export function dispatch(renderer: any, token: string) {",
      "  renderer.render(token);",
      "}",
      "",
    ].join("\n"),
  };
  for (let i = 1; i <= 6; i++) {
    files[`src/renderers/r${i}.ts`] = [
      `export class Renderer${i} {`,
      "  render(val: string) {",
      "    return val;",
      "  }",
      "}",
      "",
    ].join("\n");
  }

  const deps = makeMemoryDeps(files);
  const cappedRes = await runStep(deps, {
    path: "src/host.ts",
    line: 1,
    column: 40,
    direction: "down",
  });
  assert.equal(cappedRes.complete, false);
  const callApp = cappedRes.appearances.find((a) => a.line === 2);
  assert.ok(callApp);
  const expectedCap = [
    {
      kind: "definition_candidates",
      direction: "down",
      scanned: 4,
      total: 6,
      nextLimit: 6,
    },
  ];
  assert.deepEqual(callApp.truncations, expectedCap);
  assert.deepEqual(cappedRes.truncations, expectedCap);
  assert.equal(callApp.edges.filter((e) => e.kind === "call").length, 4);

  const fullRes = await runStep(deps, {
    path: "src/host.ts",
    line: 1,
    column: 40,
    direction: "down",
    maxCandidates: 6,
  });
  assert.equal(fullRes.complete, true);
  assert.equal(fullRes.truncations, undefined);
  const fullCallApp = fullRes.appearances.find((a) => a.line === 2);
  assert.equal(fullCallApp?.truncations, undefined);
  assert.equal(fullCallApp?.edges.filter((e) => e.kind === "call").length, 6);
});

void test("Depth-4 horizon honesty: change at hop 5 marks below.complete=false with truncatedReason='depth', resolved by deepBelow", async (t) => {
  const files: Record<string, string> = {
    "src/f0.ts": [
      'import { f1 } from "./f1.ts";',
      "export function f0(x: string) { f1(x); }",
      "",
    ].join("\n"),
    "src/f1.ts": [
      'import { f2 } from "./f2.ts";',
      "export function f1(x: string) { f2(x); }",
      "",
    ].join("\n"),
    "src/f2.ts": [
      'import { f3 } from "./f3.ts";',
      "export function f2(x: string) { f3(x); }",
      "",
    ].join("\n"),
    "src/f3.ts": [
      'import { f4 } from "./f4.ts";',
      "export function f3(x: string) { f4(x); }",
      "",
    ].join("\n"),
    "src/f4.ts": [
      'import { f5 } from "./f5.ts";',
      "export function f4(x: string) { f5(x); }",
      "",
    ].join("\n"),
    "src/f5.ts": ["export function f5(y: string) {", "  console.log(y);", "}", ""].join("\n"),
  };

  const diffFiles: DiffFile[] = [
    {
      oldPath: "src/f5.ts",
      path: "src/f5.ts",
      oldBlob: "a".repeat(40),
      newBlob: "b".repeat(40),
      status: "modified",
      binary: false,
      displayPath: "src/f5.ts",
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -2,1 +2,1 @@",
          oldStart: 2,
          newStart: 2,
          lines: [
            { type: "del", oldNumber: 2, newNumber: null, text: "  console.info(y);" },
            { type: "add", oldNumber: null, newNumber: 2, text: "  console.log(y);" },
          ],
        },
      ],
    },
  ];

  const deps = makeMemoryDeps(files, diffFiles);

  // Default depth=4 stops at f4 without inspecting f5; f4 has raw edge to f5 so horizon is NOT complete!
  const shallowRes = await runStep(deps, {
    path: "src/f0.ts",
    line: 2,
    column: 19,
    direction: "down",
  });
  const shallowEdge = allEdges(shallowRes, "down").find((e) => e.targetPath === "src/f1.ts");
  assert.ok(shallowEdge);
  assert.deepEqual(shallowEdge.below, {
    changedCount: 0,
    scannedDepth: 4,
    truncatedReason: "depth",
    complete: false,
  });

  // `deepBelow: true` scans up to depth=8 and finds the modified appearance in f5 at depth 5!
  const deepRes = await runStep(deps, {
    path: "src/f0.ts",
    line: 2,
    column: 19,
    direction: "down",
    deepBelow: true,
  });
  const deepEdge = allEdges(deepRes, "down").find((e) => e.targetPath === "src/f1.ts");
  assert.ok(deepEdge);
  assert.deepEqual(deepEdge.below, {
    changedCount: 1,
    nearestChangedDepth: 5,
    scannedDepth: 8,
    complete: true,
  });

  // Also verify HTTP ?deepBelow=1 end-to-end
  const root = tmpDir(t, "purr-rabbithole-deepbelow-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const originDir = join(root, "github.com", "octo", "rhdeep.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");

  mkdirSync(join(cloneDir, "src"), { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    writeFileSync(
      join(cloneDir, relPath),
      relPath === "src/f5.ts" ? content.replace("console.log", "console.info") : content,
    );
  }
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");

  writeFileSync(join(cloneDir, "src/f5.ts"), files["src/f5.ts"]!);
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "change f5");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);

  writeStateFile(stateDir, "octo/rhdeep", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const highlightService = new HighlightService({ cacheDir: join(root, "hl-cache"), poolSize: 1 });
  t.after(() => highlightService.stop());
  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  gh.respond(
    rawPrResponse({
      id: "PR_rhdeep",
      number: 1,
      title: "Deep below",
      body: "",
      url: "https://github.com/octo/rhdeep/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 1,
      deletions: 1,
      changedFiles: 1,
      commits: [
        {
          oid: headOid,
          messageHeadline: "change f5",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [{ path: "src/f5.ts", additions: 1, deletions: 1 }],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:01:00Z",
    }),
  );
  const opened = await fetch(`${baseUrl}${prRoute("octo", "rhdeep", 1)}/session`);
  assert.equal(opened.status, 200);

  const httpDeepRes = await fetch(
    `${baseUrl}${prRoute("octo", "rhdeep", 1)}/rabbit-hole?rev=head&path=src%2Ff0.ts&line=2&column=19&direction=down&deepBelow=1`,
  );
  assert.equal(httpDeepRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const httpDeep = (await httpDeepRes.json()) as RabbitHolePayload;
  const httpDeepEdge = allEdges(httpDeep, "down").find((e) => e.targetPath === "src/f1.ts");
  assert.deepEqual(httpDeepEdge?.below, {
    changedCount: 1,
    nearestChangedDepth: 5,
    scannedDepth: 8,
    complete: true,
  });
});

void test("HTTP includeBelow=0 skips edge.below computation while returning identical appearances and edges", async (t) => {
  const files: Record<string, string> = {
    "src/entry.ts": [
      'import { passThrough } from "./passThrough.ts";',
      "export function entry(x: string) {",
      "  passThrough(x);",
      "}",
      "",
    ].join("\n"),
    "src/passThrough.ts": [
      'import { leafChanged } from "./leafChanged.ts";',
      "export function passThrough(mid: string) {",
      "  leafChanged(mid);",
      "}",
      "",
    ].join("\n"),
    "src/leafChanged.ts": [
      "export function leafChanged(y: string) {",
      "  console.log(y);",
      "}",
      "",
    ].join("\n"),
  };

  const root = tmpDir(t, "purr-rabbithole-includebelow0-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const originDir = join(root, "github.com", "octo", "rhbelow0.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");

  mkdirSync(join(cloneDir, "src"), { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    writeFileSync(
      join(cloneDir, relPath),
      relPath === "src/leafChanged.ts" ? content.replace("console.log", "console.info") : content,
    );
  }
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");

  writeFileSync(join(cloneDir, "src/leafChanged.ts"), files["src/leafChanged.ts"]!);
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "change leaf");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);

  writeStateFile(stateDir, "octo/rhbelow0", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const highlightService = new HighlightService({ cacheDir: join(root, "hl-cache"), poolSize: 1 });
  t.after(() => highlightService.stop());
  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  gh.respond(
    rawPrResponse({
      id: "PR_rhbelow0",
      number: 1,
      title: "includeBelow=0",
      body: "",
      url: "https://github.com/octo/rhbelow0/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 1,
      deletions: 1,
      changedFiles: 1,
      commits: [
        {
          oid: headOid,
          messageHeadline: "change leaf",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [{ path: "src/leafChanged.ts", additions: 1, deletions: 1 }],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:01:00Z",
    }),
  );
  const opened = await fetch(`${baseUrl}${prRoute("octo", "rhbelow0", 1)}/session`);
  assert.equal(opened.status, 200);

  const baseQuery = `${baseUrl}${prRoute("octo", "rhbelow0", 1)}/rabbit-hole?rev=head&path=src%2Fentry.ts&line=2&column=22&direction=down`;
  const withBelowRes = await fetch(baseQuery);
  assert.equal(withBelowRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const withBelow = (await withBelowRes.json()) as RabbitHolePayload;
  const passEdgeWithBelow = allEdges(withBelow, "down").find(
    (e) => e.targetPath === "src/passThrough.ts",
  );
  assert.deepEqual(passEdgeWithBelow?.below, {
    changedCount: 1,
    nearestChangedDepth: 2,
    scannedDepth: 4,
    complete: true,
  });

  const withoutBelowRes = await fetch(`${baseQuery}&includeBelow=0`);
  assert.equal(withoutBelowRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const withoutBelow = (await withoutBelowRes.json()) as RabbitHolePayload;
  for (const edge of allEdges(withoutBelow)) {
    assert.equal(edge.below, undefined, "includeBelow=0 must omit edge.below");
  }

  assert.deepEqual(
    withoutBelow.appearances.map((a) => ({
      ...a,
      edges: a.edges.map(({ below: _below, ...edgeRest }) => edgeRest),
    })),
    withBelow.appearances.map((a) => ({
      ...a,
      edges: a.edges.map(({ below: _below, ...edgeRest }) => edgeRest),
    })),
  );
});

void test("onlyDirection: true and HTTP ?direction=down resolve down cross-file edges and skip up param_callers grepFiles", async (t) => {
  const files: Record<string, string> = {
    "src/sink.ts": [
      "export function recordToken(t: string): void {",
      "  console.log(t);",
      "}",
      "",
    ].join("\n"),
    "src/handler.ts": [
      'import { recordToken } from "./sink.ts";',
      "export function handleToken(tok: string): void {",
      "  const copy = tok;",
      "  recordToken(copy);",
      "}",
      "",
    ].join("\n"),
    "src/caller.ts": [
      'import { handleToken } from "./handler.ts";',
      "export function invokeHandler(raw: string): void {",
      "  handleToken(raw);",
      "}",
      "",
    ].join("\n"),
  };

  const greppedWords: string[] = [];
  const baseDeps = makeMemoryDeps(files);
  const trackedDeps: RabbitHoleDeps = {
    ...baseDeps,
    grepFiles: async (commit, word, sig) => {
      greppedWords.push(word);
      return baseDeps.grepFiles(commit, word, sig);
    },
  };

  // With onlyDirection: true and direction: "down", `tok` resolves intra-file local `copy`
  // and does NOT call grepFiles("handleToken") for the `up` param_callers raw edge!
  const onlyDownDef = await runStep(trackedDeps, {
    path: "src/handler.ts",
    line: 2,
    column: 28,
    direction: "down",
    onlyDirection: true,
  });
  assert.ok(
    allEdges(onlyDownDef, "down").some((e) => e.kind === "alias" && e.targetSymbol === "copy"),
    "expected intra-file local alias edge",
  );
  assert.equal(
    allEdges(onlyDownDef, "up").some((e) => e.kind === "caller"),
    false,
    "onlyDirection=true with direction=down must skip up param_callers cross-file edges",
  );
  assert.equal(
    greppedWords.includes("handleToken"),
    false,
    "onlyDirection=true with direction=down must not grep for handleToken callers",
  );

  // Also test a line with BOTH an up `param_callers` edge AND a down `call` edge:
  // `tok` in `handleToken(tok: string)` -> `recordToken(tok)` directly
  const bothFiles: Record<string, string> = {
    ...files,
    "src/handler.ts": [
      'import { recordToken } from "./sink.ts";',
      "export function handleToken(tok: string): void {",
      "  recordToken(tok);",
      "}",
      "",
    ].join("\n"),
  };
  const bothGrepped: string[] = [];
  const bothBaseDeps = makeMemoryDeps(bothFiles);
  const bothDeps: RabbitHoleDeps = {
    ...bothBaseDeps,
    grepFiles: async (commit, word, sig) => {
      bothGrepped.push(word);
      return bothBaseDeps.grepFiles(commit, word, sig);
    },
  };
  const downOnlyBoth = await runStep(bothDeps, {
    path: "src/handler.ts",
    line: 2,
    column: 28,
    direction: "down",
    onlyDirection: true,
  });
  assert.ok(
    allEdges(downOnlyBoth, "down").some((e) => e.kind === "call" && e.targetPath === "src/sink.ts"),
    "expected down call edge into src/sink.ts",
  );
  assert.equal(
    allEdges(downOnlyBoth, "up").some((e) => e.kind === "caller"),
    false,
    "onlyDirection=true must omit up cross-file caller edges",
  );
  assert.equal(
    bothGrepped.includes("handleToken"),
    false,
    "onlyDirection=true must skip param_callers grepFiles for handleToken",
  );

  // Without onlyDirection, legacy behavior resolves BOTH directions and greps handleToken
  bothGrepped.length = 0;
  const legacyBoth = await runStep(bothDeps, {
    path: "src/handler.ts",
    line: 2,
    column: 28,
    direction: "down",
  });
  assert.ok(
    allEdges(legacyBoth, "up").some((e) => e.kind === "caller" && e.targetPath === "src/caller.ts"),
  );
  assert.ok(bothGrepped.includes("handleToken"));

  // Verify HTTP ?direction=down sets onlyDirection: true end-to-end
  const root = tmpDir(t, "purr-rabbithole-onlydir-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const originDir = join(root, "github.com", "octo", "rhdir.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");

  for (const [relPath, content] of Object.entries(bothFiles)) {
    const absPath = join(cloneDir, relPath);
    mkdirSync(join(absPath, ".."), { recursive: true });
    writeFileSync(absPath, content);
  }
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "init");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  writeStateFile(stateDir, "octo/rhdir", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const highlightService = new HighlightService({ cacheDir: join(root, "hl-cache"), poolSize: 1 });
  t.after(() => highlightService.stop());
  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  gh.respond(
    rawPrResponse({
      id: "PR_rhdir",
      number: 1,
      title: "onlyDirection",
      body: "",
      url: "https://github.com/octo/rhdir/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      commits: [
        {
          oid: headOid,
          messageHeadline: "init",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [{ path: "src/handler.ts", additions: 1, deletions: 0 }],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:01:00Z",
    }),
  );
  const opened = await fetch(`${baseUrl}${prRoute("octo", "rhdir", 1)}/session`);
  assert.equal(opened.status, 200);

  const httpDownRes = await fetch(
    `${baseUrl}${prRoute("octo", "rhdir", 1)}/rabbit-hole?rev=head&path=src%2Fhandler.ts&line=2&column=28&direction=down`,
  );
  assert.equal(httpDownRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const httpDown = (await httpDownRes.json()) as RabbitHolePayload;
  assert.ok(allEdges(httpDown, "down").some((e) => e.targetPath === "src/sink.ts"));
  assert.equal(
    allEdges(httpDown, "up").some((e) => e.kind === "caller"),
    false,
  );

  const httpUpRes = await fetch(
    `${baseUrl}${prRoute("octo", "rhdir", 1)}/rabbit-hole?rev=head&path=src%2Fhandler.ts&line=2&column=28&direction=up`,
  );
  assert.equal(httpUpRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response JSON
  const httpUp = (await httpUpRes.json()) as RabbitHolePayload;
  assert.ok(
    allEdges(httpUp, "up").some((e) => e.kind === "caller" && e.targetPath === "src/caller.ts"),
  );
  assert.equal(
    allEdges(httpUp, "down").some((e) => e.kind === "call"),
    false,
  );
});

void test("Repeated flow + resolve calls on the same file and concurrent LRU eviction return exact results", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });
  const source = [
    'import { helper } from "./helper";',
    "export function compute(inputVal: string): string {",
    "  const trimmed = inputVal.trim();",
    "  return helper(trimmed);",
    "}",
    "",
  ].join("\n");

  const firstSlice = await engine.flow(source, "typescript", {
    mode: "slice",
    line: 2,
    column: 24,
    direction: "down",
  });
  const firstResolve = await engine.resolve(source, "typescript", 4, 9);
  const firstCallsites = await engine.flow(source, "typescript", {
    mode: "callsites",
    targetName: "helper",
  });
  const firstReturns = await engine.flow(source, "typescript", {
    mode: "returns",
    line: 2,
  });

  // Repeat on cached AST + ScopeTree
  const secondResolve = await engine.resolve(source, "typescript", 4, 9);
  const secondSlice = await engine.flow(source, "typescript", {
    mode: "slice",
    line: 2,
    column: 24,
    direction: "down",
  });
  const secondCallsites = await engine.flow(source, "typescript", {
    mode: "callsites",
    targetName: "helper",
  });
  const secondReturns = await engine.flow(source, "typescript", {
    mode: "returns",
    line: 2,
  });

  assert.deepEqual(secondSlice, firstSlice);
  assert.deepEqual(secondResolve, firstResolve);
  assert.deepEqual(secondCallsites, firstCallsites);
  assert.deepEqual(secondReturns, firstReturns);
  assert.equal(firstResolve?.binding.kind, "import");

  // Exercise concurrent >6-entry LRU eviction + post-eviction re-parse
  const otherFiles = Array.from(
    { length: 10 },
    (_, i) => `export function fn${i}(arg${i}: number): number { return arg${i} + ${i}; }\n`,
  );
  const concurrentResults = await Promise.all(
    otherFiles.map((code, i) =>
      engine.flow(code, "typescript", {
        mode: "callsites",
        targetName: `missing${i}`,
      }),
    ),
  );
  for (const res of concurrentResults) {
    assert.deepEqual(res, { mode: "callsites", callsites: [] });
  }

  const afterEvictionResolve = await engine.resolve(source, "typescript", 4, 9);
  const afterEvictionSlice = await engine.flow(source, "typescript", {
    mode: "slice",
    line: 2,
    column: 24,
    direction: "down",
  });
  assert.deepEqual(afterEvictionResolve, firstResolve);
  assert.deepEqual(afterEvictionSlice, firstSlice);
});

void test("Hardening 1: expanding ← import on `export function helper(x)` resolves non-empty scope with exact col > 0", async () => {
  const files: Record<string, string> = {
    "src/lib.ts": [
      "export function helper(x: string) {",
      "  return x.trim();",
      "}",
      "export function localCaller() {",
      "  return helper('hi');",
      "}",
    ].join("\n"),
    "src/app.ts": [
      'import { helper } from "./lib.ts";',
      "export function main() {",
      "  return helper('world');",
      "}",
    ].join("\n"),
  };

  const deps = makeMemoryDeps(files);

  // Start on `helper` import in `src/app.ts` (line 1, col 9 = `helper`)
  const importRes = await runStep(deps, {
    path: "src/app.ts",
    line: 1,
    column: 9,
    direction: "up",
  });
  const importEdge = allEdges(importRes, "up").find((e) => e.label.includes("helper"));
  assert.ok(importEdge, "expected ← helper import_def edge");
  assert.ok(
    importEdge.cursor.column > 0,
    `expected cursor.column > 0 on export function declaration, got ${importEdge.cursor.column}`,
  );

  // Follow `← import` cursor into `src/lib.ts`
  const targetRes = await runStep(deps, {
    ...importEdge.cursor,
    direction: "up",
  });
  assert.equal(targetRes.path, "src/lib.ts");
  assert.equal(targetRes.scopeKey, importEdge.destinationKey);
  assert.ok(
    targetRes.appearances.length >= 2,
    `expected def + call appearances for helper, got ${targetRes.appearances.length}`,
  );
  assert.equal(targetRes.appearances[0]?.line, 1);
  assert.equal(targetRes.appearances[0]?.col, 16);
  assert.equal(targetRes.appearances[0]?.role, "def");

  // Also verify `column: 0` directly on `export function helper(x)` snaps to `helper`
  const col0Res = await runStep(deps, {
    path: "src/lib.ts",
    line: 1,
    column: 0,
    direction: "down",
  });
  assert.equal(col0Res.binding.name, "helper");
  assert.ok(col0Res.appearances.length >= 2);
});

void test("Hardening 2: constructor `up` tracing matches `new AuthClient(secret)` across files, ignores `new UnrelatedThing(other)`, and checks same-file receiver confidence", async () => {
  const files: Record<string, string> = {
    "src/client.ts": [
      "export class UnrelatedThing {",
      "  constructor(public other: string) {}",
      "}",
      "export class AuthClient {",
      "  constructor(private apiKey: string) {}",
      "  save(token: string) {",
      "    return token;",
      "  }",
      "  runSame(val: string) {",
      "    this.save(val);",
      "  }",
      "}",
      "export function makeOther(other: string, unrelatedObj: { save: (v: string) => void }, v: string) {",
      "  unrelatedObj.save(v);",
      "  return new UnrelatedThing(other);",
      "}",
    ].join("\n"),
    "src/caller.ts": [
      'import { AuthClient } from "./client.ts";',
      "export function initClient(secret: string) {",
      "  return new AuthClient(secret);",
      "}",
    ].join("\n"),
  };

  const deps = makeMemoryDeps(files);

  // 1. Trace `Up` from `apiKey` parameter of `AuthClient.constructor` (line 5, col 22)
  const ctorParamRes = await runStep(deps, {
    path: "src/client.ts",
    line: 5,
    column: 22,
    direction: "up",
  });
  const callerEdges = allEdges(ctorParamRes, "up").filter((e) => e.kind === "caller");
  assert.equal(
    callerEdges.length,
    1,
    `expected only AuthClient caller, got ${JSON.stringify(callerEdges)}`,
  );
  assert.equal(callerEdges[0]?.targetPath, "src/caller.ts");
  assert.equal(callerEdges[0]?.targetLine, 3);
  assert.equal(callerEdges[0]?.targetSymbol, "secret");
  assert.equal(callerEdges[0]?.confidence, "exact");

  // 2. Same-file method `save(token)` caller confidence: `this.save(val)` is exact, `unrelatedObj.save(v)` is heuristic
  const saveParamRes = await runStep(deps, {
    path: "src/client.ts",
    line: 6,
    column: 8,
    direction: "up",
  });
  const saveCallers = allEdges(saveParamRes, "up").filter((e) => e.kind === "caller");
  const thisSaveCaller = saveCallers.find((e) => e.targetLine === 10);
  const unrelatedSaveCaller = saveCallers.find((e) => e.targetLine === 14);
  assert.equal(thisSaveCaller?.confidence, "exact");
  assert.equal(unrelatedSaveCaller?.confidence, "heuristic");
});

void test("Hardening 3: block shadowing isolation in TS (ScopeTree) and Rust (lexical fallback), nested class `this` isolation, and PHP `$this`", async () => {
  const files: Record<string, string> = {
    "src/shadow.ts": [
      "export function shadowTs(cond: boolean) {",
      "  let x = 1;",
      "  if (cond) {",
      "    let x = 2;",
      "    console.log(x);",
      "  }",
      "  return x;",
      "}",
      "export class Outer {",
      "  token = 'outer';",
      "  useOuter() {",
      "    const fn = () => this.token;",
      "    class Inner {",
      "      token = 'inner';",
      "      useInner() {",
      "        return this.token;",
      "      }",
      "    }",
      "    function detached(this: { token: string }) {",
      "      return this.token;",
      "    }",
      "    return [fn, Inner, detached];",
      "  }",
      "}",
    ].join("\n"),
    "src/shadow.rs": [
      "fn shadow_rs(cond: bool) -> i32 {",
      "    let x = 1;",
      "    if cond {",
      "        let x = 2;",
      "        sink(x);",
      "    }",
      "    return x;",
      "}",
    ].join("\n"),
    "src/service.php": [
      "<?php",
      "class Service {",
      "  private string $token;",
      "  public function setToken(string $t) {",
      "    $this->token = $t;",
      "  }",
      "  public function getToken(): string {",
      "    return $this->token;",
      "  }",
      "}",
    ].join("\n"),
  };

  const deps = makeMemoryDeps(files);

  // 1. TS outer `x` (line 2, col 6) vs inner `x` (line 4, col 8)
  const tsOuter = await runStep(deps, {
    path: "src/shadow.ts",
    line: 2,
    column: 6,
    direction: "down",
  });
  assert.deepEqual(
    tsOuter.appearances.map((a) => a.line),
    [2, 7],
  );
  const tsInner = await runStep(deps, {
    path: "src/shadow.ts",
    line: 4,
    column: 8,
    direction: "down",
  });
  assert.deepEqual(
    tsInner.appearances.map((a) => a.line),
    [4, 5],
  );

  // 2. Rust outer `x` (line 2, col 8) vs inner `x` (line 4, col 12)
  const rsOuter = await runStep(deps, {
    path: "src/shadow.rs",
    line: 2,
    column: 8,
    direction: "down",
  });
  assert.deepEqual(
    rsOuter.appearances.map((a) => a.line),
    [2, 7],
  );
  const rsInner = await runStep(deps, {
    path: "src/shadow.rs",
    line: 4,
    column: 12,
    direction: "down",
  });
  assert.deepEqual(
    rsInner.appearances.map((a) => a.line),
    [4, 5],
  );

  // 3. Nested class & standalone `function` don't leak `this.token` into `Outer`
  const outerField = await runStep(deps, {
    path: "src/shadow.ts",
    line: 12,
    column: 26,
    direction: "down",
  });
  assert.deepEqual(
    outerField.appearances.map((a) => a.line),
    [12],
  );

  // 4. PHP `$this->token` connects write on line 5 and read on line 8
  const phpField = await runStep(deps, {
    path: "src/service.php",
    line: 5,
    column: 11,
    direction: "down",
  });
  assert.deepEqual(
    phpField.appearances.map((a) => a.line),
    [5, 8],
  );
});

void test("Hardening 4: two anonymous .map((item) => ...) callbacks in the same file produce distinct scopeKeys", async () => {
  const files: Record<string, string> = {
    "src/callbacks.ts": [
      "export function run(a: string[], b: string[]) {",
      "  const r1 = a.map((item) => item.trim());",
      "  const r2 = b.map((item) => item.toUpperCase());",
      "  return [r1, r2];",
      "}",
    ].join("\n"),
  };

  const deps = makeMemoryDeps(files);

  const cb1 = await runStep(deps, {
    path: "src/callbacks.ts",
    line: 2,
    column: 20,
    direction: "down",
  });
  const cb2 = await runStep(deps, {
    path: "src/callbacks.ts",
    line: 3,
    column: 20,
    direction: "down",
  });
  assert.notEqual(
    cb1.scopeKey,
    cb2.scopeKey,
    `expected distinct scopeKeys for anonymous callbacks on lines 2 and 3, both got ${cb1.scopeKey}`,
  );

  // Also verify inline `element` edge destinationKey matches callback's scopeKey!
  const aParam = await runStep(deps, {
    path: "src/callbacks.ts",
    line: 1,
    column: 20,
    elementCarrier: true,
    direction: "down",
  });
  const mapEdge = allEdges(aParam, "down").find((e) => e.kind === "element");
  assert.ok(mapEdge, "expected element edge into anonymous .map callback");
  assert.equal(mapEdge.destinationKey, cb1.scopeKey);
});

void test("Hardening 5: grepFiles failure marks complete=false, blanked lines mark complete=false, and dead nextLimit is omitted", async () => {
  const files: Record<string, string> = {
    "src/a.ts": [
      'import { missingFn } from "./missing.ts";',
      "export function fn(token: string) {",
      "  return token;",
      "}",
      "export function useMissing() {",
      "  return missingFn();",
      "}",
    ].join("\n"),
  };

  // 1. grepFiles failure -> complete: false
  const failingGrepDeps: RabbitHoleDeps = {
    ...makeMemoryDeps(files),
    grepFiles: async () => {
      throw new Error("grep failed");
    },
  };
  const grepFailRes = await runStep(failingGrepDeps, {
    path: "src/a.ts",
    line: 2,
    column: 19,
    direction: "up",
  });
  assert.equal(grepFailRes.complete, false);

  // 2. hasBlankedLines -> complete: false
  const blankedDeps: RabbitHoleDeps = {
    ...makeMemoryDeps(files),
    flowFor: async (_commit, path, query) => {
      const text = files[path];
      const lang = languageFor(path);
      if (text === undefined || !lang) return null;
      const res = await sharedEngine.flow(text, lang, query);
      if (res?.mode === "slice" && res.slice) {
        return { mode: "slice", slice: { ...res.slice, hasBlankedLines: true } };
      }
      return res;
    },
  };
  const blankedRes = await runStep(blankedDeps, {
    path: "src/a.ts",
    line: 2,
    column: 19,
    direction: "down",
  });
  assert.equal(blankedRes.complete, false);

  // 3. When findDefinitions caps internally (e.g. MAX_DEFINITION_CANDIDATES=20 < maxCandidates=24), omit dead nextLimit
  const manyFiles: Record<string, string> = {
    ...files,
    ...Object.fromEntries(
      Array.from({ length: 25 }, (_, i) => [
        `src/f${i}.ts`,
        "export function missingFn() { return 1; }\n",
      ]),
    ),
  };
  const cappedDefDeps = makeMemoryDeps(manyFiles);
  const cappedRes = await runStep(cappedDefDeps, {
    path: "src/a.ts",
    line: 1,
    column: 9,
    direction: "up",
    maxCandidates: 24,
  });
  assert.equal(cappedRes.complete, false);
  const candCap = cappedRes.truncations?.find((t) => t.kind === "definition_candidates");
  assert.ok(candCap, "expected definition_candidates truncation cap when findDefinitions capped");
  assert.equal(candCap.nextLimit, undefined);
});

void test("Hardening 6: level-by-level includeBelow evaluates depth 1 of all root edges before depth 2+ budget exhaustion", async () => {
  // Edge 0 (`fan0`) fans out to 25 children at depth 2 (exceeding DEFAULT_BELOW_SCOPES=20);
  // Edge 1 (`changedTarget`) is modified right at depth 1.
  const fanCalls = Array.from(
    { length: 25 },
    (_, i) => `export function sub${i}(v: string) { return v; }`,
  ).join("\n");
  const fanBody = Array.from({ length: 25 }, (_, i) => `  sub${i}(x);`).join("\n");

  const entryLines = [
    "export function changedTarget(y: string) {",
    "  const modified = y.trim();",
    "  return modified;",
    "}",
    "export function fan0(x: string) {",
    fanBody,
    "  return x;",
    "}",
    fanCalls,
    "export function root(secret: string) {",
    "  fan0(secret);",
    "  changedTarget(secret);",
    "}",
  ].join("\n");
  const rootLine =
    entryLines.split("\n").findIndex((l) => l.startsWith("export function root")) + 1;
  const files: Record<string, string> = {
    "src/entry.ts": entryLines,
  };

  const diffFiles: DiffFile[] = [
    {
      oldPath: "src/entry.ts",
      path: "src/entry.ts",
      oldBlob: "0".repeat(40),
      newBlob: "1".repeat(40),
      status: "modified",
      binary: false,
      displayPath: "src/entry.ts",
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "@@ -1,3 +1,4 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            {
              type: "context",
              oldNumber: 1,
              newNumber: 1,
              text: "export function changedTarget(y: string) {",
            },
            { type: "add", oldNumber: null, newNumber: 2, text: "  const modified = y.trim();" },
            { type: "context", oldNumber: 2, newNumber: 3, text: "  return modified;" },
          ],
        },
      ],
    },
  ];

  // Make fan0 slightly faster or same speed, and verify depth-1 changedTarget is never starved
  const deps = makeMemoryDeps(files, diffFiles, {
    blobMap: { "src/entry.ts": "1".repeat(40) },
  });
  const res = await runStep(deps, {
    path: "src/entry.ts",
    line: rootLine,
    column: 21,
    direction: "down",
  });
  const edges = allEdges(res, "down");
  const changedEdge = edges.find((e) => e.label.includes("changedTarget"));
  assert.ok(changedEdge, "expected edge to changedTarget");
  assert.equal(changedEdge.below?.nearestChangedDepth, 1);
  assert.ok((changedEdge.below?.changedCount ?? 0) >= 1);
});

/** Where the call that `§` marks an argument of leads, in a project of several files. */
const calledFrom = async (files: Record<string, string>): Promise<string[]> => {
  const path = Object.keys(files).find((p) => files[p]!.includes("§"))!;
  const before = files[path]!.split("§")[0]!.split("\n");
  const payload = await runStep(
    makeMemoryDeps({ ...files, [path]: files[path]!.replace("§", "") }),
    { path, line: before.length, column: before.at(-1)!.length, direction: "down" },
  );
  return allEdges(payload, "down").map((e) => `${e.targetSymbol} ${e.confidence}`);
};

// Two types with a method of one name, which only the receiver's type tells apart.
const GO_TYPES =
  "type other struct{}\nfunc (o *other) fetch(zz int) {}\ntype client struct{}\nfunc (c *client) fetch(id int) {}\n";
const TS_TYPES = "class Other { fetch(zz: any) {} }\nclass Client { fetch(id: any) {} }\n";
const PY_TYPES =
  "class other:\n    def fetch(self, zz): pass\nclass client:\n    def fetch(self, id): pass\n";
const EITHER = ["zz heuristic", "id heuristic"];

/** What is passed to the parameter that `§` marks, in a project of several files. */
const passedTo = async (
  files: Record<string, string>,
  direction: "up" | "down" = "up",
  failsFor?: string,
): Promise<string[]> => {
  const path = Object.keys(files).find((p) => files[p]!.includes("§"))!;
  const before = files[path]!.split("§")[0]!.split("\n");
  const deps = makeMemoryDeps({ ...files, [path]: files[path]!.replace("§", "") });
  const grepFiles: typeof deps.grepFiles = async (commit, word, signal) => {
    if (word === failsFor) throw new Error("git grep failed");
    return deps.grepFiles(commit, word, signal);
  };
  const payload = await runStep(
    { ...deps, grepFiles },
    { path, line: before.length, column: before.at(-1)!.length, direction },
  );
  return allEdges(payload, direction).map((e) => `${e.targetSymbol} ${e.confidence}`);
};

void test("a method's callers are those of its own type", async () => {
  const ts = "class Other { fetch(zz: any) {} }\nclass Client { fetch(§id: any) {} }\n";
  const call =
    "function run(o: Other, c: Client, u: any) { o.fetch(1); c.fetch(2); u.fetch(3); }\n";
  assert.deepEqual(await passedTo({ "a.ts": ts + call }), ["2 exact", "3 heuristic"]);
  assert.deepEqual(
    await passedTo({
      "a.ts": ts.replaceAll("class", "export class"),
      "b.ts": `import { Other, Client } from "./a";\n${call}`,
    }),
    ["2 exact", "3 heuristic"],
  );
  const own =
    "class Other { fetch(zz: any) {} run() { this.fetch(1); } }\nclass Client { fetch(§id: any) {} run() { this.fetch(2); } }\n";
  assert.deepEqual(await passedTo({ "a.ts": own }), ["2 exact"]);
  const files: Record<string, string>[] = [
    {
      "a.py":
        "class Other:\n    def fetch(self, zz): pass\n    def go(self): self.fetch(0)\nclass Client:\n    def fetch(self, §id): pass\ndef run(o: Other):\n    o.fetch(1)\n    c = Client()\n    c.fetch(2)\n",
    },
    {
      "a.go":
        "package p\ntype other struct{}\nfunc (o *other) fetch(zz int) {}\ntype client struct{}\nfunc (c *client) fetch(§id int) {}\nfunc run(o *other, c *client) {\n\to.fetch(1)\n\tc.fetch(2)\n}\n",
    },
    {
      "a.rs":
        "struct Other;\nimpl Other { fn fetch(&self, zz: u8) {} }\nstruct Client;\nimpl Client { fn fetch(&self, §id: u8) {} }\nfn run(o: Other, c: Client) {\n    o.fetch(1);\n    c.fetch(2);\n}\n",
    },
  ];
  for (const f of files) assert.deepEqual(await passedTo(f), ["2 exact"], Object.keys(f)[0]);
  // One call gives values of both types.
  const both =
    "package p\ntype other struct{}\nfunc (o *other) fetch(zz int) {}\ntype client struct{}\nfunc (c *client) fetch(§id int) {}\nfunc both() (*other, *client) { return nil, nil }\nfunc run() {\n\to, c := both()\n\to.fetch(1)\n\tc.fetch(2)\n}\n";
  assert.deepEqual(await passedTo({ "a.go": both }), ["2 exact"]);
  // What it returns goes to the same callers.
  const returned =
    "class Other { get() { return 1; } }\nclass Client { get() { const §v = 2; return v; } }\nfunction run(o: Other, c: Client) { const a = o.get(); const b = c.get(); }\n";
  assert.deepEqual(await passedTo({ "a.ts": returned }, "down"), ["b exact"]);
});

void test("a call that may reach the method by another type stays a guess", async () => {
  const guess = ["1 heuristic"];
  const run = "function run(s: S) { s.fetch(1); }\n";
  const s = "class S { fetch(q: any) {} }\n";
  const client = "class Client { fetch(§id: any) {} }\n";
  for (const code of [
    `interface S { fetch(q: any): void }\n${client}`,
    `type S = { fetch(q: any): void };\n${client}`,
    `${s}class M extends S {}\n${client.replace("Client", "Client extends M")}`,
    `${s}function mix(b: any) { return b; }\n${client.replace("Client", "Client extends mix(S)")}`,
    `${s}function mix(): any {}\n${client.replace("Client", "Client extends mix()")}`,
    // It inherits the method, and a field may hold it.
    `${client}class S extends Client {}\n`,
    `class S { fetch: (q: any) => void }\n${client}`,
  ]) {
    assert.deepEqual(await passedTo({ "a.ts": code + run }), guess, code);
  }
  // `S` may add an overload to the method, or a static one of its name.
  const overrides = `${client}class S extends Client { static fetch(q: any) {} }\n${run}`;
  assert.deepEqual(await passedTo({ "a.ts": overrides }), guess);
  const elsewhere = `import { Z } from "zlib";\n${s}${client.replace("Client", "Client extends Z")}${run}`;
  assert.deepEqual(await passedTo({ "a.ts": elsewhere }), []);
  // Which `S` is meant isn't said.
  const two = { "b.ts": `export ${s}`, "c.ts": `export ${s}`, "a.ts": client + run };
  assert.deepEqual(await passedTo(two), guess);
  // What can't be searched, or is in too many files, isn't ruled out.
  const base = {
    "a.ts": `import { M } from "./m";\n${client.replace("Client", "Client extends M")}`,
    "m.ts": "export class M {}\n",
    "s.ts": s + run,
  };
  assert.deepEqual(await passedTo(base), []);
  assert.deepEqual(await passedTo({ "a.ts": s + client + run }), []);
  assert.deepEqual(await passedTo({ "a.ts": s + client + run }, "up", "Client"), guess);
  const lost = { "a.ts": s + client.replace("Client", "Client extends M") + run };
  assert.deepEqual(await passedTo(lost), []);
  assert.deepEqual(await passedTo(lost, "up", "M"), guess);
  const many = Array.from({ length: 48 }, (_, i) => [`m${i}.ts`, "// Client\n"] as const);
  assert.deepEqual(
    await passedTo({ "a.ts": s + client + run, ...Object.fromEntries(many) }),
    guess,
  );
  const py = "def run(s: S):\n    s.fetch(1)\n";
  const pyClient = "class Client:\n    def fetch(self, §id): pass\n";
  const pyS = "class S:\n    def fetch(self, q): pass\n";
  for (const code of [
    pyS.replace("S:", "S(Protocol):") + pyClient,
    pyS + pyClient.replace("Client", "Client(S, metaclass=M)"),
    `${pyS}${pyClient}class Both(Client, S): pass\n`,
    `${pyS}${pyClient}class More(Client): pass\nclass Both(More, S): pass\n`,
  ]) {
    assert.deepEqual(await passedTo({ "a.py": code + py }), guess, code);
  }
  const meta = pyS + pyClient.replace("Client", "Client(metaclass=S)");
  assert.deepEqual(await passedTo({ "a.py": meta + py }), []);
  assert.deepEqual(
    await passedTo({
      "a.py": pyClient,
      "b.py": `import sdk\n${pyS}${py}`,
      "c.py": "import a\nimport b\nclass Both(a.Client, b.S): pass\n",
    }),
    guess,
  );
  const java = (bases: string): Record<string, string> => ({
    "A.java": `class S { void fetch(int q) {} }\ninterface I { void fetch(int q); }\nclass Client${bases} { void fetch(int §id) {} }\nclass R { void run(S s, I i) { s.fetch(1); i.fetch(2); } }\n`,
  });
  assert.deepEqual(await passedTo(java(" extends S implements I")), ["1 heuristic", "2 heuristic"]);
  assert.deepEqual(await passedTo(java("")), ["2 heuristic"]);
  const overloads =
    "class Client { void fetch(int §id) {} void fetch(String s) {} }\nclass R { void run(Client c) { c.fetch(1); } }\n";
  assert.deepEqual(await passedTo({ "A.java": overloads }), guess);
});

void test("a call is left out only if all that shows it was read", async () => {
  const py = (name: string, param: string): string =>
    `class ${name}:\n    def fetch(self, ${param}): pass\n`;
  // Two types of one name, in either order.
  const calls = ["cb = b.Client()\ncb.fetch(2)\n", "ca = a.Client()\nca.fetch(1)\n"];
  for (const order of [calls, calls.toReversed()]) {
    const files = {
      "a.py": py("Client", "§id"),
      "b.py": py("Client", "zz"),
      "run.py": `import a\nimport b\n${order.join("")}`,
    };
    assert.deepEqual(await passedTo(files), ["1 exact"]);
  }
  // Java's `Child.fetch(String)` leaves `fetch(int)` as it is.
  const inherited =
    "class Base { void fetch(int §id) {} }\nclass Child extends Base { void fetch(String key) {} }\nclass R { void run(Child c) { c.fetch(1); } }\n";
  assert.deepEqual(await passedTo({ "A.java": inherited }), ["1 heuristic"]);
  const child = inherited.replace("§", "").replace("String key", "String §key");
  assert.deepEqual(await passedTo({ "A.java": child }), ["1 heuristic"]);
  assert.deepEqual(await passedTo({ "A.java": child.replace("fetch(int", "get(int") }), [
    "1 exact",
  ]);
  const alone = child.replace(/^.*class Base \{.*\n/m, "");
  assert.notEqual(alone, child);
  const broken = { "Base.java": "class Base { void get() {} }\nclass {{" };
  assert.deepEqual(await passedTo({ "A.java": alone, ...broken }), ["1 heuristic"]);
  // So may a class from outside the project.
  const outer = "import java.util.ArrayList;\n" + alone.replace(/extends \w+/, "extends ArrayList");
  assert.deepEqual(await passedTo({ "A.java": outer }), ["1 heuristic"]);
  // Where a name has one method, the class's own replaces what it inherits.
  const override = `class Base { fetch(q: any) {} }
class Client extends Base { fetch(§id: any) {} }
function run(c: Client) { c.fetch(1); }\n`;
  assert.deepEqual(await passedTo({ "a.ts": override }), ["1 exact"]);

  // `this` and `self` are of the class only where its method declares them.
  const client = "class Client { fetch(§id) {} }\n";
  const inOther = (body: string): Promise<string[]> =>
    passedTo({ "a.js": `${client}class Other { fetch(q) {} run() { ${body} } }\n` });
  assert.deepEqual(await inOther("(() => this.fetch(1))();"), []);
  assert.notDeepEqual(await inOther("function f() { this.fetch(1); }"), []);
  assert.notDeepEqual(await inOther("return { go() { this.fetch(1); } };"), []);
  assert.notDeepEqual(await inOther("const self = make(); self.fetch(1);"), []);
  const inPy = (body: string): Promise<string[]> =>
    passedTo({ "a.py": `${py("Client", "§id")}${py("Other", "q")}    def run(self):\n${body}` });
  assert.deepEqual(await inPy("        self.fetch(1)\n"), []);
  assert.deepEqual(await inPy("        def go(): self.fetch(1)\n"), []);
  assert.notDeepEqual(await inPy("        def go(self): self.fetch(1)\n"), []);
  assert.notDeepEqual(
    await inPy("        pass\n    @staticmethod\n    def go(self): self.fetch(1)\n"),
    [],
  );
  assert.notDeepEqual(
    await inPy(
      "        pass\n    @wrap\n    @builtins.staticmethod\n    def go(self): self.fetch(1)\n",
    ),
    [],
  );
  assert.notDeepEqual(await inPy("        self = make()\n        self.fetch(1)\n"), []);

  const guess = ["1 heuristic"];
  const mine = { "a.py": py("Client", "§id") };
  const run = "def run(o: Other):\n    o.fetch(1)\n";
  const theirs = { "b.py": `${py("Other", "q")}${run}` };
  const both = (head: string, bases: string): Promise<string[]> =>
    passedTo({
      ...mine,
      ...theirs,
      "c.py": `${head}from b import Other\nclass Both(${bases}): pass\n`,
    });
  assert.deepEqual(await passedTo({ ...mine, ...theirs }), []);
  assert.deepEqual(await both("from a import Client as Mixin\n", "Mixin, Other"), guess);
  assert.deepEqual(await both("from a import Client\nMixin = Client\n", "Mixin, Other"), guess);
  assert.deepEqual(await both("from a import Client\n", "Client, make(Other)"), guess);
  const renamed = (as: string, from = ""): Promise<string[]> =>
    passedTo({
      ...mine,
      ...theirs,
      "api.py": as,
      "c.py": `from api import ${from}Mixin\nfrom b import Other\nclass Both(Mixin, Other): pass\n`,
    });
  assert.deepEqual(await renamed("from a import Client as Mixin\n"), guess);
  assert.deepEqual(await renamed("import a\nMixin = a.Client\n"), guess);
  assert.deepEqual(await renamed("from a import Client as Mix\n", "Mix as "), guess);
  assert.deepEqual(await renamed("from a import Client\nMixin: TypeAlias = Client\n"), guess);
  assert.deepEqual(await renamed("from a import Client\nMixin = (Client)\n"), guess);
  assert.deepEqual(await renamed("class Mixin: pass\n"), []);
  // A file that breaks off may say more.
  const cutOff =
    "from a import Client\nfrom b import Other\nclass Both(Client, Other):\n    value = (\n";
  assert.deepEqual(await passedTo({ ...mine, ...theirs, "c.py": cutOff }), guess);
  const kept = "from a import Client\nclass Mixin:\n    def __init__(Mixin): Mixin.kind = Client\n";
  assert.deepEqual(await renamed(kept), []);
  const reexport = {
    "a.ts": "export class Client { fetch(§id) {} }\n",
    "b.ts": "export class Other { fetch(q) {} }\nfunction run(o: Other) { o.fetch(1); }\n",
    "i.ts": 'export { Client as Mixin } from "./a";\n',
    "c.ts":
      'import { Mixin } from "./i";\nimport { Other } from "./b";\nclass Both extends Other implements Mixin {}\n',
  };
  assert.deepEqual(await passedTo(reexport), guess);
  const aliased =
    'import { Client } from "./a";\ntype Mixin = Client;\nclass Other implements Mixin { fetch(q) {} }\nfunction run(o: Other) { o.fetch(1); }\n';
  assert.deepEqual(await passedTo({ "a.ts": reexport["a.ts"], "b.ts": aliased }), guess);
  // The same where names aren't resolved by scope, for either of the two classes.
  const cs = (rename: string, bases: string): Promise<string[]> =>
    passedTo({
      "a.cs": "interface Client { void Fetch(int §id) {} }\n",
      "b.cs":
        "class Other { public void Fetch(int q) {} }\nclass R { void Run(Other o) { o.Fetch(1); } }\n",
      "c.cs": `${rename}class Both : ${bases} {}\n`,
    });
  assert.deepEqual(await cs("using Mix = Client;\n", "Other, Mix"), guess);
  assert.deepEqual(await cs("using Oth = Other;\n", "Oth, Client"), guess);
  assert.deepEqual(await cs("", "Client"), []);
  const php = (use: string, name: string): Promise<string[]> =>
    passedTo({
      "a.php": "<?php\ninterface Client { function fetch(§$id); }\n",
      "b.php":
        "<?php\nclass Other { function fetch($q) {}\n function go() { $this->fetch(1); } }\n",
      "c.php": `<?php\n${use}class Both extends Other implements ${name} {}\n`,
    });
  assert.deepEqual(await php("use Client as Mix;\n", "Mix"), guess);
  // `a.Client` isn't the `Client` that is imported by name.
  const qualified = {
    ...mine,
    "b.py": py("Other", "q"),
    "c.py":
      "import a\nfrom b import Other as Client\nclass Both(a.Client, Client): pass\ndef run(o: Client):\n    o.fetch(1)\n",
  };
  assert.deepEqual(await passedTo(qualified), guess);
  assert.deepEqual(await both("from a import Client\n", "Base[Client], Other"), []);
  // A line that is too long to parse may hold the class.
  const long = `from a import Client\nx = "${"x".repeat(3000)}"\n`;
  assert.deepEqual(await both(long, "object"), guess);
  assert.deepEqual(await both("from a import Client\nx = = (\n", "object"), guess);
  assert.deepEqual(await passedTo({ ...mine, ...theirs, "CHANGES.md": "# Client\n" }), []);

  // The method may be given another function to call.
  for (const other of [
    `${py("Other", "q")}    def __init__(self, f): self.fetch = f.fetch\n`,
    "class Other:\n    @property\n    def fetch(self): return make()\n",
    "from typing import Protocol as P\nclass Other(P):\n    def fetch(self, q): ...\n",
  ]) {
    assert.deepEqual(await passedTo({ ...mine, "b.py": other + run }), guess, other);
  }
  const set =
    "from a import Client\nfrom b import Other\no = Other()\no.fetch = Client().fetch\no.fetch(1)\n";
  assert.deepEqual(await passedTo({ ...mine, "b.py": py("Other", "q"), "c.py": set }), guess);
  const unread = `${set.replace(/o\.fetch = .*\n/, "")}def (:\n`;
  assert.deepEqual(await passedTo({ ...mine, "b.py": py("Other", "q"), "c.py": unread }), guess);
  const getter = `${client}class Other { get fetch() { return make(); } }\nfunction run(o: Other) { o.fetch(1); }\n`;
  assert.deepEqual(await passedTo({ "a.ts": getter }), guess);
  // `Other.create()` is only taken to give an `Other`.
  const made = `${py("Other", "q")}o = Other.create()\no.fetch(1)\n`;
  assert.deepEqual(await passedTo({ ...mine, "b.py": made }), guess);
  const use = { "c.py": "from b import o\no.fetch(1)\n" };
  const lib = (value: string): string => `${py("Other", "q")}o = ${value}\n`;
  assert.deepEqual(await passedTo({ ...mine, ...use, "b.py": lib("Other.create()") }), guess);
  assert.deepEqual(await passedTo({ ...mine, ...use, "b.py": lib("Other()") }), []);
  // One of two assignments may be the unsure one, whichever comes first.
  const either = (one: string, two: string): Promise<string[]> =>
    passedTo({
      "a.ts": `${client}class Other { static create() { return make(); }\n fetch(q) {} }
function run(flag) {
  let o = ${one};
  if (flag) o = ${two};
  o.fetch(1);
}\n`,
    });
  assert.deepEqual(await either("new Other()", "Other.create()"), guess);
  assert.deepEqual(await either("Other.create()", "new Other()"), guess);
  assert.deepEqual(await either("new Other()", "new Other()"), []);
  // A member may be set by a key, and by a function.
  const inTs = (change: string, inClass = ""): Promise<string[]> =>
    passedTo({
      "a.ts": `${client}class Other { fetch(q: any) {} ${inClass} }\nconst o = new Other();\n${change}\no.fetch(1);\n`,
    });
  for (const change of [
    'o["fetch"] = f;',
    "o[key] = f;",
    "(o as any)[key] = f;",
    "o![key] = f;",
    "Object.assign(o, { fetch: f });",
    "Object.assign(o, { fetch });",
    'Object.assign(o as any, { "fetch": f });',
    "Object.assign(o, { fetch() {} });",
    "Object.assign(o, {}, more);",
    "Object.assign(o, { ...more });",
    "Object.assign(o, more);",
    "Object.assign(o, { other: f }, { fetch: f });",
    'Object.assign(o, "x", { fetch });',
    "Object.assign(...all);",
    "Object.assign(o, ...more);",
    "const alias = o; Object.assign(alias, { [key]: f });",
    'Object.defineProperty(Other.prototype, "fetch", { value: f });',
    "Object.defineProperty(o, key, { value: f });",
    "Object.defineProperties(o, { fetch: { value: f } });",
  ]) {
    assert.deepEqual(await inTs(change), guess, change);
  }
  assert.deepEqual(await inTs("", "constructor(m: any) { (this as any)[key] = m; }"), guess);
  for (const change of [
    'o["other"] = f;',
    "o[0] = f;",
    "Object.assign(o, { other: f });",
    "Object.assign(o, { other() {} });",
    "Object.assign(o, { /* why */ other: f });",
    'location.assign("/settings");',
    'Object.defineProperty(o, "other", { value: f });',
    "x = o[key];",
  ]) {
    assert.deepEqual(await inTs(change), [], change);
  }
  // The class's own file may replace it too.
  const inOwn = "export class Other { fetch(q) {} constructor(m) { Object.assign(this, m); } }\n";
  const useOther = 'import { Other } from "./b";\nconst o = new Other();\no.fetch(1);\n';
  const apart = { "a.ts": `export ${client}`, "c.ts": useOther };
  assert.deepEqual(await passedTo({ ...apart, "b.ts": inOwn }), guess);
  assert.deepEqual(
    await passedTo({ ...apart, "b.ts": inOwn.replace(/constructor.*?\} /, "") }),
    [],
  );
  const renamedOther = `import { Other as Service } from "./b";
const o = new Service();
Object.assign(Service.prototype, { fetch: f });
o.fetch(1);\n`;
  const others = { "a.ts": `export ${client}`, "b.ts": "export class Other { fetch(q) {} }\n" };
  assert.deepEqual(await passedTo({ ...others, "c.ts": renamedOther }), guess);
  const service = (name: string): Promise<string[]> =>
    passedTo({
      ...mine,
      "b.py": py("Other", "q"),
      "c.py": `from b import Other as Service\no = Service()\nsetattr(Service, ${name}, f)\no.fetch(1)\n`,
    });
  assert.deepEqual(await service('"fetch"'), guess);
  assert.deepEqual(await service("name"), guess);
  assert.deepEqual(await service('"other"'), []);
  const news =
    "struct Other;\nimpl Other { fn new() -> Self { Other } fn fetch(&self, zz: u8) {} }\nstruct Client;\nimpl Client { fn new() -> Self { Client } fn fetch(&self, §id: u8) {} }\nfn run() {\n    let o = Other::new();\n    let c = Client::new();\n    o.fetch(1);\n    c.fetch(2);\n}\n";
  assert.deepEqual(await passedTo({ "a.rs": news }), ["2 exact"]);
  // What a variable of another file holds may extend anything.
  const mixed = {
    "a.ts": `import { Mixed } from "./m";\n${client.replace("Client", "Client extends Mixed")}`,
    "m.ts": "export const Mixed = make();\n",
    "o.ts": "class Other { fetch(q: any) {} }\nfunction run(o: Other) { o.fetch(1); }\n",
  };
  assert.deepEqual(await passedTo(mixed), guess);
  assert.deepEqual(await passedTo({ ...mixed, "m.ts": "export class Mixed {}\n" }), []);
  // A type argument isn't a base.
  const generic = `class Other { fetch(q: any) {} }\nclass Model<T> {}\n${client.replace("Client", "Client extends Model<Other>")}function run(o: Other) { o.fetch(1); }\n`;
  assert.deepEqual(await passedTo({ "a.ts": generic }), []);
});

void test("a type needs no capital", async () => {
  const go = (body: string): Record<string, string> => ({
    "a.go": `package p\n${GO_TYPES}${body}`,
  });
  const py = (body: string): Record<string, string> => ({ "a.py": PY_TYPES + body });
  for (const files of [
    go("func run(c *client, §x int) {\n\tc.fetch(x)\n}\n"),
    go("func run(§x int) {\n\tc := &client{}\n\tc.fetch(x)\n}\n"),
    go("func run(§x int) {\n\td, c := &other{}, &client{}\n\tc.fetch(x)\n}\n"),
    go("func run(c *client, §x int) {\n\t(*client).fetch(c, x)\n}\n"),
    {
      "b.go": `package p\n${GO_TYPES}`,
      "a.go": "package p\nfunc run(c *client, §x int) {\n\tc.fetch(x)\n}\n",
    },
    py("def run(§x):\n    c = client()\n    c.fetch(x)\n"),
    py("def run(c: client, §x):\n    c.fetch(x)\n"),
    {
      "a.ts": `${TS_TYPES.replace("Client", "client")}function run(§x: any) { const c = new client(); c.fetch(x); }`,
    },
    {
      "a.rs":
        "struct Other;\nimpl Other { fn fetch(&self, zz: u8) {} }\nstruct Client {}\nimpl Client { fn fetch(&self, id: u8) {} }\nfn run(§x: u8) {\n    let c = Client {};\n    c.fetch(x);\n}",
    },
  ]) {
    assert.deepEqual(await calledFrom(files), ["id exact"], JSON.stringify(files));
  }
});

void test("an imported value has the type it is declared with", async () => {
  for (const name of ["api", "API"]) {
    const use = `import { ${name} } from "./b";\nfunction run(§x: any) { ${name}.fetch(x); }`;
    const ts = (code: string): Record<string, string> => ({ "b.ts": TS_TYPES + code, "a.ts": use });
    assert.deepEqual(await calledFrom(ts(`export const ${name} = new Client();`)), ["id exact"]);
    const declared = `export let ${name}: Client;\n${name} = new Client();`;
    // Its type is known, but the lookup of a name assigned to twice is a guess.
    assert.deepEqual(await calledFrom(ts(declared)), ["id heuristic"]);
    const py = {
      "b.py": `${PY_TYPES}${name} = client()\n`,
      "a.py": `from b import ${name}\ndef run(§x):\n    ${name}.fetch(x)\n`,
    };
    assert.deepEqual(await calledFrom(py), ["id exact"]);
    // What is assigned later may be of another type.
    assert.deepEqual(
      await calledFrom(ts(`export let ${name} = new Client();\n${name} = new Other();`)),
      EITHER,
    );
  }
});

void test("a call's result has the type that the function returns", async () => {
  const ts = (code: string): Record<string, string> => ({
    "a.ts": `${TS_TYPES}${code}\nfunction run(§x: any) { const c = make(); c.fetch(x); }`,
  });
  assert.deepEqual(await calledFrom(ts("function make(): Client {}")), ["id exact"]);
  assert.deepEqual(await calledFrom(ts("const make = (): Client => null;")), ["id exact"]);
  assert.deepEqual(await calledFrom(ts("function make(): Client | null {}")), ["id exact"]);
  assert.deepEqual(await calledFrom(ts("function make(): Client | Other {}")), EITHER);
  assert.deepEqual(await calledFrom(ts("function make() {}")), EITHER);
  // A value isn't what calling it gives.
  assert.deepEqual(await calledFrom(ts("const make = new Client();")), EITHER);
  const go = (results: string, names: string): Record<string, string> => ({
    "a.go": `package p\n${GO_TYPES}func open() ${results} { return }\nfunc run(§x int) {\n\t${names} := open()\n\tc.fetch(x)\n}\n`,
  });
  assert.deepEqual(await calledFrom(go("(*client, error)", "c, err")), ["id exact"]);
  assert.deepEqual(await calledFrom(go("(*client, *other)", "d, c")), ["zz exact"]);
  assert.deepEqual(await calledFrom(go("(a, b *client, o *other)", "d, c, e")), ["id exact"]);
});

void test("a factory's owner has to be a type to be that of its result", async () => {
  const call = "function run(§x: any) { const c = Db.create(); c.fetch(x); }";
  assert.deepEqual(
    await calledFrom({ "a.ts": `${TS_TYPES}const Db = new Client();\n${call}` }),
    EITHER,
  );
  assert.deepEqual(
    await calledFrom({
      "a.ts": `${TS_TYPES}class Db {\n static create() {}\n fetch(no: any) {}\n}\n${call.replace("; c", ";\n c")}`,
    }),
    ["no exact"],
  );
});

void test("a type is looked up from the file that names it", async () => {
  const use = 'import { api } from "./b";\nfunction run(§x: any) { api.fetch(x); }';
  const instance = "export const api = new Client();";
  const calledIn = (imported: string, exported: string, hidden = ""): Promise<string[]> =>
    calledFrom({
      "a.ts": use,
      "b.ts": `import { ${imported} } from "./c";\n${hidden}${instance}`,
      "c.ts": TS_TYPES.replace("class Client", `export class ${exported}`),
    });
  assert.deepEqual(await calledIn("Client", "Client"), ["id exact"]);
  assert.deepEqual(await calledIn("Pot as Client", "Pot"), ["id exact"]);
  // `b.ts` has another `Client`, which isn't the one that `api` is of.
  const hidden = "function f() { class Client { fetch(no: any) {} } }\n";
  assert.deepEqual(await calledIn("Client", "Client", hidden), ["id heuristic"]);
  // A Go function without a package is one of the folder.
  const go = {
    "a.go": "package p\nfunc run(§x int) {\n\tc := open()\n\tc.fetch(x)\n}\n",
    "b.go": `package p\n${GO_TYPES}func open() *client { return nil }\n`,
  };
  assert.deepEqual(await calledFrom(go), ["id exact"]);
  const unsaid = "package q\nfunc open() string { return s }\n";
  assert.deepEqual(await calledFrom({ ...go, "q/c.go": unsaid }), ["id exact"]);
  const method = "package p\nfunc (o *other) open() *other { return o }\n";
  assert.deepEqual(await calledFrom({ ...go, "d.go": method }), ["id exact"]);
  // Elsewhere, functions only share the name, and one of the two doesn't say what it returns.
  const far = { "r/a.go": go["a.go"], "b.go": go["b.go"], "q/c.go": unsaid };
  assert.deepEqual(await calledFrom(far), EITHER);
  // A name that leads back to itself has no type.
  assert.deepEqual(
    await calledFrom({
      "a.ts": `${TS_TYPES}const c: c = null;\nfunction run(§x: any) { c.fetch(x); }`,
    }),
    EITHER,
  );
});

void test("a variable has the type of what it was last assigned", async () => {
  const ts = (body: string): Promise<string[]> =>
    calledFrom({
      "a.ts": `${TS_TYPES}function make(): Client {}\nfunction run(§x: any, y: any) {\n${body}\n}`,
    });
  const py = (...lines: string[]): Promise<string[]> =>
    calledFrom({ "a.py": `${PY_TYPES}def run(§x, y):\n    ${lines.join("\n    ")}\n` });
  assert.deepEqual(await ts("let c = make();\nc = new Other();\nc.fetch(x);"), ["zz exact"]);
  assert.deepEqual(await ts("let c = make();\nc.fetch(x);\nc = new Other();"), ["id exact"]);
  assert.deepEqual(await py("c = client()", "c = other()", "c.fetch(x)"), ["zz exact"]);
  assert.deepEqual(await py("c = y", "c = client()", "c.fetch(x)"), ["id exact"]);
  // Either may be the last.
  for (const body of [
    "let c = make();\nif (y) c = new Other();\nc.fetch(x);",
    "let c = make();\nif (y) c = new Other(); else c.fetch(x);",
    "let c = make();\nwhile (y) {\n  c.fetch(x);\n  c = new Other();\n}",
    "let c = make();\nconst f = () => c.fetch(x);\nc = new Other();",
  ]) {
    assert.deepEqual(await ts(body), EITHER, body);
  }
  for (const line of [
    "c ??= new Other();",
    "y && (c = new Other());",
    "[c] = [new Other()];",
    "({ c } = { c: new Other() });",
    "for (c of [new Other()]) y();",
  ]) {
    assert.deepEqual(await ts(`let c = make();\n${line}\nc.fetch(x);`), EITHER, line);
  }
  const again = "while (y) {\n  c = make();\n  c.fetch(x);\n  c = new Other();\n}";
  assert.deepEqual(await ts(`let c = new Other();\n${again}`), ["id exact"]);
  const twice = "var c = new Other();\nc = new Other();\nvar c = make();\nc.fetch(x);";
  assert.deepEqual(await ts(twice), ["id exact"]);
  // The method is called before the result is assigned.
  assert.deepEqual(await ts("let c = make();\nc = new Other(c.fetch(x));"), ["id exact"]);
  assert.deepEqual(await py("c = client()", "c = other(c.fetch(x))"), ["id exact"]);
  assert.deepEqual(await py("c = client()", "for c in y:", "    c.fetch(x)"), EITHER);
  assert.deepEqual(await ts("let c;\nif (y) c = new Client();\nc.fetch(x);"), ["id exact"]);
  // A parameter that is called may give anything, whatever class has its name.
  const called = `${PY_TYPES}def run(client, §x):\n    c = client()\n    c.fetch(x)\n`;
  assert.deepEqual(await calledFrom({ "a.py": called }), EITHER);
  // `null` has no methods, and another variable's assignments don't count.
  assert.deepEqual(await ts("let c = null;\nif (y) c = new Client();\nc.fetch(x);"), ["id exact"]);
  assert.deepEqual(await py("c = None", "if y:", "    c = client()", "c.fetch(x)"), ["id exact"]);
  const inner = "const c = make();\n{ let c = make(); c = new Other(); }\nc.fetch(x);";
  assert.deepEqual(await ts(inner), ["id exact"]);
  assert.deepEqual(await ts("let c: Client;\nc = y;\nc.fetch(x);"), ["id exact"]);
});

void test("a union has one type only if its other members have no methods", async () => {
  const third = "class Third { fetch(last: any) {} }\n";
  const typed = async (type: string): Promise<string[]> =>
    (
      await calledFrom({
        "a.ts": `${TS_TYPES}${third}function run(c: ${type}, §x: any) {\n c.fetch(x);\n}`,
      })
    ).filter((e) => /^(?:id|zz|last) /.test(e));
  const any = [...EITHER, "last heuristic"];
  assert.deepEqual(await typed("Client | Other | Third"), any);
  assert.deepEqual(await typed("Client | (Other | Third)"), any);
  assert.deepEqual(await typed("Client | { fetch(n: number): void }"), any);
  assert.deepEqual(await typed("Client | (null | undefined) | string | Client[]"), ["id exact"]);
});

void test("types that only share a name don't prove whose method is called", async () => {
  const use = "package p\nfunc run(c *client, §x int) {\n\tc.fetch(x)\n}\n";
  const type = "type client struct{}\n";
  const method = (param: string): string => `func (c *client) fetch(${param} int) {}\n`;
  const other = { "q/d.go": `package q\n${type}${method("no")}` };
  // The type's file doesn't have the method, but another one of its package does.
  const split = { "b.go": `package p\n${type}`, "c.go": `package p\n${method("id")}` };
  assert.deepEqual(await calledFrom({ "a.go": use, ...split, ...other }), ["id exact"]);
  const either = ["id heuristic", "no heuristic"];
  // Two files may have it, each for its own system.
  const systems = { "c_linux.go": split["c.go"], "c_windows.go": `package p\n${method("no")}` };
  assert.deepEqual(await calledFrom({ "a.go": use, "b.go": split["b.go"], ...systems }), either);
  // The one in the same folder is meant.
  const whole = { "b.go": `package p\n${type}${method("id")}` };
  assert.deepEqual(await calledFrom({ "a.go": use, ...whole, ...other }), ["id exact"]);

  // Of two elsewhere, the one without the method may be meant, and get it from another type.
  const far = { "r/a.go": use, "b.go": `package p\n${GO_TYPES}`, "q/d.go": `package q\n${type}` };
  assert.deepEqual(await calledFrom(far), EITHER);

  // A lookup that finds too many says so, also on the way to the type.
  const files: Record<string, string> = {
    "a.go": "package p\nfunc run(x int) {\n\tc := open()\n\tc.fetch(x)\n}\n",
    "b.go": "package p\nfunc open() *client { return nil }\n",
  };
  for (const q of ["q1", "q2", "q3", "q4", "q5"]) files[`${q}/a.go`] = other["q/d.go"];
  const payload = await runStep(makeMemoryDeps(files), {
    path: "a.go",
    line: 2,
    column: 9,
    direction: "down",
  });
  assert.equal(payload.complete, false);
  assert.equal(allEdges(payload, "down").length, 4);
  assert.deepEqual(
    payload.truncations?.map((t) => [t.scanned, t.total, t.nextLimit]),
    [[4, 5, 5]],
  );
});

void test("a Go name may be declared in any file of its folder", async () => {
  const lib = {
    "t.go": "package p\ntype client struct{}\nfunc newClient() *client { return nil }\n",
    "m.go": "package p\nfunc (c *client) fetch(id int) {}\n",
    "o.go": "package p\ntype other struct{}\nfunc (o *other) fetch(no int) {}\n",
  };
  const run = (body: string, api = "var api = &client{}"): Promise<string[]> =>
    calledFrom({ ...lib, "v.go": `package p\n${api}\n`, "a.go": `package p\n${body}` });
  const either = ["id heuristic", "no heuristic"];
  const plain = "func run(§x int) {\n\tapi.fetch(x)\n}\n";
  for (const api of ["var api = &client{}", "var api *client", "var api = newClient()"]) {
    assert.deepEqual(await run(plain, api), ["id exact"], api);
  }
  // That of another folder isn't meant.
  assert.deepEqual(
    await calledFrom({
      ...lib,
      "q/v.go": "package q\nvar api = &client{}\n",
      "a.go": `package p\n${plain}`,
    }),
    either,
  );
  // Nor is it where the function or an import gives the name to something else.
  for (const body of [
    "func run(§x int, v any) {\n\tswitch api := v.(type) {\n\tcase *other:\n\t\tapi.fetch(x)\n\t}\n}\n",
    "func run(§x int, ch chan *other) {\n\tselect {\n\tcase api := <-ch:\n\t\tapi.fetch(x)\n\t}\n}\n",
    "func run(§x int) (n int, api *other) {\n\tapi.fetch(x)\n\treturn\n}\n",
    "type T struct{}\nfunc (api *T) run(§x int) {\n\tfunc() { api.fetch(x) }()\n}\n",
    `import "x/api"\n${plain}`,
    `import (\n\tapi "x/y"\n)\n${plain}`,
  ]) {
    assert.deepEqual(await run(body), either, body);
  }
  // Up from the parameter, the callers of the other type are left out.
  const callers = {
    ...lib,
    "m.go": lib["m.go"].replace("id", "§id"),
    "v.go": "package p\nvar api = &client{}\nvar oth = &other{}\n",
    "a.go": "package p\nfunc run() {\n\tapi.fetch(1)\n\toth.fetch(2)\n}\n",
    // Embedding both types gives neither the other's method. The type is at the very end of the
    // file, where the grammar misses a line break.
    "u.go": "package p\ntype both struct {\n\t*client\n\t*other\n}\n",
  };
  assert.deepEqual(await passedTo(callers), ["1 exact"]);
});

void test("a folder alone doesn't prove what a Go name means", async () => {
  const types =
    "package p\ntype first struct{}\nfunc (*first) fetch(no int) {}\ntype second struct{}\nfunc (*second) fetch(id int) {}\nfunc pair() (*first, *second) { return nil, nil }\n";
  const from = async (files: Record<string, string>): Promise<string[]> =>
    (await calledFrom(files)).toSorted();
  const either = ["id heuristic", "no heuristic"];
  const run = (vars: string, body = "\tapi.fetch(x)\n", params = ""): Promise<string[]> =>
    from({
      "t.go": `${types}${vars}\n`,
      "a.go": `package p\nfunc run${params}(§x int) {\n${body}}\n`,
    });
  // Each of several names has its own value.
  for (const vars of [
    "var a, api = &first{}, &second{}",
    "var a, api = pair()",
    "var _, /* the */ api = pair()",
    "var a, api *second",
  ]) {
    assert.deepEqual(await run(vars), ["id exact"], vars);
  }
  const api = "var api = &second{}";
  assert.deepEqual(await run(api, "\tif api == nil {\n\t\treturn\n\t}\n\tapi.fetch(x)\n"), [
    "id exact",
  ]);
  assert.equal((await run(api, "\tapi.fetch(x)\n", "[api any]")).includes("id exact"), false);
  assert.deepEqual(await run(api, "\tapi = open()\n\tapi.fetch(x)\n"), either);

  // A field isn't a variable of the package, and an import may end with its version.
  const field = "type options struct {\n\tapi *second\n}";
  assert.deepEqual(await run(field), either);
  const versioned = (path: string): Promise<string[]> =>
    from({
      "t.go": `${types}${api}\n`,
      "a_test.go": `package p_test\nimport "${path}"\nfunc run(§x int) {\n\tapi.fetch(x)\n}\n`,
    });
  assert.deepEqual(await versioned("x/api/v2"), either);
  assert.deepEqual(await versioned("gopkg.in/api.v3"), either);

  // A type that embeds another may get the method from that, where its own isn't built.
  const embeds = {
    "t.go":
      "package p\ntype base struct{}\nfunc (*base) fetch(id int) {}\ntype client struct{ *base }\n",
    "a.go": "package p\nfunc run(c *client, §x int) {\n\tc.fetch(x)\n}\n",
  };
  const own = "func (*client) fetch(no int) {}\n";
  assert.deepEqual(await from({ ...embeds, "t_windows.go": `package p\n${own}` }), either);
  const fake = { "t_test.go": `package p_test\ntype client struct{}\n${own}` };
  assert.deepEqual(await from({ ...embeds, ...fake }), either);
  // So may one that is declared by another's name, but not a plain one.
  const declared = (type: string): Promise<string[]> =>
    from({
      ...embeds,
      "t.go": `package p\ntype base struct{}\nfunc (*base) fetch(id int) {}\ntype inner struct{ *base }\ntype client ${type}\n`,
      "t_windows.go": `package p\n${own}`,
    });
  for (const type of ["inner", "(struct{ *base })", "struct /* c */ { *base }"]) {
    assert.deepEqual(await declared(type), either, type);
  }
  for (const type of ["int", "func(int)", "struct{ b base }"]) {
    assert.deepEqual(await declared(type), ["no exact"], type);
  }
  // A type parameter stands for any type, whatever the package calls so.
  const generic = (head: string): Promise<string[]> =>
    from({
      "t.go": "package p\ntype client struct{}\n",
      "m.go": `package p\n${own}`,
      "a.go": `package p\ntype box[T any] struct{}\ntype other struct{}\nfunc (*other) fetch(id int) {}\n${head} {\n\tc.fetch(x)\n}\n`,
    });
  assert.deepEqual(await generic("func run[client any](c client, §x int)"), either);
  assert.deepEqual(await generic("func (b *box[client]) run(c client, §x int)"), either);
  assert.deepEqual(await generic("func run[T any](b box[client], c client, §x int)"), ["no exact"]);
  // The tests of `p_test` are a package of their own, in the same folder.
  const apart = {
    "t.go": `package p\ntype client struct{}\n${own}`,
    "a_test.go":
      "package p_test\ntype other struct{}\nfunc (*other) fetch(id int) {}\ntype client interface{ fetch(int) }\nfunc run(c client, §x int) {\n\tc.fetch(x)\n}\n",
  };
  assert.deepEqual(await from(apart), either);
  const inside = {
    ...apart,
    "a_test.go": "package p\nfunc run(c *client, §x int) {\n\tc.fetch(x)\n}\n",
    "b_test.go": "package p_test\ntype client struct{}\nfunc (*client) fetch(id int) {}\n",
  };
  assert.deepEqual(await from(inside), ["no exact"]);
  // What a test of `p_test` declares isn't the package's.
  const plain = {
    "a.go": embeds["a.go"],
    "t.go": "package p\ntype client struct{}\n",
    "m.go": "package p\nfunc (*client) fetch(id int) {}\n",
  };
  assert.deepEqual(await from({ ...plain, ...fake }), ["id exact"]);

  // A search that fails makes the trace incomplete, and doesn't end it.
  const files = { ...plain, "a.go": plain["a.go"].replace("§", "") };
  const deps = makeMemoryDeps(files);
  const payload = await runStep(
    {
      ...deps,
      grepFiles: async (commit, word, signal) => {
        if (word === "fetch") throw new Error("git grep failed");
        return deps.grepFiles(commit, word, signal);
      },
    },
    { path: "a.go", line: 2, column: 20, direction: "down" },
  );
  assert.equal(payload.complete, false);
});

void test("a type parameter is told from a type of the same name", async () => {
  const either = ["id heuristic", "no heuristic"];
  const from = async (files: Record<string, string>): Promise<string[]> =>
    (await calledFrom(files)).toSorted();
  // What a path ends in is the module's, whatever the function calls its type parameters.
  const ts = (made: string): Promise<string[]> =>
    from({
      "sdk.ts": "export class Client { fetch(id: any) {} }\n",
      "a.ts": `import * as sdk from "./sdk";\nclass Other { fetch(no: any) {} }\nfunction run<Client>(§x: any) { const c = ${made}; c.fetch(x); }\n`,
    });
  assert.deepEqual(await ts("new sdk.Client()"), ["id exact"]);
  const java = {
    "Client.java": "package sdk;\npublic class Client { public void fetch(int id) {} }\n",
    "Run.java":
      "class Other { void fetch(int no) {} }\nclass Run { <Client> void run(sdk.Client c, int §x) { c.fetch(x); } }\n",
  };
  assert.deepEqual(await from(java), ["id heuristic"]);

  const classes =
    "class Client:\n    def fetch(self, id): pass\nclass Other:\n    def fetch(self, no): pass\n";
  const python = (head: string): Promise<string[]> =>
    from({ "a.py": `${classes}${head}\n        c.fetch(x)\n` });
  for (const list of ["Client", "T, Client", "Client: Other", "*Client"]) {
    assert.deepEqual(await python(`def run[${list}](c: Client, §x):`), either, list);
  }
  assert.deepEqual(await python("class Box[Client]:\n    def run(self, c: Client, §x):"), either);
  for (const list of ["T", "T: Client"]) {
    assert.deepEqual(await python(`def run[${list}](c: Client, §x):`), ["id exact"], list);
  }
  // What `Optional` is given isn't a parameter that it declares.
  assert.deepEqual(await python("def run(c: Optional[Client], §x):"), ["id exact"]);
  assert.deepEqual(await python("def run[T](c: Optional[Client], §x):"), ["id exact"]);
  assert.deepEqual(await python("def run[Client](c: Optional[Client], §x):"), either);

  // Rust's `T::Client` is whatever `T` says.
  const rust = (type: string): Promise<string[]> =>
    from({
      "sdk.rs": "pub struct Client;\nimpl Client { pub fn fetch(&self, id: i32) {} }\n",
      "a.rs": `struct Other;\nimpl Other { fn fetch(&self, no: i32) {} }\nfn run<Client, T: Provider<Client = Client>>(c: ${type}, §x: i32) { c.fetch(x); }\n`,
    });
  assert.deepEqual(await rust("T::Client"), either);
  assert.deepEqual(await rust("sdk::Client"), ["id heuristic"]);
});

void test("a call through a field reaches the method of the field's type", async () => {
  const exact = ["id exact"];
  const either = ["id heuristic", "zz heuristic"];
  const from = async (files: Record<string, string>): Promise<string[]> =>
    (await calledFrom(files)).toSorted();

  const go = (types: string, call = "s.client", head = "(s *service) run"): Promise<string[]> =>
    from({
      "a.go": `package p\n${GO_TYPES}${types}\nfunc ${head}(§x int) {\n\t${call}.fetch(x)\n}\n`,
    });
  const service = "type service struct {\n\ta, client *client\n}";
  assert.deepEqual(await go(service), exact);
  assert.deepEqual(await go(service, "self.client", "(self *service) run"), exact);
  assert.deepEqual(
    await go(`${service}\ntype app struct{ svc service }`, "s.svc.client", "(s *app) run"),
    exact,
  );
  assert.deepEqual(
    await go("type service struct {\n\topts struct{ client *other }\n\tclient *client\n}"),
    exact,
  );
  for (const type of [
    "type base struct{ client *client }\ntype service struct{ base }",
    "type service struct{ client []client }",
    "type doer interface{ fetch(int) }\ntype service struct{ client doer }",
  ]) {
    assert.deepEqual(await go(type), either, type);
  }
  assert.deepEqual(await go(service, "s.client[0]"), either);

  const ts = (body: string): Promise<string[]> => from({ "a.ts": `${TS_TYPES}${body}\n` });
  const run = "run(§x: any) { this.client.fetch(x); }";
  for (const field of [
    "private client?: Client | null;",
    "client = new Client();",
    "constructor(private readonly client: Client) {}",
    "client; constructor() { this.client = new Client(); }",
  ]) {
    assert.deepEqual(await ts(`class S { ${field} ${run} }`), exact, field);
  }
  for (const field of [
    "client: any = new Client();",
    "client: Client | Other;",
    "client = new Client(); reset() { this.client = new Other(); }",
    "constructor(client: Client) {}",
    "opts: { client: Client };",
  ]) {
    assert.deepEqual(await ts(`class S { ${field} ${run} }`), either, field);
  }
  assert.deepEqual(await ts(`class S<Client> { client: Client; ${run} }`), either);
  assert.deepEqual(
    await ts("class S { client: Client; run(§x: any) { this[client].fetch(x); } }"),
    either,
  );
  assert.deepEqual(await ts(`class S { client: Client; make() { return { ${run} }; } }`), either);
  assert.deepEqual(
    await ts("interface S { client: Client }\nfunction run(s: S, §x: any) { s.client.fetch(x); }"),
    exact,
  );

  const python = (body: string): Promise<string[]> =>
    from({
      "a.py": `${PY_TYPES}class S:\n${body}    def run(self, §x):\n        self.api.fetch(x)\n`,
    });
  const init = "    def __init__(self, given: client, any=None):\n        self.api = ";
  assert.deepEqual(await python("    api: client\n"), exact);
  assert.deepEqual(await python(`${init}client()\n`), exact);
  assert.deepEqual(await python(`${init}given\n`), exact);
  assert.deepEqual(await python(`${init}any\n`), either);

  const java = `class Other { void fetch(int zz) {} }\nclass Client { void fetch(int id) {} }\n`;
  const inJava = "void run(int §x) { this.client.fetch(x); }";
  assert.deepEqual(
    await from({ "A.java": `${java}class S { Client a, client; ${inJava} }\n` }),
    exact,
  );
  assert.deepEqual(
    await from({ "A.java": `${java}record S(Client client) { ${inJava} }\n` }),
    exact,
  );

  // The type and its field may each be in a file of their own.
  assert.deepEqual(
    await from({
      "c.ts": "export class Client { fetch(id: any) {} }\n",
      "s.ts": 'import { Client } from "./c";\nexport class S { client: Client }\n',
      "a.ts":
        'import { S } from "./s";\nclass Other { fetch(zz: any) {} }\nfunction run(s: S, §x: any) { s.client.fetch(x); }\n',
    }),
    exact,
  );

  // Another type's method doesn't get the caller, unless only assignments say what the field holds.
  const other = "class Other { fetch(§zz: any) {} }\nclass Client { fetch(id: any) {} }\n";
  const callers = (field: string): Promise<string[]> =>
    passedTo({ "a.ts": `${other}class S { ${field} run(x: any) { this.client.fetch(x); } }\n` });
  assert.deepEqual(await callers("client: Client;"), []);
  assert.deepEqual(await callers("client = new Client();"), ["x heuristic"]);
});

void test("a field that may hold something else doesn't lose a caller", async () => {
  const either = ["id heuristic", "zz heuristic"];
  // What `run`'s argument may go to, and who calls the other class's method.
  const check = async (
    file: string,
    types: string,
    code: string,
    expected: { to?: string[]; from?: string[] } = {},
  ): Promise<void> => {
    const [to, from] = await Promise.all([
      calledFrom({ [file]: `${types}${code}` }),
      passedTo({ [file]: `${types.replace("zz", "§zz")}${code.replace("§", "")}` }),
    ]);
    assert.deepEqual(to.toSorted(), expected.to ?? either, code);
    assert.deepEqual(from, expected.from ?? ["x heuristic"], code);
  };
  const ts = (code: string, expected?: { to?: string[]; from?: string[] }): Promise<void> =>
    check("a.ts", TS_TYPES, `${code}\n`, expected);
  const run = "run(§x: any) { this.client.fetch(x); }";
  for (const write of [
    "Object.assign(this, { client })",
    "Object.assign(this, client)",
    'this["client"] = client',
    "({ client: this.client } = client)",
    "[this.client] = client",
    "const own = this; own.client = client",
  ]) {
    await ts(`class S { client = new Client(); constructor(client: any) { ${write}; } ${run} }`);
  }
  // What it is declared as doesn't outweigh another type that it is seen to get.
  const typed = `class S { client: Client = new Client(); ${run} }`;
  await ts(`${typed}\nconst s = new S(); s.client = new Other();`);
  await ts(typed, { to: ["id exact"], from: [] });
  // It may be one that can't be told.
  const open = { to: ["id heuristic"] };
  const s = "const s = new S();";
  for (const write of [
    "Object.assign(s, { client })",
    "Object.assign(s, options)",
    "s[key] = client",
    "({ client: s.client } = options)",
    "s.client = make()",
    "class T extends S { get client() { return make(); } }",
    "for (s.client of all) {}",
    "function set(make: any) { s.client = make(); }\nfunction make(): Client {}",
  ]) {
    await ts(`${typed}\n${s}\n${write};`, open);
  }
  // Either may replace a method of any object, so they keep the caller, but not set this field.
  for (const write of ["Object.assign({}, options)", "cache[key] = client"]) {
    await ts(`${typed}\n${s}\n${write}`, { to: ["id exact"] });
  }
  const sure = { to: ["id exact"], from: [] };
  for (const write of [
    "all.forEach((c) => { s.client = c; });",
    "function set(o: Client) { s.client = o; }",
    "function set(o: Client = new Client()) { s.client = o ?? new Client(); }",
    'import { shared } from "./b"; s.client = shared;',
    "let a = new Client(), b = a; function swap() { a = b; } s.client = b;",
    "s.client = make();\nfunction make(): Client {}",
    "class T { set(o: T) { o.client = new Other(); } }",
    "class B {}\nclass T extends B { client = new Other(); }",
  ]) {
    await ts(`${typed}\n${s}\n${write}`, sure);
  }
  // Nor can a value be told that can't be followed to where it comes from.
  for (const write of [
    "s.client = load().client",
    "s.client = (y, new Other());",
    `s.client = ${"y ? new Client() :\n".repeat(250)}new Other();`,
    "for (const c of all) s.client = c;",
    "s.client = this.client",
    "class T extends Client { attach() { s.client = this; } }",
    "s.client = { fetch: other.fetch };",
    "s.client = { ...s.client, fetch: other.fetch.bind(other) };",
    "const o: Client = { fetch: other.fetch }; s.client = o;",
    "const o = {} as Client; o.fetch = other.fetch; s.client = o;",
    "const { a: { o } = new Other() } = options; s.client = o;",
    "s.client = c; const c = new Client();",
    // What an object or a list holds may change at any time, whoever made it.
    ...[
      "const all = { o: new Client() };",
      "function set(all: Options) {",
      "class All { o: Client }\nfunction set(all: All) {",
    ].flatMap((start) =>
      [
        "s.client = all.o;",
        's.client = all["o"];',
        "s.client = all[0];",
        "s.client = all.a.o;",
        "const o: Client = all.o; s.client = o;",
        "const { o } = all; s.client = o;",
        "const { a: o } = all; s.client = o;",
        "const { o = new Client() } = all; s.client = o;",
        "const { a: { o } = { o: new Other() } } = all; s.client = o;",
        "const { x, ...rest } = all; s.client = rest.o;",
        "const [o] = all; s.client = o;",
        "all.o = make(); s.client = all.o;",
        "all.push(make()); s.client = all[0];",
      ].map((rest) => `${start} ${rest}${start.endsWith("{") ? " }" : ""}`),
    ),
    "function set({ o }: Options) { s.client = o; }",
    "function set({ a: { o } }: Options) { s.client = o; }",
    "function set([o]: Client[]) { s.client = o; }",
    "let all = { o: new Other() }; function set(a) { all = { o: a.o ?? all.o }; } s.client = all.o;",
  ]) {
    await ts(`${typed}\n${s}\n${write}`, open);
  }
  // It is seen to get another type, in whatever way.
  for (const write of [
    "s.client = make();\nfunction make(): Other {}",
    "s.client = given ?? new Other();",
    "const o = new Other(); s.client = o;",
    "function set(this: S) { this.client = new Other(); }",
    "class T extends S { client = new Other(); }",
    "class M extends S {}\nclass T extends M { client: Other; }",
    "type T = S;\nfunction set(t: T) { t.client = new Other(); }",
    "s.client = given ?? (y ? new Other() : new Client());",
    "s.client = y ? given || new Other() : new Client();",
    "s.client = y && new Other();",
    "let o: any; s.client = o = new Other();",
    "const o = y ? new Other() : new Client(); s.client = o;",
    "const o: Client = y ? new Other() : new Client(); s.client = o;",
    "let o: Client = new Client(); if (y) o = new Other(); s.client = o;",
    "function set(o: Client = new Other()) { s.client = o; }",
    "function set(o = new Other()) { s.client = o; }",
    "function set({ o = new Other() }: Options = {}) { s.client = o; }",
    "const { o = new Other() } = options; s.client = o;",
    "const { client: o = new Other() } = options; s.client = o;",
    "const [a, o = new Other()] = options; s.client = o;",
  ]) {
    await ts(`${typed}\n${s}\n${write}`);
  }
  // A base class runs on objects of this one, but its field is replaced.
  const derived = `class S extends B { client: Client = new Client(); ${run} }`;
  await ts(`class B { client: any; set() { this.client = new Other(); } }\n${derived}`);
  await ts(
    `class B { client: Client; }\nfunction set(b: B) { b.client = new Other(); }\n${derived}`,
  );
  await ts(`class B { client = new Other(); }\n${derived}`, sure);
  const setter = "class B { set() { this.client = new Other(); } }";
  await ts(`${setter}\n${derived.replace("extends B", "extends mix(B)")}`);
  await ts(
    `class B { client = new Other(); }\nclass S extends B { static client: Client; ${run} }`,
  );
  // A guess on the way stays one.
  const box = (body: string): string =>
    `class A { client: Client; }\nclass B { client: Client; ${body} }\nclass S { box: A = new A(); ${run.replace("this.", "this.box.")} }\nconst s = new S(); s.box = new B();`;
  await ts(box(""), sure);
  await ts(box("constructor() { Object.assign(this, { client: make() }); }"), open);
  const factory = TS_TYPES.replace(
    "fetch(id: any) {}",
    "fetch(id: any) {} static create(): Other {}",
  );
  await check("a.ts", factory, `class S { client: Client = Client.create(); ${run} }`, open);
  await check("a.ts", factory, `class S { client = Client.create(); ${run} }`, open);
  await ts(`class S { constructor(private client: Client = new Other()) {} ${run} }`);
  await ts(`class S { constructor(private client: Client = new Client()) {} ${run} }`, sure);

  // What a caller may give it instead of the default isn't known, however often it is read.
  await ts(`class S { client; constructor(o = new Client()) { this.client = o; } ${run} }`);
  await ts(
    `class S { client; constructor(o) { const c: Client = o; this.client = c; this.client = o; } ${run} }`,
  );

  // A line that is too long to be read may set it.
  const apart = (end: string): Promise<string[]> =>
    calledFrom({
      "c.ts": TS_TYPES.replaceAll("class", "export class"),
      "s.ts": `import { Client, Other } from "./c";\nexport class S { client: Client }\nexport const s = new S();\n${end}`,
      "a.ts": 'import { S } from "./s";\nfunction run(s: S, §x: any) { s.client.fetch(x); }\n',
    });
  assert.deepEqual(await apart(""), ["id exact"]);
  assert.deepEqual(
    (await apart(`s.client = new Other("${"x".repeat(3000)}");\n`)).toSorted(),
    either,
  );

  // What is said beside the field counts, wherever the call is.
  const beside = async (
    file: string,
    types: string,
    service: string,
    caller: string,
  ): Promise<{ to: string[]; from: string[]; back: number }> => {
    const ext = file.slice(file.lastIndexOf("."));
    const files = (inTypes: string, inCaller: string): Record<string, string> => ({
      [file]: inTypes,
      [`s${ext}`]: service,
      [`run${ext}`]: inCaller,
    });
    const plain = caller.replace("§", "");
    const [to, from, back] = await Promise.all([
      calledFrom(files(types, caller)),
      passedTo(files(types.replace("zz", "§zz"), plain)),
      passedTo(files(types.replace("return zz", "return §zz"), plain), "down"),
    ]);
    return { to: to.toSorted(), from, back: back.length };
  };
  const guessed = { to: either, from: ["x heuristic"], back: 1 };
  const kept = { to: ["id heuristic"], from: ["x heuristic"], back: 1 };
  const told = { to: ["id exact"], from: [], back: 0 };
  for (const [write, expected] of [
    ["", told],
    ["this.client.fetch = other.fetch;", kept],
    ["Object.assign(this.client, { fetch: other.fetch });", kept],
    ['Object.defineProperty(this.client, "fetch", { value: other.fetch });', kept],
    ["Object.assign(this.client, other);", kept],
    ["cache[key] = other;", { ...told, from: ["x heuristic"], back: 1 }],
    ["this.client.close = other.close;", told],
    ["this.client = other;", guessed],
  ] as const) {
    const got = await beside(
      "c.ts",
      "export class Client { fetch(id: any) { return id; } }\nexport class Other { fetch(zz: any) { return zz; } }\n",
      `import { Client, Other } from "./c";\nexport class S { client: Client = new Client(); constructor() { const other = new Other(); ${write} } }\n`,
      'import { S } from "./s";\nfunction run(s: S, §x: any) { const out = s.client.fetch(x); return out; }\n',
    );
    assert.deepEqual(got, expected, write);
  }
  for (const [write, expected] of [
    ["pass", told],
    ["self.client.fetch = Other().fetch", kept],
    ['setattr(self.client, "fetch", Other().fetch)', kept],
  ] as const) {
    const got = await beside(
      "c.py",
      "class Client:\n    def fetch(self, id):\n        return id\nclass Other:\n    def fetch(self, zz):\n        return zz\n",
      `from c import Client, Other\nclass S:\n    client: Client\n    def __init__(self):\n        ${write}\n`,
      "from s import S\ndef run(s: S, §x):\n    out = s.client.fetch(x)\n    return out\n",
    );
    assert.deepEqual(got, expected, write);
  }

  // A returned value goes back to the caller too.
  const returning = (param: string): string =>
    `class Client { fetch(id: any) { return id; } }\nclass Other { fetch(no: any) { return §no; } }\nclass S { client: Client; constructor(${param}) { this.client = client; } run(x: any) { return this.client.fetch(x); } }\n`;
  for (const [param, count] of [
    ["client: Client = new Other()", 1],
    ["{ client = new Other() }: { client?: Client } = {}", 1],
    ["{ client = new Client() }: { client?: Client } = {}", 1],
    ["{ client }: { client: Client }", 1],
    ["[client]: Client[]", 1],
    ["client: Client = new Client()", 0],
  ] as const) {
    assert.equal((await passedTo({ "a.ts": returning(param) }, "down")).length, count, param);
  }

  // What isn't known to be this field doesn't say of what type it is.
  const stub = "const stub: any = {}; stub.client = new Client();";
  await ts(`class B { client = new Other(); }\nclass S extends B { ${run} }\n${stub}`);
  await ts(`class S { get client() { return new Other(); } ${run} }\n${stub}`);
  await ts(`class S { client = new Client(); ${run} }\nstub.client = make();`);
  await ts(`${typed}\nclass T { client: Other; set() { this.client = new Other(); } }`, {
    to: ["id exact"],
    from: [],
  });

  await ts(`${typed}\nclass T extends S { set() { this.client = new Other(); } }`);

  // Two modules may each have a `Client`, and a function may be another file's.
  const files = (write: string): Record<string, string> => ({
    "a.ts": "export class Client { fetch(id: any) { return id; } }\n",
    "b.ts":
      "export class Client { fetch(no: any) { return §no; } }\nexport function make(): Client {}\n",
    "s.ts": `import * as a from "./a";\nimport * as b from "./b";\nimport { make } from "./b";\nclass S { client: a.Client = new a.Client(); run(x: any) { return this.client.fetch(x); } }\nconst s = new S();\n${write}\n`,
  });
  assert.deepEqual(await passedTo(files(""), "down"), []);
  for (const write of ["s.client = new b.Client();", "s.client = make();"]) {
    assert.equal((await passedTo(files(write), "down")).length, 1, write);
  }

  // `this` and `self` may be something else than the class around them.
  await ts(
    `class T { client = new Other(); }\nclass S { client: Client; run(this: T, §x: any) { this.client.fetch(x); } }`,
    { to: ["zz exact"] },
  );
  await ts("class S { client: Client; run(self: any, §x: any) { self.client.fetch(x); } }");
  const inClass = "class S:\n    api: client\n";
  for (const code of [
    `${inClass}    def run(self, §x):\n        self = get()\n        self.api.fetch(x)\n`,
    `${inClass}    def make(self):\n        def run(self, §x):\n            self.api.fetch(x)\n`,
    `class P:\n    api: other\n${inClass}    def run(self, cls, §x):\n        cls.api.fetch(x)\n`,
    `${inClass}    def __init__(self, given):\n        self.api = given or other()\n    def run(self, §x):\n        self.api.fetch(x)\n`,
    `${inClass}    @staticmethod\n    def run(self, §x):\n        self.api.fetch(x)\n`,
    `${inClass}    def __init__(self, given):\n        setattr(self, "api", other())\n    def run(self, §x):\n        self.api.fetch(x)\n`,
  ]) {
    const isSet = code.includes("setattr");
    await check("a.py", PY_TYPES, code, isSet ? open : {});
  }

  const inPython = `${inClass}    def run(self, §x):\n        self.api.fetch(x)\nclass P:\n    pass\n`;
  await check("a.py", PY_TYPES, `${inPython}p = P()\np.api = other()\n`, sure);
  await check("a.py", PY_TYPES, `${inPython}s = S()\ns.api = other()\n`);
  await check("a.py", PY_TYPES, `${inPython}s = S()\nfor s.api in [other()]:\n    pass\n`, open);
  for (const [given, expected] of [
    ["any=None", sure],
    ["any=client()", sure],
    ["any: client = other()", {}],
  ] as const) {
    const init = `    def __init__(self, ${given}):\n        self.api = any\n`;
    const code = `${inClass}${init}    def run(self, §x):\n        self.api.fetch(x)\n`;
    await check("a.py", PY_TYPES, code, expected);
  }
  for (const read of ["any.api", 'any["api"]', "any[0]"]) {
    for (const write of ["", `        ${read} = other()\n`]) {
      const init = `    def __init__(self, any: dict):\n${write}        self.api = ${read}\n`;
      const code = `${inClass}${init}    def run(self, §x):\n        self.api.fetch(x)\n`;
      await check("a.py", PY_TYPES, code, write.includes(".api") ? {} : open);
    }
  }
  for (const [set, expected] of [
    ["a, self.api = any", open],
    ["pair = (client(), other())\n        a, self.api = pair", open],
    ["(a, self.api) = any", open],
    ["self.api, = any", open],
    ["api, = any; self.api = api", open],
    ["a, (self.api, b) = any", open],
    ["a, (api, b) = any; self.api = api", open],
    ["*a, self.api = 1, client(), other()", open],
    ["a, *self.api = any", open],
    ["for a, self.api in any: pass", open],
    ["a, self.api = make()", open],
    ["self.api, = client(),", sure],
    ["a, self.api = other(), client()", sure],
    ["a, self.api = client(), other()", {}],
  ] as const) {
    const init = `    def __init__(self, any: client):\n        ${set}\n`;
    const code = `${inClass}${init}    def run(self, §x):\n        self.api.fetch(x)\n`;
    await check("a.py", PY_TYPES, code, expected);
  }
  const mixin = "class M:\n    def set(self):\n        self.api = other()\n";
  await check("a.py", PY_TYPES, `${inPython}${mixin}`, sure);
  await check("a.py", PY_TYPES, `${inPython}${mixin}class T(M, S):\n    pass\n`);

  const go = (results: string): string =>
    `type S struct {\n\tother *Other\n\tclient *Client\n}\nfunc open() (${results}) { return nil, nil }\nfunc (s *S) Open() {\n\ts.other, s.client = open()\n}\nfunc (s *S) run(§x int) {\n\ts.client.fetch(x)\n}\n`;
  const goTypes =
    "package p\ntype Other struct{}\nfunc (*Other) fetch(zz int) {}\ntype Client struct{}\nfunc (*Client) fetch(id int) {}\n";
  await check("a.go", goTypes, go("*Other, *Client"), sure);
  const swapped = go("*Client, *Other").replace("s.other, s.client", "s.client, s.other");
  await check("a.go", goTypes, swapped, sure);
  const tagged = go("*Other, *Client").replace("client *Client", 'client *Client `json:"client"`');
  await check("a.go", goTypes, tagged, sure);
  // This doesn't compile, so it isn't clear which is wrong.
  await check("a.go", goTypes, go("*Client, *Other"));

  // Two classes of one name have fields of their own.
  const two = `function a() { class S { client: Client; } }\nfunction b() {\n  class S { client = new Other(); ${run} }\n}`;
  await ts(two, { to: ["zz exact"] });
  const both = `${two}\nfunction c(s: S, §x: any) { s.client.fetch(x); }`.replace(
    "run(§x",
    "run(x",
  );
  await ts(both, { from: ["x heuristic", "x heuristic"] });
  await ts(
    `function a() { class S { client: Client; } } function b() { class S { client = new Other(); ${run} } }`,
  );
  await ts(
    "class S { client: Client; static get client() { return make(); } static run(§x: any) { this.client.fetch(x); } }",
  );
  await ts(
    "class S { client: Client; static client = make(); static run(§x: any) { this.client.fetch(x); } }",
  );
});

void test("a Go import says which package's type is meant", async () => {
  const pkg = (name: string, param: string): string =>
    `package ${name}\ntype Client struct{}\nfunc (*Client) Fetch(${param} int) {}\nfunc New() (*Client, error) { return nil, nil }\n`;
  const either = ["id heuristic", "no heuristic"];
  const run = async (
    path: string,
    { files = {}, body = "" }: { files?: Record<string, string>; body?: string } = {},
  ): Promise<string[]> =>
    (
      await calledFrom({
        "go.mod": "module example.com/m\n\ngo 1.22\n",
        "sdk/sdk.go": pkg("sdk", "id"),
        "old/old.go": pkg("old", "no"),
        "p/p.go": `package p\nimport "${path}"\nfunc run(${body ? "" : "c *sdk.Client, "}§x int) {\n${body}\tc.Fetch(x)\n}\n`,
        ...files,
      })
    ).toSorted();
  assert.deepEqual(await run("example.com/m/sdk"), ["id exact"]);
  assert.deepEqual(await run("example.com/m/sdk", { body: "\tc, err := sdk.New()\n" }), [
    "id exact",
  ]);
  assert.deepEqual(
    await run("example.com/m/sdk", { body: "\tsdk := open()\n\tc := sdk.New()\n" }),
    either,
  );
  const renamed =
    'package p\nimport api "example.com/m/sdk"\nfunc run(c *api.Client, §x int) {\n\tc.Fetch(x)\n}\n';
  assert.deepEqual(await run("", { files: { "p/p.go": renamed } }), ["id exact"]);
  // One from outside isn't the project's, even where a folder is called the same.
  assert.deepEqual(await run("other.org/sdk"), either);
  const another = pkg("old", "no").replaceAll("Client", "Other");
  assert.deepEqual(await run("other.org/sdk", { files: { "old/old.go": another } }), either);
  // Code may use a published copy of another module of the project.
  const inner = { "sdk/go.mod": "module in.org/s/sdk\n" };
  assert.deepEqual(await run("in.org/s/sdk", { files: inner }), ["id heuristic"]);
  // A `vendor` folder is only for the module it is in.
  const copy = pkg("sdk", "own");
  assert.deepEqual(await run("ext.org/sdk", { files: { "vendor/ext.org/sdk/a.go": copy } }), [
    "own exact",
  ]);
  const tools = { "tools/go.mod": "module t\n", "tools/vendor/ext.org/sdk/a.go": copy };
  assert.deepEqual(await run("ext.org/sdk", { files: tools }), [...either, "own heuristic"]);
  // A package may have another name than its folder, which the path of a second import has.
  const versioned = {
    "sdk/sdk.go": pkg("other", "zz"),
    "v1/a.go": pkg("sdk", "id"),
    "sdk/options/a.go": pkg("options", "no"),
  };
  const twoImports = 'example.com/m/v1"\nimport "example.com/m/sdk/options';
  assert.deepEqual(await run(twoImports, { files: versioned }), ["id exact"]);
  const user = `package p\nimport "${twoImports}"\nfunc run(c *sdk.Client, x int) {\n\tc.Fetch(x)\n}\n`;
  const callersOf = (path: keyof typeof versioned, param: string): Promise<string[]> =>
    passedTo({
      "go.mod": "module example.com/m\n",
      ...versioned,
      [path]: versioned[path].replace(`(${param}`, `(§${param}`),
      "p/p.go": user,
    });
  assert.deepEqual(await callersOf("v1/a.go", "id"), ["x exact"]);
  assert.deepEqual(await callersOf("sdk/options/a.go", "no"), []);
  const returned = (path: string): Promise<string[]> => {
    const files: Record<string, string> = {
      "go.mod": "module example.com/m\n",
      "sdk/sdk.go":
        "package sdk\ntype Client struct{}\nfunc (*Client) Fetch(id int) int { return id }\n",
      "old/old.go":
        "package old\ntype Client struct{}\nfunc (*Client) Fetch(no int) int { return no }\n",
      "p/p.go":
        'package p\nimport "example.com/m/sdk"\nfunc run(c *sdk.Client, x int) int {\n\treturn c.Fetch(x)\n}\n',
    };
    return passedTo({ ...files, [path]: files[path]!.replace("return ", "return §") }, "down");
  };
  assert.equal((await returned("sdk/sdk.go")).length, 1);
  assert.deepEqual(await returned("old/old.go"), []);
  // Without a `go.mod`, the path doesn't tell.
  assert.deepEqual(await run("example.com/m/sdk", { files: { "go.mod": "" } }), either);
});

void test("a value goes before a type of the same name", async () => {
  assert.deepEqual(
    await calledFrom({
      "b.ts": `interface api { fetch(no: number): void }\n${TS_TYPES}export const api = new Client();`,
      "a.ts": 'import { api } from "./b";\nfunction run(§x: any) { api.fetch(x); }',
    }),
    ["id exact"],
  );
});

void test("a variable of the same statement is assigned before the next one", async () => {
  const run = (body: string): Promise<string[]> =>
    calledFrom({ "a.ts": `${TS_TYPES}function run(§x: any) { ${body}; b.fetch(x); }` });
  assert.deepEqual(await run("const a = new Client(), b = a"), EITHER);
  const inOne = "function run(§x: any) { const a = new Client(), b = a.fetch(x); }";
  assert.deepEqual(await calledFrom({ "a.ts": `${TS_TYPES}${inOne}` }), ["id exact"]);
});

void test("results are counted without the comments between them", async () => {
  const go = (rest: string): Promise<string[]> =>
    calledFrom({ "a.go": `package p\n${GO_TYPES}${rest}` });
  const values = "&client{}, /* b */ &other{}, &client{}";
  assert.deepEqual(await go(`func run(§x int) {\n\t_, _, c := ${values}\n\tc.fetch(x)\n}\n`), [
    "id exact",
  ]);
  const open = "func NewOther() (*other, /* the */ *client) { return nil, nil }\n";
  assert.deepEqual(await go(`${open}func run(§x int) {\n\t_, c := NewOther()\n\tc.fetch(x)\n}\n`), [
    "id exact",
  ]);
});

void test("functions of one name from two modules aren't the same", async () => {
  const module = (type: string, param: string): string =>
    `export class ${type} { fetch(${param}: any) {} }\nexport function connect(): ${type} {}\n`;
  const body = "let c = prod.connect();\n  if (y) c = dev.connect();\n  c.fetch(x);";
  assert.deepEqual(
    await calledFrom({
      "dev.ts": module("Dev", "zz"),
      "prod.ts": module("Prod", "id"),
      "a.ts": `import * as prod from "./prod";\nimport * as dev from "./dev";\nfunction run(§x: any, y: any) {\n  ${body}\n}`,
    }),
    EITHER,
  );
  const paths = "let c = y.prod.connect();\n  if (y) c = y.dev.connect();\n  c.fetch(x);";
  const declared = `${TS_TYPES}function connect(): Client {}\n`;
  assert.deepEqual(
    await calledFrom({ "a.ts": `${declared}function run(§x: any, y: any) {\n  ${paths}\n}` }),
    EITHER,
  );
});

void test("only where a folder is a package does its own type go first", async () => {
  const java = (pkg: string, param: string): string =>
    `package ${pkg};\npublic class Client {\n  public int fetch(int ${param}) { return 1; }\n}\n`;
  assert.deepEqual(
    await calledFrom({
      "app/Client.java": java("app", "zz"),
      "vendor/Client.java": java("vendor", "id"),
      "app/Run.java":
        "package app;\nimport vendor.Client;\nclass Run {\n  int run(Client c, int §x) { return c.fetch(x); }\n}\n",
    }),
    EITHER,
  );
  // What Go's `NewClient` returns is what it says, not what its name does.
  const go = `package p\n${GO_TYPES}func NewClient() *other { return nil }\n`;
  assert.deepEqual(
    await calledFrom({ "a.go": `${go}func run(§x int) {\n\tc := NewClient()\n\tc.fetch(x)\n}\n` }),
    ["zz exact"],
  );
});

void test("a function's result counts only while its name means that function", async () => {
  const go = (...lines: string[]): Promise<string[]> =>
    calledFrom({
      "a.go": `package p\n${GO_TYPES}func open() *client { return nil }\nfunc backup() *other { return nil }\nfunc run(§x int) {\n${lines.join("\n")}\n\tc.fetch(x)\n}\n`,
    });
  assert.deepEqual(await go("c := open()"), ["id exact"]);
  assert.deepEqual(await go("open := backup", "c := open()"), EITHER);
  assert.deepEqual(await go("open := func() *other { return nil }", "c := open()"), EITHER);
  const ts = (...lines: string[]): Promise<string[]> =>
    calledFrom({
      "a.ts": `${TS_TYPES}class make { fetch(no: any) {} }\nfunction backup(): Other {}\nfunction run(§x: any, y: any) {\n${lines.join("\n")}\nc.fetch(x);\n}`,
    });
  const ANY = [...EITHER, "no heuristic"];
  // The local function hides the class, but the lookup of a name with both is a guess.
  const hiding = await ts("const make = (): Other => null;", "const c = make();");
  assert.deepEqual(hiding, ["zz heuristic", "no heuristic"]);
  assert.deepEqual(await ts("const make = backup;", "const c = make();"), ANY);
  const local = "let connect = (): Client => null;";
  assert.deepEqual(await ts(local, "const c = connect();"), ["id exact"]);
  assert.deepEqual(await ts(local, "if (y) connect = backup;", "const c = connect();"), ANY);
  const called = "function run(§x: any) { const c = open(); c.fetch(x); }";
  const passed =
    "function run(§x: any, y: any) { y.each(open => { const c = open(); c.fetch(x); }); }";
  const declared = "function open(): Client {}\n";
  assert.deepEqual(await calledFrom({ "a.ts": `${TS_TYPES}${declared}${called}` }), ["id exact"]);
  assert.deepEqual(await calledFrom({ "a.ts": `${TS_TYPES}${declared}${passed}` }), EITHER);
  const overloaded = `function open(a: any): Client;\n${declared}`;
  assert.deepEqual(await calledFrom({ "a.ts": `${TS_TYPES}${overloaded}${called}` }), [
    "id heuristic",
  ]);
  const imported = {
    "b.ts": `${TS_TYPES}export ${declared}`,
    "a.ts": `import { open } from "./b";\n${called}`,
  };
  assert.deepEqual(await calledFrom(imported), ["id exact"]);
  const rust = (body: string): Promise<string[]> =>
    calledFrom({
      "a.rs": `struct Other {}\nimpl Other { fn fetch(&self, zz: u8) {} }\nstruct Client {}\nimpl Client { fn fetch(&self, id: u8) {} }\nfn open() -> Client { Client {} }\nfn run(§x: u8) {\n${body}\n    let c = open();\n    c.fetch(x);\n}`,
    });
  assert.deepEqual(await rust("    let open = || Other {};"), EITHER);
  // What a method returns can be told if there is only one of its name.
  const opener = `${TS_TYPES}class Db {\n open(): Client {}\n}\n`;
  const opened = "function run(db: Db, §x: any) { const c = db.open(); c.fetch(x); }";
  assert.deepEqual(await calledFrom({ "a.ts": opener + opened }), ["id heuristic"]);
  // A method may have the name of the variable.
  const sdk =
    'import * as sdk from "./b";\nfunction run(§x: any) { const c = sdk.c(); c.fetch(x); }';
  const own = { "b.ts": `${TS_TYPES}export function c(): Client {}`, "a.ts": sdk };
  assert.deepEqual(await calledFrom(own), ["id exact"]);
});

void test("a dot import may bring a type of the folder's name", async () => {
  const file = (pkg: string, param: string): string =>
    `package ${pkg}\ntype client struct{}\nfunc (c *client) fetch(${param} int) {}\n`;
  const run = (imports: string): Promise<string[]> =>
    calledFrom({
      "a.go": `package p\nimport ${imports}\nfunc run(c *client, §x int) { c.fetch(x) }\n`,
      "b.go": file("p", "zz"),
      "sdk/c.go": file("sdk", "id"),
    });
  assert.deepEqual(await run('"m/sdk"'), ["zz exact"]);
  assert.deepEqual(await run('. "m/sdk"'), EITHER);
  assert.deepEqual(await run('(\n\t"fmt"\n\t. "m/sdk"\n)'), EITHER);
  assert.deepEqual(await run('/* its */ . /* names */ "m/sdk"'), EITHER);
});

void test("an imported function that the file replaces isn't followed", async () => {
  const run = (head: string, call: string, first = ""): Promise<string[]> =>
    calledFrom({
      "prod.py": "class Client:\n    def fetch(self, id): pass\ndef connect() -> Client: pass\n",
      "a.py": `${head}\nclass Other:\n    def fetch(self, zz): pass\ndef backup() -> Other: pass\n${first}def run(§x):\n    c = ${call}\n    c.fetch(x)\n`,
    });
  const sorted = async (found: Promise<string[]>): Promise<string[]> => (await found).toSorted();
  const either = EITHER.toSorted();
  const [module, name] = ["import prod", "from prod import connect"];
  assert.deepEqual(await run(module, "prod.connect()"), ["id exact"]);
  assert.deepEqual(await sorted(run(module, "prod.connect()", "prod.connect = backup\n")), either);
  const inside = "def fake():\n    prod.connect = backup\n";
  assert.deepEqual(await sorted(run(module, "prod.connect()", inside)), either);
  // Another name for the module, or another scope, doesn't matter.
  const patch = "def patch():\n    import prod\n    prod.connect = backup\n";
  assert.deepEqual(await run("import prod as sdk", "sdk.connect()"), ["id exact"]);
  assert.deepEqual(await sorted(run("import prod as sdk", "sdk.connect()", patch)), either);
  const renamed = "def patch():\n    import prod as p\n    p.connect = backup\n";
  assert.deepEqual(await sorted(run(module, "prod.connect()", renamed)), either);
  const both = (change: string): Promise<string[]> =>
    calledFrom({
      "pkg/__init__.py": "",
      "pkg/conf.py": "debug = 0\n",
      "pkg/prod.py":
        "class Client:\n    def fetch(self, id): pass\ndef connect() -> Client: pass\n",
      "a.py": `from pkg import conf, prod\nclass Other:\n    def fetch(self, zz): pass\n${change}def run(§x):\n    c = prod.connect()\n    c.fetch(x)\n`,
    });
  assert.deepEqual(await both("conf.debug = 1\n"), ["id exact"]);
  assert.deepEqual(await sorted(both("prod.connect = Other\n")), either);
  assert.deepEqual(await both("prod.debug = 1\n"), ["id exact"]);
  assert.deepEqual(await both("prod.debug[0] = 1\n"), ["id exact"]);
  for (const change of [
    "import pkg.prod\npkg.prod.connect = Other\n",
    "import pkg.prod as p\np.connect = Other\n",
    "import pkg\npkg.prod = Other\n",
    'prod["connect"] = Other\n',
    'prod.__dict__["connect"] = Other\n',
    'prod.connect.x[0] = 1\nprod["a"].b = 1\n',
    "(prod  # the module\n .connect) = Other\n",
    "prod \\\n  .connect = Other\n",
  ]) {
    assert.deepEqual(await sorted(both(change)), either, change);
  }
  assert.deepEqual(await both("import pkg.conf\npkg.conf.debug = 1\n"), ["id exact"]);
  // An import by name keeps the function that it finds, so the order matters.
  const swap = "prod.connect = Other\n";
  assert.deepEqual(await run(`import prod\n${name}`, "connect()", swap), ["id exact"]);
  assert.deepEqual(await sorted(run(module, "connect()", `${swap}${name}\n`)), either);
  assert.deepEqual(await sorted(run(module, "connect()", `${swap}${name}\n${swap}`)), either);
  // An import by name in a function isn't followed, with or without a change.
  const late = `def run(§x):\n    ${name}\n    c = connect()\n    c.fetch(x)\n${swap}`;
  const other = "class Other:\n    def fetch(self, zz): pass\n";
  const client = "class Client:\n    def fetch(self, id): pass\ndef connect() -> Client: pass\n";
  const lateIn = { "prod.py": client, "a.py": `${module}\n${other}${late}` };
  assert.deepEqual(await sorted(calledFrom(lateIn)), either);
  const near = `from . import prod\n${other}${swap}from .prod import connect\ndef run(§x):\n    c = connect()\n    c.fetch(x)\n`;
  const nearIn = { "pkg/__init__.py": "", "pkg/prod.py": client, "pkg/a.py": near };
  assert.deepEqual(await sorted(calledFrom(nearIn)), either);
  assert.deepEqual(await run("import prod\nimport os", "prod.connect()", "os.x = 1\n"), [
    "id exact",
  ]);
  assert.deepEqual(await run(name, "connect()"), ["id exact"]);
  assert.deepEqual(await sorted(run(name, "connect()", "if x:\n    connect = backup\n")), either);
  const global = "def fake():\n    global connect\n    connect = backup\n";
  assert.deepEqual(await sorted(run(name, "connect()", global)), either);
});

void test("a call means the function, not the interface of its name", async () => {
  const both = "interface make { fetch(no: number): void }\nfunction make(): Client {}\n";
  const found = await calledFrom({
    "a.ts": `${TS_TYPES}${both}function run(§x: any) { const c = make(); c.fetch(x); }`,
  });
  assert.ok(
    found.some((e) => e.startsWith("id ")),
    found.join(),
  );
  assert.ok(!found.includes("no exact"), found.join());
});

void test("a global that another function assigns may be of any type", async () => {
  const use = "def run(§x):\n    c.fetch(x)\n";
  const swap = "def swap():\n    global c\n    c = other()\n";
  assert.deepEqual(await calledFrom({ "a.py": `${PY_TYPES}c = client()\n${use}` }), ["id exact"]);
  assert.deepEqual(await calledFrom({ "a.py": `${PY_TYPES}c = client()\n${swap}${use}` }), EITHER);
  // The same name may be another function there.
  const made = `${PY_TYPES}def make() -> client: pass\nc = make()\n`;
  const remake = (param: string): string => `def swap(${param}):\n    global c\n    c = make()\n`;
  assert.deepEqual(await calledFrom({ "a.py": made + remake("") + use }), ["id exact"]);
  assert.deepEqual(await calledFrom({ "a.py": made + remake("make") + use }), EITHER);
  // `nonlocal` means the variable of the function around it.
  const nested = (first: string): string =>
    `def run(§x):\n    c = client()\n    def sub():\n${first}        def swap():\n            nonlocal c\n            c = other()\n    c.fetch(x)\n`;
  assert.deepEqual(await calledFrom({ "a.py": PY_TYPES + nested("        c = other()\n") }), [
    "id exact",
  ]);
  assert.deepEqual(await calledFrom({ "a.py": PY_TYPES + nested("") }), EITHER);
  const through = nested("        nonlocal c\n        c = client()\n");
  assert.deepEqual(await calledFrom({ "a.py": PY_TYPES + through }), EITHER);
  // A class's own `c` is another one, and so is that of a function that `global` goes past.
  const inClass =
    "class Sub:\n        c = client()\n        def swap(self):\n            nonlocal c\n            c = other()\n";
  assert.deepEqual(
    await calledFrom({
      "a.py": `${PY_TYPES}def run(§x):\n    c = client()\n    ${inClass}    c.fetch(x)\n`,
    }),
    EITHER,
  );
  const past =
    "c = client()\ndef outer():\n    c = other()\n    def run(§x):\n        global c\n        c.fetch(x)\n";
  assert.deepEqual(await calledFrom({ "a.py": PY_TYPES + past }), ["id exact"]);
  const method =
    "c = client()\nclass Sub:\n    c = other()\n    def run(self, §x):\n        c.fetch(x)\n";
  assert.deepEqual(await calledFrom({ "a.py": PY_TYPES + method }), ["id exact"]);
  const reset = "def reset():\n    global c\n    c = client()\n";
  assert.deepEqual(await calledFrom({ "a.py": `${PY_TYPES}c = None\n${reset}${use}` }), [
    "id exact",
  ]);
  const init = "c = None\ndef run(§x):\n    global c\n    c = client()\n    c.fetch(x)\n";
  assert.deepEqual(await calledFrom({ "a.py": PY_TYPES + init }), ["id exact"]);
});

void test("Python's names are looked up from where they are evaluated", async () => {
  const types =
    "class Outer:\n    def fetch(self, zz): pass\nclass Inner:\n    def fetch(self, id): pass\nseed = 1\nc = Outer()\nclass C:\n    c = Inner()\n";
  const inClass = async (line: string): Promise<string[]> => {
    const files = { "a.py": types + line.replace("SEED", "§seed") + "\n" };
    return calledFrom(files);
  };
  // In the class itself, before any function in it runs.
  for (const line of [
    "    def f(self, x=c.fetch(SEED)): pass",
    "    def f(self, x: int = c.fetch(SEED)): pass",
    "    def f(self, x: c.fetch(SEED)): pass",
    "    def f(self) -> c.fetch(SEED): pass",
    "    class D(c.fetch(SEED)): pass",
    "    f = lambda x=c.fetch(SEED): x",
    "    xs = [x for x in c.fetch(SEED)]",
    "    @c.fetch(SEED)\n    def f(self): pass",
  ]) {
    assert.deepEqual(await inClass(line), ["id exact"], line);
  }
  // Before the class sets a name of its own.
  const before = "class Client:\n    def fetch(self, id): pass\nseed = 1\nc = Client()\nclass C:\n";
  const own = { "a.py": `${before}    def c(self, x=c.fetch(§seed)): pass\n` };
  assert.deepEqual(await calledFrom(own), ["id exact"]);
  // A default runs in the class, and so does what its comprehension goes through.
  const nested = "    def f(self, xs=[n for n in c.fetch(SEED)]): pass";
  assert.deepEqual(await inClass(nested), ["id exact"]);
  // In a function, which doesn't see the class's names.
  for (const line of [
    "    def f(self): c.fetch(SEED)",
    "    f = lambda x: c.fetch(SEED)",
    "    xs = [c.fetch(SEED) for x in y]",
    "    xs = [x for z in y for x in c.fetch(SEED)]",
  ]) {
    assert.deepEqual(await inClass(line), ["zz exact"], line);
  }
});

void test("a function or comprehension inside an expression keeps its own names", async () => {
  const py = "def sink(arg): pass\n";
  for (const body of [
    "    return [n for n in sorted(items, key=lambda item: sink(§item))]\n",
    "    return [n for n in (sink(§item) for item in items)]\n",
    "    def f(a=lambda item: sink(§item)): pass\n",
    "    @deco(lambda item: sink(§item))\n    def f(): pass\n",
  ]) {
    const plain = `${py}def run(item, items):\n${body.replace("§", "")}run(99, [])\n`;
    await assertTraces("a.py", plain, [
      ["down", "def run(§item, items)", []],
      ["up", "sink(§item)", []],
      ["down", "sink(§item)", ["call 1 arg"]],
    ]);
  }
  const ts = "function sink(arg: number) {}\n";
  for (const body of [
    "@dec(item => sink(§item)) class M {}",
    "class M { @dec(item => sink(§item)) m() {} }",
    "class M { [[1].map(item => sink(§item))[0]]() {} }",
  ]) {
    const plain = `${ts}function run(item: number) {\n  ${body.replace("§", "")}\n}\nrun(99);\n`;
    await assertTraces("a.ts", plain, [
      ["down", "function run(§item: number)", []],
      ["up", "sink(§item)", []],
      ["down", "sink(§item)", ["call 1 arg"]],
    ]);
  }
  // A type in a method isn't a member of the class.
  for (const type of ["type T = { [KEY](): string }", "interface T { [KEY]: string }"]) {
    const keyed = `${ts}const key = 1;\nclass M {\n  run() {\n    const key = 2;\n    ${type.replace("KEY", "§key")}\n    sink(key);\n  }\n}\n`;
    const { edges } = await traceMarked("a.ts", "down", keyed);
    assert.deepEqual(edges, ["call 1 arg"], type);
  }
  // A parameter's decorator runs outside of the method.
  const inject = `${ts}function run(item: number) {\n  class M { constructor(@dec(sink(item)) item: string) {} }\n}\nrun(99);\n`;
  await assertTraces("a.ts", inject, [
    ["down", "function run(§item: number)", ["call 1 arg"]],
    ["up", "sink(§item)", ["caller 5 99"]],
  ]);
});

void test("a Python name's uses are those of the variable it is", async () => {
  const code = (body: string): string =>
    `def sink(arg): pass\ndef src(): return 1\ndef local(): return 2\nval = src()\n${body}`;
  for (const body of [
    "class C:\n    val = local()\n    def run(self):\n        sink(§val)\n",
    "def outer():\n    val = local()\n    def run():\n        global val\n        sink(§val)\n",
  ]) {
    await assertTraces("a.py", code(body.replace("§", "")), [
      ["down", "sink(§val)", ["call 1 arg"]],
      ["down", "§val = src()", ["call 1 arg"]],
      ["down", "§val = local()", []],
    ]);
  }
  await assertTraces(
    "a.py",
    code("class C:\n    val = local()\n    def run(self, a=val): sink(a)\n"),
    [["down", "§val = src()", []]],
  );
  // A class body reads the outer variable until it has set its own.
  await assertTraces("a.py", code("class C:\n    sink(val)\n    val = val\n    sink(val, 0)\n"), [
    ["down", "§val = src()", ["call 1 arg", "alias 7 val"]],
    ["down", "    val = §val", ["call 1 arg", "alias 7 val"]],
    ["down", "sink(§val, 0)", ["call 1 arg"]],
  ]);
  await assertTraces(
    "a.py",
    code("class C:\n    def val(self, a=val): sink(a)\n    for val in val: sink(val)\n"),
    [["down", "§val = src()", []]],
  );
});

void test("a trace whose reader leaves does not spoil a definition another trace is waiting for", async (t) => {
  const files = {
    "src/a.ts": "export function run(job: string) {\n  send(job);\n}\n",
    "src/b.ts": "export function send(job: string) {\n  return job;\n}\n",
  };
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const blobMap = { "src/a.ts": "a".repeat(40), "src/b.ts": "b".repeat(40) };
  const freshDeps = (): RabbitHoleDeps =>
    makeMemoryDeps(files, [], { blobMap, flowCache: createRabbitHoleFlowCache(scope) });
  const deps = freshDeps();
  const at = { path: "src/a.ts", line: 1, column: 20, direction: "down" } as const;
  const alone = await runStep(freshDeps(), at);
  assert.match(JSON.stringify(alone.appearances), /src\/b\.ts/);

  const leaving = new AbortController();
  const grepping = Promise.withResolvers<void>();
  const goOn = Promise.withResolvers<void>();
  const slow: RabbitHoleDeps = {
    ...deps,
    grepFiles: async (commit, word, signal) => {
      grepping.resolve();
      await goOn.promise;
      if (signal?.aborted) throw new Error("git grep was killed");
      return deps.grepFiles(commit, word);
    },
  };
  const left = runStep(slow, { ...at, signal: leaving.signal }).catch(() => null);
  await grepping.promise;
  const waiting = runStep(slow, at);
  await new Promise((r) => setTimeout(r, 50));
  leaving.abort();
  goOn.resolve();
  await left;
  assert.deepEqual((await waiting).appearances, alone.appearances);
});
