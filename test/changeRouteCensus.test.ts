// The change route table (`changeRoutes` in src/server.ts) says what a route on a change needs
// and how it is admitted; GitHub's handlers still match the same method and tail on their own:
// the `prRoutes` table, the few routes the request entry matches inline, and the scoped reads
// it matches by a tail pattern (`…_TAIL`). Until one table serves both, this census holds them
// together: every route the table gives a policy (a capability it needs, one its body can ask
// for, or a scoped read's binding) is one a GitHub handler serves at that method and path, so
// renaming a handler alone cannot leave its policy on a path nothing serves.
//
// A source scan, like the scope census: the property is about the set of routes, and a runtime
// probe would only reach the routes someone listed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SOURCE = readFileSync(join(import.meta.dirname, "../src/server.ts"), "utf8");
const LINES = SOURCE.split("\n");
const ROUTE_KEY = /^\s*"((?:GET|POST|PUT|PATCH|DELETE) [^"]+)":\s*(.*)$/;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** The lines of the object literal opened on the line containing `opening`, its braces excluded. */
const objectLines = (opening: string): string[] => {
  const start = LINES.findIndex((line) => line.includes(opening));
  assert.ok(start >= 0, `no ${opening}`);
  const close = " ".repeat(indentOf(LINES[start] ?? "")) + "};";
  const end = LINES.findIndex((line, index) => index > start && line === close);
  assert.ok(end > start, `no end to ${opening}`);
  return LINES.slice(start + 1, end);
};

/** Each top-level key of the object literal opened by `opening`, with its value's text. */
const entriesOf = (opening: string): Map<string, string> => {
  const lines = objectLines(opening);
  const depth = Math.min(...lines.filter((line) => ROUTE_KEY.test(line)).map(indentOf));
  const entries = new Map<string, string>();
  let current: string | undefined;
  for (const line of lines) {
    const key = indentOf(line) === depth ? ROUTE_KEY.exec(line) : null;
    if (key?.[1] !== undefined) {
      current = key[1];
      entries.set(current, key[2] ?? "");
    } else if (current !== undefined) {
      entries.set(current, `${entries.get(current)}\n${line}`);
    }
  }
  return entries;
};

/** A route entry's text, a shared entry (`localRepoRoute,`) read from its own declaration. */
const entryText = (value: string): string => {
  const shared = /^(\w+),$/.exec(value.trim());
  return shared?.[1] === undefined
    ? value
    : objectLines(`const ${shared[1]}: ChangeRouteEntry = {`).join("\n");
};

/** Whether an entry sets what only the table decides: a capability, a body's ask, a binding. */
const hasPolicy = (text: string): boolean => /\b(needs|bodyNeeds|scopedRead):/.test(text);

/** The tail pattern `name` (`const ASSET_TAIL = /^asset\/…/`) as the literal prefix it starts with. */
const tailPrefix = (name: string): string => {
  const pattern = new RegExp(String.raw`^\s*const ${name} = /\^([^(\[]*)`, "m").exec(SOURCE);
  assert.ok(pattern?.[1], `no ${name}`);
  return pattern[1].replaceAll("\\/", "/");
};

/** What GitHub's handlers serve: exact `METHOD tail` keys, and tail patterns by method. */
const githubHandlers = (): { exact: Set<string>; prefixes: Set<string> } => {
  const exact = new Set(entriesOf("const prRoutes: Record<string, PrRouteHandler> = {").keys());
  for (const [, method, tail] of SOURCE.matchAll(
    /req\.method === "(\w+)" && scoped\.tail === "([^"]+)"/g,
  )) {
    exact.add(`${method} ${tail}`);
  }
  for (const [, tail, method] of SOURCE.matchAll(
    /scoped\.tail === "([^"]+)" && req\.method === "(\w+)"/g,
  )) {
    exact.add(`${method} ${tail}`);
  }
  // A scoped read the request entry matches by a tail pattern: the statement that runs the
  // pattern on the request's tail names the methods it serves.
  const prefixes = new Set<string>();
  for (const statement of SOURCE.split(";")) {
    const pattern = /\b(\w+_TAIL)\.exec\(scoped\.tail\)/.exec(statement);
    if (pattern?.[1] === undefined) continue;
    const prefix = tailPrefix(pattern[1]);
    for (const [, method] of statement.matchAll(/req\.method === "(\w+)"/g)) {
      prefixes.add(`${method} ${prefix}`);
    }
  }
  return { exact, prefixes };
};

/** Whether GitHub serves the table's `key`: exactly, or a pattern key by its literal prefix. */
const servedOnGitHub = (key: string, handlers: ReturnType<typeof githubHandlers>): boolean => {
  if (handlers.exact.has(key)) return true;
  const literal = /^[^:*]*/.exec(key)?.[0] ?? key;
  if (literal === key) return false;
  return [...handlers.prefixes].some(
    (prefix) => literal.startsWith(prefix) || prefix.startsWith(literal),
  );
};

void test("every route the change table gives a policy is one a GitHub handler serves", () => {
  const table = entriesOf("const changeRoutes: Readonly<Record<string, ChangeRouteEntry>> = {");
  const policed = [...table].filter(([, value]) => hasPolicy(entryText(value)));
  const handlers = githubHandlers();
  // Not vacuous: the scan finds the table's policies and GitHub's handlers.
  assert.ok(policed.length >= 14, `only ${policed.length} routes with a policy`);
  assert.ok(handlers.exact.size >= 70, `only ${handlers.exact.size} GitHub handlers`);
  assert.deepEqual(
    policed.map(([key]) => key).filter((key) => !servedOnGitHub(key, handlers)),
    [],
  );
});
