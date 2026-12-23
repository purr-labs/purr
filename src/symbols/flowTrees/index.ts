import type { GrammarId } from "../../highlight/policy.ts";
import type { OutlineSyntaxNode } from "../extract.ts";
import { bloodFlowTree } from "./blood.ts";

/**
 * Grammars whose trees `flow.ts` can't read as they are, and the view that
 * presents each in the shape it can. Most need none.
 *
 * A view must stay a tree over the same source:
 * - ids are unique, and `parent` leads back to the root;
 * - children are in source order, inside their parent, and don't overlap;
 * - `text` and the positions are those of the source a node spans;
 * - a field is one of the node's own children.
 *
 * It only reshapes. What binds, what a call reaches and what returns are for
 * `flow.ts` to decide, the same way for every language.
 */
const FLOW_TREES: Partial<Record<GrammarId, (root: OutlineSyntaxNode) => OutlineSyntaxNode>> = {
  blood: bloodFlowTree,
};

export const flowTreeFor = (grammarId: GrammarId, root: OutlineSyntaxNode): OutlineSyntaxNode =>
  FLOW_TREES[grammarId]?.(root) ?? root;
