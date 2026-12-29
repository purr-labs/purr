// The source files the server is written in, for the tests that scan them: a handler, or anything
// else moved out of `server.ts`, is still seen by a scan that reads them all.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "../../src");

/** The file of `src/` one host is served in: its PRs' own handlers and its own routes. */
export const ENGINE_SOURCE = "engine.ts";

/** The files of `src/` the handlers any provider's change is served through are written in. */
export const NEUTRAL_SOURCES: readonly string[] = [
  "changeServices.ts",
  "changeArtifacts.ts",
  "changeConversations.ts",
  "changeDependencies.ts",
  "changeNotes.ts",
  "changeSymbols.ts",
  "lineHistoryRoute.ts",
  "routeReads.ts",
];

/** The files of `src/` a local provider's changes are served in, its writes' handlers among them. */
export const LOCAL_SOURCES: readonly string[] = ["localChanges.ts"];

/**
 * The files of `src/` the routes the install answers are written in, whoever hosts the changes a
 * request names, with the one interface they ask a host through and the slots they find it in.
 */
export const INSTALL_SOURCES: readonly string[] = [
  "installRoutes.ts",
  "ai/installRoutes.ts",
  "hostAnswers.ts",
  "hostSlots.ts",
];

/** The files of `src/` the routes that name their server are found in, and all servers told of. */
export const HOST_SOURCES: readonly string[] = ["hostRoutes.ts"];

/**
 * The files of `src/` every provider's route handlers are written with: a request's admission,
 * scopes and body, its write's checks and operation id, its repo reads, and its answer.
 */
export const SHARED_SOURCES: readonly string[] = [
  "assetUrls.ts",
  "changeOperations.ts",
  "changeRequests.ts",
  "changeWrites.ts",
  "http.ts",
  "repoReads.ts",
  "requestScopes.ts",
  "sessionPayload.ts",
  "writeBodies.ts",
];

/**
 * The files of `src/` cut out of `server.ts` that serve no route of their own: the table the
 * change routes are found in, that of one host's own routes, the paths no longer served, what
 * a failed request is answered with, and how a session's scopes are read again once its clone is
 * whole. Code moved here is scanned as it was before.
 */
export const SPLIT_SOURCES: readonly string[] = [
  "changeRoutes.ts",
  "errorAnswers.ts",
  "hostRouteTable.ts",
  "reconcileScopes.ts",
  "retiredRoutes.ts",
];

/** Each file the server is written in, `server.ts` first and the engine next, with its text. */
export const serverSources = (): { readonly file: string; readonly source: string }[] =>
  [
    "server.ts",
    ENGINE_SOURCE,
    ...NEUTRAL_SOURCES,
    ...LOCAL_SOURCES,
    ...INSTALL_SOURCES,
    ...HOST_SOURCES,
    ...SHARED_SOURCES,
    ...SPLIT_SOURCES,
  ].map((file) => ({ file, source: readFileSync(join(SRC, file), "utf8") }));
