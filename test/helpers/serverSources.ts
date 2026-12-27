// The source files the server's routes are written in, for the tests that scan them: a handler
// moved out of `server.ts` is still seen by a scan that reads them all.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "../../src");

/** The files of `src/` the handlers any provider's change is served through are written in. */
export const NEUTRAL_SOURCES: readonly string[] = [
  "changeServices.ts",
  "changeArtifacts.ts",
  "changeDependencies.ts",
  "changeNotes.ts",
  "changeSymbols.ts",
  "routeReads.ts",
];

/** Each file a route is served in, `server.ts` first, with its text. */
export const serverSources = (): { readonly file: string; readonly source: string }[] =>
  ["server.ts", ...NEUTRAL_SOURCES].map((file) => ({
    file,
    source: readFileSync(join(SRC, file), "utf8"),
  }));
