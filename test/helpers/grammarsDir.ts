// Resolves the grammars directory for tests using the worker's own resolution
// order (PURR_GRAMMARS_DIR override if set, else bundled ./grammars, else
// ../grammars/dist).

import { resolveGrammarsDir } from "../../src/highlightWorker.ts";

export const testGrammarsDir = (moduleUrl?: string): string => resolveGrammarsDir(moduleUrl);
