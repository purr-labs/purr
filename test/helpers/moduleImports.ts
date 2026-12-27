// What the modules of `src/` import from each other, read from their source: for the tests that
// say which module may know which.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseSync } from "oxc-parser";

const SRC = join(import.meta.dirname, "../../src");

type Program = ReturnType<typeof parseSync>["program"];

/** The module `source`, called `file`, as its syntax tree. */
export const parseModule = (file: string, source: string): Program => {
  const parsed = parseSync(file, source, { lang: "ts", sourceType: "module" });
  assert.equal(parsed.errors.length, 0, `oxc parse errors in ${file}`);
  return parsed.program;
};

/** `file` of `src/` as its syntax tree. */
export const programOf = (file: string): Program =>
  parseModule(file, readFileSync(join(SRC, file), "utf8"));

/** The name an import's `specifier` takes from its module; `*` for a namespace. */
const nameTaken = (specifier: unknown): string => {
  if (typeof specifier !== "object" || specifier === null) return "*";
  const taken =
    "imported" in specifier ? specifier.imported : "local" in specifier ? specifier.local : null;
  const named = "type" in specifier && specifier.type !== "ImportNamespaceSpecifier";
  return named && typeof taken === "object" && taken !== null && "name" in taken
    ? String(taken.name)
    : "*";
};

/** Whether `node` (a statement, or one of its specifiers) is of types alone, as it is written. */
const ofTypes = (node: object): boolean =>
  ("type" in node && node.type === "TSImportType") ||
  ("importKind" in node && node.importKind === "type") ||
  ("exportKind" in node && node.exportKind === "type");

/** One name a module takes from another of `src/` (`*`: any of them). */
interface Taken {
  readonly from: string;
  readonly name: string;
  /** It is taken as a type alone, so nothing of it is there at run time. */
  readonly type: boolean;
}

/**
 * Every name `file` takes from other files of `src/`, by their `src/`-relative names: values and
 * types alike, whether by a statement, a re-export, `import()` or a type's `import("…")`.
 */
export const takenBy = (file: string): readonly Taken[] => {
  const found: Taken[] = [];
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    if ("type" in node && "source" in node && /^(Import|Export|TSImport)/.test(String(node.type))) {
      const { source } = node;
      if (typeof source === "object" && source !== null && "value" in source) {
        const name = String(source.value);
        if (name.startsWith(".")) {
          const from = relative(SRC, join(SRC, dirname(file), name));
          const taken: unknown[] =
            "specifiers" in node && Array.isArray(node.specifiers) ? node.specifiers : [];
          for (const specifier of taken) {
            const type =
              ofTypes(node) ||
              (typeof specifier === "object" && specifier !== null && ofTypes(specifier));
            found.push({ from, name: nameTaken(specifier), type });
          }
          if (taken.length === 0) found.push({ from, name: "*", type: ofTypes(node) });
        }
      }
    }
    for (const inner of Object.values(node)) walk(inner);
  };
  walk(programOf(file));
  return found;
};

/** The files of `src/` that `file` imports from, each with the names it takes from there. */
export const namesImportedBy = (file: string): Map<string, Set<string>> => {
  const found = new Map<string, Set<string>>();
  for (const { from, name } of takenBy(file)) {
    found.set(from, (found.get(from) ?? new Set<string>()).add(name));
  }
  return found;
};

export const importsOf = (file: string): string[] => [...namesImportedBy(file).keys()];

/**
 * Every file of `src/` reached from `roots` by imports, types included, each with the one it was
 * first reached from (`""` for a root). What `through` refuses is reached and not walked on from.
 */
export const reachedFrom = (
  roots: readonly string[],
  through: (file: string) => boolean = () => true,
): Map<string, string> => {
  const cameFrom = new Map<string, string>(roots.map((file) => [file, ""]));
  const next = [...roots];
  for (let file = next.pop(); file !== undefined; file = next.pop()) {
    if (!through(file)) continue;
    for (const name of importsOf(file)) {
      if (cameFrom.has(name)) continue;
      cameFrom.set(name, file);
      if (name.endsWith(".ts")) next.push(name);
    }
  }
  return cameFrom;
};

/** How `file` was reached (`reachedFrom`), from its root on; empty when it was not. */
export const pathTo = (cameFrom: ReadonlyMap<string, string>, file: string): string[] => {
  const path: string[] = [];
  for (let at = cameFrom.has(file) ? file : ""; at !== ""; at = cameFrom.get(at) ?? "") {
    path.unshift(at);
  }
  return path;
};
