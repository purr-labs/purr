import { identifiersIn } from "@purr/symbols";

import { MAX_HIGHLIGHT_LINE } from "../highlight/policy.ts";
import type { OutlineSyntaxNode } from "./extract.ts";
import { calleeNameOf } from "./flow.ts";
import {
  findDeepestTokenAt,
  isNodeWithin,
  type ScopeCursorPosition,
  type ScopeReference,
  type ScopeResolveResult,
} from "./scopes.ts";

/**
 * How many identifiers `referencesIn` resolves. Lines of code hold a few each;
 * packed ones could hold tens of thousands, and a job under way holds its worker.
 */
export const MAX_REFERENCES_RESOLVED = 1000;

/** How far above a name its call is, past what stands around it: `(a.b as F)!()`, `a.b<T>()`. */
const MAX_CALL_DEPTH = 8;

/** Whether `token` names what a call calls, `new` constructs or a JSX tag renders. */
const isCalled = (token: OutlineSyntaxNode): boolean => {
  let around = token.parent;
  for (let depth = 0; around && depth < MAX_CALL_DEPTH; depth++) {
    const callee = calleeNameOf(around);
    if (callee) {
      const { row, column } = callee.endPosition;
      return (
        token.endPosition.row === row &&
        token.endPosition.column === column &&
        (token.id === callee.id || isNodeWithin(token, callee))
      );
    }
    around = around.parent;
  }
  return false;
};

/**
 * What `resolve` says of the identifiers of lines `from` to `to` (1-based,
 * inclusive) of `text`, at the column a click on each asks for: the first
 * `MAX_REFERENCES_RESOLVED` of them. One nothing binds is left out, unless it
 * is called: its name may still find it. `flowRoot` is the same tree as
 * `flow.ts` reads it, which is what knows a call.
 */
export const referencesIn = (
  flowRoot: OutlineSyntaxNode,
  text: string,
  { from, to }: { readonly from: number; readonly to: number },
  resolve: (cursor: ScopeCursorPosition) => ScopeResolveResult,
): ScopeReference[] => {
  const references: ScopeReference[] = [];
  let left = MAX_REFERENCES_RESOLVED;
  const lines = text.split(/\r?\n/, to);
  for (let line = from; line <= lines.length; line++) {
    const lineText = lines[line - 1]!;
    if (lineText.length > MAX_HIGHLIGHT_LINE) continue;
    for (const { start: column } of identifiersIn(lineText)) {
      if (left-- === 0) return references;
      const resolved = resolve({ line, column });
      if (!resolved.identifier) continue;
      const token = findDeepestTokenAt(flowRoot, line - 1, column);
      const called = token !== null && isCalled(token);
      if (!called && resolved.binding.kind === "unresolved") continue;
      references.push({ line, column, resolved, ...(called ? { called } : {}) });
    }
  }
  return references;
};
