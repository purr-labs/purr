// What the block code reads of a parsed tree. It is structural, as the outline's is, so that only
// the highlight engine depends on the parser.
import type { OutlineSyntaxNode } from "../symbols/extract.ts";

export interface BlockSyntaxNode extends OutlineSyntaxNode {
  readonly isNamed: boolean;
  readonly isExtra: boolean;
  readonly isError: boolean;
  readonly isMissing: boolean;
  readonly hasError: boolean;
  readonly parent: BlockSyntaxNode | null;
  readonly firstChild: BlockSyntaxNode | null;
  readonly lastChild: BlockSyntaxNode | null;
  readonly childCount: number;
  readonly children: readonly BlockSyntaxNode[];
  readonly namedChildren: readonly BlockSyntaxNode[];
  child(index: number): BlockSyntaxNode | null;
  walk(): BlockSyntaxCursor;
}

export interface BlockSyntaxCursor {
  readonly nodeType: string;
  readonly nodeIsNamed: boolean;
  readonly nodeIsMissing: boolean;
  readonly currentNode: BlockSyntaxNode;
  readonly startIndex: number;
  gotoFirstChild(): boolean;
  /** To the first child that ends after the index. */
  gotoFirstChildForIndex(index: number): boolean;
  gotoNextSibling(): boolean;
  gotoParent(): boolean;
  delete(): void;
}

export interface BlockQueryMatch {
  readonly patternIndex: number;
  readonly captures: readonly { readonly name: string; readonly node: BlockSyntaxNode }[];
}
