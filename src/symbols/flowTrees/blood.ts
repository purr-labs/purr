import type { OutlineSyntaxNode, OutlineSyntaxPoint } from "../extract.ts";
import { hasAnonymousChild } from "../identifiers.ts";

/**
 * Blood's syntax tree in the shape `flow.ts` reads.
 *
 * `flow.ts` knows trees by the node types and nesting most grammars share: a
 * binding's identifier sits directly under its declaration, a call has one
 * arguments node, `a.b` is a member node. Blood's grammar differs in all three
 * (`let x` is `let_statement > primary > path > path_segment > identifier`), so
 * node-type table entries alone lose definitions and call arguments. This view
 * drops the wrappers, groups the arguments and renames the rest. The tracer and
 * every other language stay as they are.
 *
 * Nodes are made on the way down from the root, so a parent is always known. The
 * result keeps what `flow.ts` takes for granted of any tree (see
 * `flowTrees/index.ts`). An added node's id is a real node's plus a half: real
 * ids are whole numbers.
 */

type Raw = OutlineSyntaxNode;

/** Renames that need nothing else. A type not listed keeps its name. */
const TYPES: Readonly<Record<string, string>> = {
  applied_member_expr: "member_expression",
  bytes_string: "string_literal",
  block_string: "string_literal",
  c_string: "string_literal",
  call_expr: "call_expression",
  cast_expr: "cast_expression",
  char: "char_literal",
  closure: "closure_expression",
  const_item: "const_spec",
  construct_expr: "struct_expression",
  doc_comment: "line_comment",
  field: "field_declaration",
  for_expr: "for_expression",
  generic_call_expr: "call_expression",
  if_expr: "if_expression",
  index_expr: "subscript_expression",
  interpolation_expression: "interpolation",
  layer_item: "struct_item",
  let_member: "let_declaration",
  let_statement: "let_declaration",
  list_expr: "array_expression",
  match_expr: "match_expression",
  member_expr: "member_expression",
  question_expr: "try_expression",
  raw_identifier: "identifier",
  raw_string: "string_literal",
  return_expr: "return_expression",
  service_item: "trait_item",
  spread: "spread_element",
  statement: "expression_statement",
  test_item: "function_item",
  try_result_expr: "try_expression",
  unary_expr: "unary_expression",
  while_expr: "while_statement",
};

/** The same nodes where they bind names (`let (a, b)`, `.Some(v) =>`, `x is .Some(v)`). */
const PATTERN_TYPES: Readonly<Record<string, string>> = {
  call_expr: "tuple_struct_pattern",
  construct_expr: "struct_pattern",
  field_initializer: "field_pattern",
  list_expr: "array_pattern",
  spread: "rest_pattern",
  tuple_expr: "tuple_pattern",
};

/** The tracer's name for a field, by Blood node type and field name. */
const FIELDS: Readonly<Record<string, string>> = {
  "argument.label": "name",
  "field_initializer.name": "key",
  "for_expr.iterable": "value",
  "if_expr.else": "alternative",
  "if_expr.then": "consequence",
  // `x is .Some(v)` is Rust's `let Some(v) = x` in a condition.
  "type_test.left": "value",
  "type_test.right": "pattern",
};

/** Declarations whose dotted name (`fn Pool.grow`) is several `name` nodes; the last is its own. */
const DOTTED_NAMES: Readonly<Record<string, true>> = {
  const_item: true,
  enum_item: true,
  fn_item: true,
  layer_item: true,
  service_item: true,
  struct_item: true,
  trait_item: true,
};

const NAME_TYPES: Readonly<Record<string, true>> = { identifier: true, raw_identifier: true };

const named = (raw: Raw): Raw[] => raw.namedChildren.filter((c): c is Raw => c !== null);
const all = (raw: Raw): Raw[] => (raw.children ?? raw.namedChildren).filter((c) => c !== null);
const isCode = (raw: Raw): boolean => raw.type !== "line_comment" && raw.type !== "doc_comment";
/** Named children that mean something: a comment may sit between any two. */
const parts = (raw: Raw): Raw[] => named(raw).filter(isCode);

/** The names of a dotted declaration, in order: `fn a.Pool.grow` is a, Pool, grow. */
const declaredNames = (raw: Raw): Raw[] => {
  const out: Raw[] = [];
  for (const child of all(raw)) {
    if (Object.hasOwn(NAME_TYPES, child.type)) {
      out.push(child);
    } else if (out.length > 0 && child.type !== ".") {
      break;
    }
  }
  return out;
};

/** The names of a type, in order: `a.Pool<T>` and `view a.Pool` are a, Pool. */
const typeNames = (type: Raw | null): string[] => {
  let cur = type;
  while (cur?.type === "view_type") cur = parts(cur)[0] ?? null;
  return cur?.type === "type_path" ? parts(cur).map((s) => parts(s)[0]?.text ?? "") : [];
};

/**
 * "A `T.f` that takes a `T` first is a method" (Blood's language guide). Either
 * may leave out leading names, but `a.Map` and `b.Map` are two types.
 */
const receiverOf = (fn: Raw): Raw | null => {
  const owner = declaredNames(fn)
    .slice(0, -1)
    .map((n) => n.text);
  const params = fn.childForFieldName("parameters");
  const first = params && named(params).find((c) => c.type === "parameter");
  const type = first ? typeNames(first.childForFieldName("type")) : [];
  const shared = Math.min(owner.length, type.length);
  if (!first || shared === 0) return null;
  return owner.slice(-shared).join(".") === type.slice(-shared).join(".") ? first : null;
};

/** The type a companion function belongs to: `Pool` in `fn Pool.new(n: u64)`. */
const companionOwner = (fn: Raw): Raw | null => {
  const owner = declaredNames(fn).at(-2);
  // The outline's rule (`queries/blood.scm`): a capital says type, not namespace.
  return owner && /^[A-Z]/.test(owner.text) ? owner : null;
};

/** The last statement of a function's body, when it is the function's value. */
const resultOf = (block: Raw): Raw | null => {
  const fn = block.type === "block" ? block.parent : null;
  const returns =
    fn?.type === "closure" || (fn?.type === "fn_item" && fn.childForFieldName("return") !== null);
  return returns ? (parts(block).at(-1) ?? null) : null;
};

/** `x is .Some(v)`, whose right side is a pattern. */
const isTypeTest = (raw: Raw): boolean =>
  raw.type === "binary_expr" && hasAnonymousChild(raw, "is");

/** `(x)`: the grammar has one node for it and for tuples. */
const isGrouping = (tuple: Raw): boolean =>
  parts(tuple).length === 1 && !hasAnonymousChild(tuple, ",");

/** What a node's place in the tree says about it. */
interface Place {
  /** It binds names rather than reading them. */
  readonly pattern?: boolean;
  /** It names a type or a constructor. */
  readonly head?: boolean;
  /** It is the value of the function around it. */
  readonly result?: boolean;
}

/** What `raw` stands for once wrappers that say nothing to the tracer are gone. */
const unwrap = (raw: Raw, { pattern, result }: Place): Raw => {
  let cur = raw;
  while (true) {
    const kids = parts(cur);
    const only = kids.length === 1 ? kids[0]! : null;
    let inner: Raw | null = null;
    switch (cur.type) {
      case "primary":
      case "path":
      case "path_segment":
      case "view_type":
      case "implicit_variant":
        inner = only;
        break;
      case "type_path":
        inner = kids.at(-1) ?? null;
        break;
      case "type_segment":
        inner = only;
        break;
      case "argument":
        inner = pattern || !cur.childForFieldName("label") ? cur.childForFieldName("value") : null;
        inner ??= only?.type === "spread" ? only : null;
        break;
      case "field_initializer":
        inner = pattern && !cur.childForFieldName("value") ? only : null;
        break;
      case "tuple_expr":
        inner = pattern && isGrouping(cur) ? only : null;
        break;
      case "unary_expr":
        inner = hasAnonymousChild(cur, "move") ? only : null;
        break;
      case "statement":
        inner =
          only && (only.type === "let_statement" || only.type === "return_expr" || result)
            ? only
            : null;
        break;
    }
    if (!inner) return cur;
    cur = inner;
  }
};

interface Shape {
  readonly id: number;
  readonly type: string;
  readonly text: string;
  readonly isNamed: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startPosition: OutlineSyntaxPoint;
  readonly endPosition: OutlineSyntaxPoint;
}

class FlowNode implements OutlineSyntaxNode {
  readonly parent: FlowNode | null;
  readonly #shape: Shape;
  readonly #build: (self: FlowNode) => Children;
  #children: Children | null = null;

  constructor(parent: FlowNode | null, shape: Shape, build: (self: FlowNode) => Children) {
    this.parent = parent;
    this.#shape = shape;
    this.#build = build;
  }

  get id(): number {
    return this.#shape.id;
  }
  get type(): string {
    return this.#shape.type;
  }
  get text(): string {
    return this.#shape.text;
  }
  get isNamed(): boolean {
    return this.#shape.isNamed;
  }
  get startIndex(): number {
    return this.#shape.startIndex;
  }
  get endIndex(): number {
    return this.#shape.endIndex;
  }
  get startPosition(): OutlineSyntaxPoint {
    return this.#shape.startPosition;
  }
  get endPosition(): OutlineSyntaxPoint {
    return this.#shape.endPosition;
  }
  get children(): readonly FlowNode[] {
    return (this.#children ??= this.#build(this)).nodes;
  }
  get namedChildren(): readonly FlowNode[] {
    return this.children.filter((c) => c.isNamed);
  }
  get previousSibling(): FlowNode | null {
    const siblings = this.parent?.children ?? [];
    return siblings[siblings.findIndex((c) => c.id === this.id) - 1] ?? null;
  }
  get previousNamedSibling(): FlowNode | null {
    const siblings = this.parent?.namedChildren ?? [];
    return siblings[siblings.findIndex((c) => c.id === this.id) - 1] ?? null;
  }
  childForFieldName(name: string): FlowNode | null {
    return (this.#children ??= this.#build(this)).fields.get(name) ?? null;
  }
}

interface Children {
  readonly nodes: readonly FlowNode[];
  readonly fields: ReadonlyMap<string, FlowNode>;
}

// oxlint-disable-next-line purr/no-adhoc-state -- constant: the fields of a node that has none
const NO_FIELDS: ReadonlyMap<string, FlowNode> = new Map<string, FlowNode>();

/** Every field name the grammar gives a child that the tracer may ask for. */
const FIELD_NAMES = [
  "body",
  "condition",
  "else",
  "function",
  "guard",
  "index",
  "item",
  "iterable",
  "key",
  "label",
  "left",
  "name",
  "object",
  "operand",
  "parameters",
  "pattern",
  "property",
  "return",
  "right",
  "source",
  "then",
  "trait",
  "type",
  "value",
] as const;

/** A node spanning `from` to `to` that Blood's tree doesn't have. */
const added = (
  parent: FlowNode,
  id: number,
  type: string,
  from: Raw,
  to: Raw,
  source: Raw,
  build: (self: FlowNode) => Children,
): FlowNode =>
  new FlowNode(
    parent,
    {
      id,
      type,
      get text() {
        return source.text.slice(
          from.startIndex - source.startIndex,
          to.endIndex - source.startIndex,
        );
      },
      isNamed: true,
      startIndex: from.startIndex,
      endIndex: to.endIndex,
      startPosition: from.startPosition,
      endPosition: to.endPosition,
    },
    build,
  );

/** `a.b.c` as nested member nodes: `(a.b).c`. */
const memberChain = (parent: FlowNode, path: Raw, segments: readonly Raw[]): FlowNode => {
  const last = segments.at(-1)!;
  if (segments.length === 1) return view(last, parent);
  const build = (self: FlowNode): Children => {
    const object = memberChain(self, path, segments.slice(0, -1));
    const property = view(last, self);
    return {
      nodes: [object, property],
      fields: new Map([
        ["object", object],
        ["property", property],
      ]),
    };
  };
  return added(parent, last.id + 0.5, "member_expression", segments[0]!, last, path, build);
};

/** `$name` in a string: an interpolation holding the identifier `name`. */
const interpolatedName = (raw: Raw, parent: FlowNode): FlowNode =>
  new FlowNode(parent, shapeOf(raw, "interpolation"), (self) => {
    const { row, column } = raw.startPosition;
    const name = new FlowNode(
      self,
      {
        id: raw.id + 0.5,
        type: "identifier",
        text: raw.text.slice(1),
        isNamed: true,
        startIndex: raw.startIndex + 1,
        endIndex: raw.endIndex,
        startPosition: { row, column: column + 1 },
        endPosition: raw.endPosition,
      },
      () => ({ nodes: [], fields: NO_FIELDS }),
    );
    return { nodes: [name], fields: NO_FIELDS };
  });

const shapeOf = (raw: Raw, type: string): Shape => ({
  id: raw.id,
  type,
  get text() {
    return raw.text;
  },
  isNamed: raw.isNamed !== false,
  startIndex: raw.startIndex,
  endIndex: raw.endIndex,
  startPosition: raw.startPosition,
  endPosition: raw.endPosition,
});

/** `Pool` in `fn Pool.new(n: u64)`, as the receiver of a method that names none. */
const companionReceiver = (owner: Raw, parent: FlowNode): FlowNode =>
  new FlowNode(parent, shapeOf(owner, "parameter_declaration"), (self) => {
    const type = new FlowNode(
      self,
      { ...shapeOf(owner, "type_identifier"), id: owner.id + 0.5 },
      () => ({ nodes: [], fields: NO_FIELDS }),
    );
    return { nodes: [type], fields: new Map([["type", type]]) };
  });

const typeOf = (raw: Raw, parent: FlowNode | null, { pattern, head }: Place): string => {
  if (Object.hasOwn(NAME_TYPES, raw.type)) {
    return head || parent?.type === "generic_type" ? "type_identifier" : "identifier";
  }
  if (pattern && Object.hasOwn(PATTERN_TYPES, raw.type)) return PATTERN_TYPES[raw.type]!;
  switch (raw.type) {
    case "assignment_expr":
      return hasAnonymousChild(raw, "=") ? "assignment_expression" : "compound_assignment_expr";
    case "argument":
      return "keyword_argument";
    case "binary_expr":
      return "binary_expression";
    case "field_initializer":
      if (raw.childForFieldName("value")) return "field_initializer";
      return named(raw)[0]?.type === "spread"
        ? "base_field_initializer"
        : "shorthand_field_initializer";
    case "fn_item":
      return receiverOf(raw) || companionOwner(raw) ? "method_declaration" : "function_item";
    case "string":
      // The tracer skips plain strings whole, and reads what a template interpolates.
      return named(raw).some((c) => c.type.startsWith("interpolation_"))
        ? "template_string"
        : "string_literal";
    case "tuple_expr":
      return isGrouping(raw) ? "parenthesized_expression" : "tuple";
    case "type_segment":
      return "generic_type";
  }
  return Object.hasOwn(TYPES, raw.type) ? TYPES[raw.type]! : raw.type;
};

/** Children the tracer expects under one list node: its delimiters, type and field. */
const LISTS: Readonly<
  Record<string, { open: string; close: string; type: string; field: string }>
> = {
  call_expr: { open: "(", close: ")", type: "arguments", field: "arguments" },
  closure: { open: "|", close: "|", type: "closure_parameters", field: "parameters" },
  construct_expr: { open: "{", close: "}", type: "field_initializer_list", field: "body" },
  generic_call_expr: { open: "(", close: ")", type: "arguments", field: "arguments" },
};

/** A run of `source`'s children under a list node of their own. */
const listOf = (parent: FlowNode, source: Raw, type: string, run: readonly Raw[]): FlowNode =>
  added(parent, source.id + 0.5, type, run[0]!, run.at(-1)!, source, (self) => ({
    nodes: run.map((c) => view(c, self)),
    fields: NO_FIELDS,
  }));

const childrenOf = (raw: Raw, self: FlowNode, pattern: boolean): Children => {
  // The tracer takes a group's first named child for what it holds.
  const kids = self.type === "parenthesized_expression" ? all(raw).filter(isCode) : all(raw);
  if (kids.length === 0) return { nodes: [], fields: NO_FIELDS };
  const fields = new Map<string, FlowNode>();
  const nodes: FlowNode[] = [];
  const fieldByChildId = new Map<number, string>();
  for (const field of FIELD_NAMES) {
    const child = raw.childForFieldName(field);
    if (child && !fieldByChildId.has(child.id)) fieldByChildId.set(child.id, field);
  }

  const isToken = (c: Raw, token: string): boolean => c.isNamed === false && c.type === token;
  const list = !pattern && Object.hasOwn(LISTS, raw.type) ? LISTS[raw.type]! : null;
  const open = list ? kids.findIndex((c) => isToken(c, list.open)) : -1;
  const close = list ? kids.findLastIndex((c) => isToken(c, list.close)) : -1;

  const isMethod = self.type === "method_declaration";
  const receiver = isMethod ? receiverOf(raw) : null;
  const owner = isMethod && !receiver ? companionOwner(raw) : null;
  const kind = isTypeTest(raw) ? "type_test" : raw.type;
  const result = resultOf(raw);

  for (const [i, child] of kids.entries()) {
    if (list && open < close && i >= open && i <= close) {
      if (i > open) continue;
      const node = listOf(self, raw, list.type, kids.slice(open, close + 1));
      nodes.push(node);
      fields.set(list.field, node);
      continue;
    }
    // The grammar names a final `else { … }`, but not the `if` of an `else if`.
    const isElseIf = raw.type === "if_expr" && child.type === "if_expr";
    const field = fieldByChildId.get(child.id) ?? (isElseIf ? "else" : undefined);
    if (receiver && field === "parameters") {
      // The receiver stands before the list, which starts after it.
      const inner = all(child);
      const at = inner.findIndex((c) => c.id === receiver.id);
      const node = new FlowNode(self, shapeOf(receiver, "parameter_declaration"), (own) =>
        childrenOf(receiver, own, false),
      );
      const rest = listOf(self, child, "parameters", inner.slice(at + 1));
      nodes.push(...inner.slice(0, at).map((c) => view(c, self)), node, rest);
      fields.set("receiver", node);
      fields.set("parameters", rest);
      continue;
    }
    if (owner?.id === child.id) {
      const node = companionReceiver(owner, self);
      nodes.push(node);
      fields.set("receiver", node);
      continue;
    }
    const node = view(child, self, {
      pattern: pattern || field === "pattern" || (kind === "type_test" && field === "right"),
      head:
        (raw.type === "construct_expr" && child.type !== "field_initializer") ||
        (pattern && raw.type === "call_expr" && field === "function") ||
        (raw.type === "field_initializer" && pattern && field === "name") ||
        field === "type" ||
        field === "return" ||
        raw.type === "type_arguments",
      result: result?.id === child.id,
    });
    nodes.push(node);
    if (field) {
      const key = `${kind}.${field}`;
      fields.set(Object.hasOwn(FIELDS, key) ? FIELDS[key]! : field, node);
    }
  }

  if (Object.hasOwn(DOTTED_NAMES, raw.type)) {
    const own = declaredNames(raw).at(-1);
    const node = own && nodes.find((c) => c.id === own.id);
    if (node) fields.set("name", node);
  }
  return { nodes, fields };
};

const view = (raw: Raw, parent: FlowNode | null, place: Place = {}): FlowNode => {
  const target = unwrap(raw, place);
  if (target.type === "path" && parent) {
    const segments = parts(target);
    if (segments.length > 1) return memberChain(parent, target, segments);
  }
  if (target.type === "interpolation_name" && parent) return interpolatedName(target, parent);
  return new FlowNode(parent, shapeOf(target, typeOf(target, parent, place)), (self) =>
    childrenOf(target, self, place.pattern === true),
  );
};

export const bloodFlowTree = (root: OutlineSyntaxNode): OutlineSyntaxNode => view(root, null);
