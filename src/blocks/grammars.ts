import type { BlockKind } from "@purr/api-types";
import type { GrammarId } from "../highlight/policy.ts";
import {
  ampersandInText,
  emptyTuple,
  importType,
  typeofImportArgument,
  type Exemption,
} from "./exemptions.ts";

/** What the block code has to know of a grammar besides its query, all of it by node type. */
export interface BlockGrammar {
  /** Only these ERROR nodes are left out of the reckoning; any other counts. */
  readonly exemptions: readonly Exemption[];
  /** The same for nodes with a part missing that the language does not ask for. */
  readonly incomplete: readonly Exemption[];
  /**
   * What opens a block, a list or a value, with what closes it. An error with one and not the other
   * in it can put the rest of the file out of step.
   */
  readonly closers: Readonly<Record<string, string>>;
  /** Tags, or tokens only they have: an error with one in it does the same. */
  readonly tags: readonly string[];
  /**
   * Kinds the braces of something else can be read as, with an error right after them: in Swift, those
   * of `if a.b { … } els { … }` are an argument of `a.b`.
   */
  readonly misread: readonly BlockKind[];
  /** What can be written before a declaration, on lines of its own. A block starts after them. */
  readonly annotations: readonly string[];
}

/** A grammar that closes blocks with words adds them: `{ ...BRACKETS, do: "done" }`. */
const BRACKETS = { "(": ")", "[": "]", "{": "}", "${": "}", "{|": "|}" };

const DEFAULT: BlockGrammar = {
  exemptions: [],
  incomplete: [],
  closers: BRACKETS,
  tags: [],
  misread: [],
  annotations: [],
};

const JSX_TAGS = ["jsx_opening_element", "jsx_self_closing_element", "</"];

const GRAMMARS: Partial<Record<GrammarId, Partial<BlockGrammar>>> = {
  csharp: { annotations: ["attribute_list", "preproc_if_in_attribute_list"] },
  java: { annotations: ["annotation", "marker_annotation"] },
  javascript: {
    exemptions: [ampersandInText],
    tags: JSX_TAGS,
    annotations: ["decorator"],
  },
  kotlin: { annotations: ["annotation"] },
  python: { annotations: ["decorator"] },
  swift: { incomplete: [emptyTuple], misread: ["callback"], annotations: ["attribute"] },
  tsx: {
    exemptions: [importType, typeofImportArgument, ampersandInText],
    tags: JSX_TAGS,
    annotations: ["decorator"],
  },
  typescript: {
    exemptions: [importType, typeofImportArgument],
    annotations: ["decorator"],
  },
};

export const blockGrammarFor = (grammar: GrammarId): BlockGrammar => ({
  ...DEFAULT,
  ...GRAMMARS[grammar],
});
