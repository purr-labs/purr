import "../symbols/scm.d.ts";
import { grammarForLanguage, type GrammarId } from "../highlight/policy.ts";

import ecmascriptQuery from "./queries/ecmascript.scm" with { type: "text" };
import bashQuery from "./queries/bash.scm" with { type: "text" };
import bloodQuery from "./queries/blood.scm" with { type: "text" };
import cQuery from "./queries/c.scm" with { type: "text" };
import cfamilyQuery from "./queries/cfamily.scm" with { type: "text" };
import cppQuery from "./queries/cpp.scm" with { type: "text" };
import csharpQuery from "./queries/csharp.scm" with { type: "text" };
import cssQuery from "./queries/css.scm" with { type: "text" };
import dockerfileQuery from "./queries/dockerfile.scm" with { type: "text" };
import goQuery from "./queries/go.scm" with { type: "text" };
import graphqlQuery from "./queries/graphql.scm" with { type: "text" };
import htmlQuery from "./queries/html.scm" with { type: "text" };
import iniQuery from "./queries/ini.scm" with { type: "text" };
import javaQuery from "./queries/java.scm" with { type: "text" };
import javascriptQuery from "./queries/javascript.scm" with { type: "text" };
import jsonQuery from "./queries/json.scm" with { type: "text" };
import jsxQuery from "./queries/jsx.scm" with { type: "text" };
import kotlinQuery from "./queries/kotlin.scm" with { type: "text" };
import makeQuery from "./queries/make.scm" with { type: "text" };
import markdownQuery from "./queries/markdown.scm" with { type: "text" };
import phpQuery from "./queries/php.scm" with { type: "text" };
import pythonQuery from "./queries/python.scm" with { type: "text" };
import rubyQuery from "./queries/ruby.scm" with { type: "text" };
import scssQuery from "./queries/scss.scm" with { type: "text" };
import rustQuery from "./queries/rust.scm" with { type: "text" };
import sqlQuery from "./queries/sql.scm" with { type: "text" };
import swiftQuery from "./queries/swift.scm" with { type: "text" };
import tomlQuery from "./queries/toml.scm" with { type: "text" };
import typescriptQuery from "./queries/typescript.scm" with { type: "text" };
import xmlQuery from "./queries/xml.scm" with { type: "text" };
import yamlQuery from "./queries/yaml.scm" with { type: "text" };

const BLOCK_QUERIES: Partial<Record<GrammarId, string>> = {
  bash: bashQuery,
  blood: bloodQuery,
  c: [cfamilyQuery, cQuery].join("\n"),
  cpp: [cfamilyQuery, cppQuery].join("\n"),
  csharp: csharpQuery,
  css: cssQuery,
  dockerfile: dockerfileQuery,
  go: goQuery,
  graphql: graphqlQuery,
  html: htmlQuery,
  ini: iniQuery,
  java: javaQuery,
  javascript: [ecmascriptQuery, javascriptQuery, jsxQuery].join("\n"),
  json: jsonQuery,
  kotlin: kotlinQuery,
  make: makeQuery,
  markdown: markdownQuery,
  php: phpQuery,
  python: pythonQuery,
  ruby: rubyQuery,
  scss: [cssQuery, scssQuery].join("\n"),
  rust: rustQuery,
  sql: sqlQuery,
  swift: swiftQuery,
  toml: tomlQuery,
  tsx: [ecmascriptQuery, typescriptQuery, jsxQuery].join("\n"),
  typescript: [ecmascriptQuery, typescriptQuery].join("\n"),
  xml: xmlQuery,
  yaml: yamlQuery,
};

export const blockQueryForGrammar = (grammar: GrammarId): string | null =>
  BLOCK_QUERIES[grammar] ?? null;

export const hasBlocksForLanguage = (language: string): boolean => {
  const grammar = grammarForLanguage(language);
  return grammar !== null && blockQueryForGrammar(grammar) !== null;
};
