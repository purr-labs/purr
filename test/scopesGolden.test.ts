import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, Query } from "web-tree-sitter";

import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { extractOutline, type ServerBlobOutline } from "../src/symbols/extract.ts";
import { outlineQueryForGrammar } from "../src/symbols/queries.ts";
import {
  buildScopeTree,
  LOCALS_QUERIES,
  localsQueryForGrammar,
  proveModuleBinding,
  proveModuleExport,
  resolveAt,
  SCOPE_GRAMMAR_TABLES,
  type ScopeGrammarId,
  type ScopeResolveQuery,
} from "../src/symbols/scopes.ts";
import { findDefinitions, type DefinitionLookupDeps } from "../src/definition.ts";
import goldenSnapshot from "./fixtures/scopesGolden.json" with { type: "json" };

let parserInstance: Parser | null = null;
const loadedGrammars = new Map<
  ScopeGrammarId,
  { lang: Language; localsQuery: Query; outlineQuery: Query }
>();

const getGrammar = async (
  id: ScopeGrammarId,
): Promise<{ parser: Parser; lang: Language; localsQuery: Query; outlineQuery: Query }> => {
  if (!parserInstance) {
    const wasmPath = fileURLToPath(import.meta.resolve("web-tree-sitter/web-tree-sitter.wasm"));
    await Parser.init({ locateFile: () => wasmPath });
    parserInstance = new Parser();
  }
  const cached = loadedGrammars.get(id);
  if (cached) {
    return { parser: parserInstance, ...cached };
  }
  const grammarsDir = testGrammarsDir();
  const wasmBytes = readFileSync(join(grammarsDir, id, `${id}.wasm`));
  const lang = await Language.load(wasmBytes);
  const localsQuery = new Query(lang, localsQueryForGrammar(id));
  const outlineQuery = new Query(lang, outlineQueryForGrammar(id)!);
  loadedGrammars.set(id, { lang, localsQuery, outlineQuery });
  return { parser: parserInstance, lang, localsQuery, outlineQuery };
};

const grammarForPath = (path: string): ScopeGrammarId => {
  if (path.endsWith(".py")) return "python";
  if (path.endsWith(".tsx") || path.endsWith(".jsx")) return "tsx";
  if (/\.(?:m|c)?js$/.test(path)) return "javascript";
  return "typescript";
};

const isScopeGrammarId = (value: string): value is ScopeGrammarId =>
  value === "typescript" || value === "tsx" || value === "javascript" || value === "python";

void test("golden differential snapshot across 20 frozen repo files, inline fixtures, and adversarial findDefinitions repros matches daf8b5ba", async () => {
  let checkedRepoPositions = 0;

  for (const fileEntry of goldenSnapshot.repoFileSamples) {
    assert.ok(isScopeGrammarId(fileEntry.grammar));
    const grammarId: ScopeGrammarId = fileEntry.grammar;
    const text = fileEntry.source;
    assert.ok(text.length > 0, `missing frozen corpus entry for ${fileEntry.path}`);
    const { parser, lang, localsQuery } = await getGrammar(grammarId);
    parser.setLanguage(lang);
    const tree = parser.parse(text);
    assert.ok(tree);
    try {
      const matches = localsQuery.matches(tree.rootNode);
      const scopeTree = buildScopeTree(tree.rootNode, matches, SCOPE_GRAMMAR_TABLES[grammarId]);
      for (const sample of fileEntry.samples) {
        const actual = resolveAt(scopeTree, { line: sample.line, column: sample.column }, { text });
        assert.deepEqual(
          actual,
          sample.expected,
          `${fileEntry.path}:${sample.line}:${sample.column} resolveAt mismatch against daf8b5ba golden snapshot`,
        );
        checkedRepoPositions++;
      }
    } finally {
      tree.delete();
    }
  }

  assert.equal(checkedRepoPositions, goldenSnapshot.totalRepoPositions);

  for (const fix of goldenSnapshot.inlineFixtureSamples) {
    assert.ok(isScopeGrammarId(fix.grammar));
    const grammarId: ScopeGrammarId = fix.grammar;
    const { parser, lang, localsQuery } = await getGrammar(grammarId);
    parser.setLanguage(lang);
    const tree = parser.parse(fix.source);
    assert.ok(tree);
    try {
      const matches = localsQuery.matches(tree.rootNode);
      const scopeTree = buildScopeTree(tree.rootNode, matches, SCOPE_GRAMMAR_TABLES[grammarId]);
      for (const sample of fix.samples) {
        const actual = resolveAt(
          scopeTree,
          { line: sample.line, column: sample.column },
          { text: fix.source },
        );
        assert.deepEqual(
          actual,
          sample.expected,
          `[inline:${fix.name}] ${sample.line}:${sample.column} resolveAt mismatch`,
        );
      }
    } finally {
      tree.delete();
    }
  }

  for (const scen of goldenSnapshot.definitionScenarios) {
    const files: Readonly<Record<string, string | undefined>> = scen.files;
    const outlines = new Map<string, ServerBlobOutline>();
    for (const [path, text] of Object.entries(files)) {
      if (typeof text !== "string") continue;
      const id = grammarForPath(path);
      const { parser, lang, outlineQuery } = await getGrammar(id);
      parser.setLanguage(lang);
      const tree = parser.parse(text);
      assert.ok(tree);
      try {
        const matches = outlineQuery.matches(tree.rootNode);
        const extracted = extractOutline(matches, tree.rootNode, id);
        outlines.set(path, {
          blob: path,
          language: id,
          symbols: extracted,
          ...(extracted.imports ? { imports: extracted.imports } : {}),
          ...(extracted.exports ? { exports: extracted.exports } : {}),
        });
      } finally {
        tree.delete();
      }
    }

    const deps: DefinitionLookupDeps = {
      fileText: (_c, p) => Promise.resolve(files[p] ?? null),
      outlineFor: (_c, p) => Promise.resolve(outlines.get(p) ?? null),
      resolveFor: async (_c, p, line, column, query?: ScopeResolveQuery) => {
        const text = files[p];
        if (typeof text !== "string") return null;
        const id = grammarForPath(p);
        const { parser, lang, localsQuery } = await getGrammar(id);
        parser.setLanguage(lang);
        const tree = parser.parse(text);
        assert.ok(tree);
        try {
          const matches = localsQuery.matches(tree.rootNode);
          const scopeTree = buildScopeTree(tree.rootNode, matches, SCOPE_GRAMMAR_TABLES[id]);
          const res = resolveAt(scopeTree, { line, column }, { text });
          const exportResolution =
            query?.exportedName !== undefined
              ? proveModuleExport(scopeTree, query.exportedName, query.position ?? "value", {
                  text,
                })
              : undefined;
          const moduleBinding =
            query?.moduleBindingName !== undefined
              ? proveModuleBinding(scopeTree, query.moduleBindingName, query.position ?? "value", {
                  text,
                  requireConstForChain: query.requireConstForChain,
                })
              : undefined;
          return {
            ...res,
            ...(exportResolution !== undefined ? { exportResolution } : {}),
            ...(moduleBinding !== undefined ? { moduleBinding } : {}),
          };
        } finally {
          tree.delete();
        }
      },
      grepFiles: (_c, word) => {
        const re = new RegExp(`\\b${word}\\b`);
        return Promise.resolve(
          Object.entries(files)
            .filter(([, text]) => typeof text === "string" && re.test(text))
            .map(([p]) => p),
        );
      },
    };

    for (const q of scen.queries) {
      const actual = await findDefinitions(
        { commit: "daf8b5ba", path: q.path, line: q.line, column: q.column },
        deps,
      );
      assert.deepEqual(
        actual,
        q.expected,
        `[scenario:${scen.name}] ${q.path}:${q.line}:${q.column} findDefinitions mismatch`,
      );
    }
  }

  // Structural catch-all safety net: stripping mapped_type_clause from typescript.scm
  // must downgrade K in `type M<T> = { [K in keyof T]: K }` to unresolved, never proving outer import K.
  const { parser, lang } = await getGrammar("typescript");
  const strippedQuerySource = LOCALS_QUERIES.typescript.replace(
    "(mapped_type_clause\n  name: (type_identifier) @local.definition.type)",
    "",
  );
  assert.notEqual(strippedQuerySource, LOCALS_QUERIES.typescript);
  const strippedQuery = new Query(lang, strippedQuerySource);
  parser.setLanguage(lang);
  const mappedCode = 'import type { K } from "./mod";\ntype M<T> = { [K in keyof T]: K };\n';
  const mappedTree = parser.parse(mappedCode);
  assert.ok(mappedTree);
  try {
    const scopeTree = buildScopeTree(
      mappedTree.rootNode,
      strippedQuery.matches(mappedTree.rootNode),
      SCOPE_GRAMMAR_TABLES.typescript,
    );
    const res = resolveAt(scopeTree, { line: 2, column: 30 }, { text: mappedCode });
    assert.equal(res.binding.kind, "unresolved");
  } finally {
    strippedQuery.delete();
    mappedTree.delete();
  }
});
