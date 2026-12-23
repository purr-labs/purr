import type { OutlineSyntaxNode, OutlineSyntaxPoint } from "../extract.ts";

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
 * Nodes are made on the way down from the root, so a parent is always known.
 * A dropped wrapper is never seen. An added node takes the id of a wrapper it
 * replaces, or its owner's id plus a half: real ids are whole numbers.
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
  fn_item: "function_item",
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
  tuple_expr: "tuple",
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
  "for_expr.iterable": "value",
  "if_expr.else": "alternative",
  "if_expr.then": "consequence",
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
const hasToken = (raw: Raw, token: string): boolean =>
  all(raw).some((c) => c.isNamed === false && c.type === token);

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

/** `a.Pool<T>` and `view Pool` both name `Pool`: the segment that says which type it is. */
const nominalSegment = (type: Raw | null): Raw | null => {
  let cur = type;
  while (cur?.type === "view_type") cur = named(cur)[0] ?? null;
  return cur?.type === "type_path" ? (named(cur).at(-1) ?? null) : null;
};

/** "A `T.f` that takes a `T` first is a method" (Blood's language guide). */
const receiverOf = (fn: Raw): Raw | null => {
  const owner = declaredNames(fn).at(-2);
  const params = fn.childForFieldName("parameters");
  const first = params && named(params).find((c) => c.type === "parameter");
  if (!owner || !first) return null;
  const segment = nominalSegment(first.childForFieldName("type"));
  return segment && named(segment)[0]?.text === owner.text ? first : null;
};

/** Whether a statement is the value of the function whose body it ends. */
const isResult = (statement: Raw): boolean => {
  const block = statement.parent;
  const fn = block?.parent;
  if (!block || !fn || named(block).at(-1)?.id !== statement.id) return false;
  return (
    fn.type === "closure" || (fn.type === "fn_item" && fn.childForFieldName("return") !== null)
  );
};

/** What `raw` stands for once wrappers that say nothing to the tracer are gone. */
const unwrap = (raw: Raw, pattern: boolean): Raw => {
  let cur = raw;
  while (true) {
    const kids = named(cur);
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
      case "unary_expr":
        inner = hasToken(cur, "move") ? only : null;
        break;
      case "statement":
        inner =
          only && (only.type === "let_statement" || only.type === "return_expr" || isResult(cur))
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
const memberChain = (parent: FlowNode | null, path: Raw, segments: readonly Raw[]): FlowNode => {
  const last = segments.at(-1)!;
  if (segments.length === 1 && parent) return view(last, parent, false);
  const build = (self: FlowNode): Children => {
    const object = memberChain(self, path, segments.slice(0, -1));
    const property = view(last, self, false);
    return {
      nodes: [object, property],
      fields: new Map([
        ["object", object],
        ["property", property],
      ]),
    };
  };
  return added(parent!, last.id, "member_expression", segments[0]!, last, path, build);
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

const typeOf = (raw: Raw, parent: FlowNode | null, pattern: boolean, head: boolean): string => {
  if (Object.hasOwn(NAME_TYPES, raw.type)) {
    return head || parent?.type === "generic_type" ? "type_identifier" : "identifier";
  }
  if (pattern && Object.hasOwn(PATTERN_TYPES, raw.type)) return PATTERN_TYPES[raw.type]!;
  switch (raw.type) {
    case "assignment_expr":
      return hasToken(raw, "=") ? "assignment_expression" : "compound_assignment_expr";
    case "argument":
      return "keyword_argument";
    case "binary_expr":
      return "binary_expression";
    case "field_initializer":
      return raw.childForFieldName("value") ? "field_initializer" : "shorthand_field_initializer";
    case "fn_item":
      return receiverOf(raw) ? "method_declaration" : "function_item";
    case "string":
      // The tracer skips plain strings whole, and reads what a template interpolates.
      return named(raw).some((c) => c.type.startsWith("interpolation_"))
        ? "template_string"
        : "string_literal";
    case "type_segment":
      return "generic_type";
  }
  return Object.hasOwn(TYPES, raw.type) ? TYPES[raw.type]! : raw.type;
};

/** Children the tracer expects under one list node: which they are, and that node's type and field. */
const groupOf = (raw: Raw): { member: string; type: string; field: string } | null => {
  switch (raw.type) {
    case "call_expr":
    case "generic_call_expr":
      return { member: "argument", type: "arguments", field: "arguments" };
    case "closure":
      return { member: "closure_parameter", type: "closure_parameters", field: "parameters" };
    case "construct_expr":
      return { member: "field_initializer", type: "field_initializer_list", field: "body" };
    default:
      return null;
  }
};

const childrenOf = (raw: Raw, self: FlowNode, pattern: boolean): Children => {
  const fields = new Map<string, FlowNode>();
  const nodes: FlowNode[] = [];
  const fieldByChildId = new Map<number, string>();
  for (const field of FIELD_NAMES) {
    const child = raw.childForFieldName(field);
    if (child && !fieldByChildId.has(child.id)) fieldByChildId.set(child.id, field);
  }

  const isMethod = self.type === "method_declaration";
  const receiver = isMethod ? receiverOf(raw) : null;
  const group = pattern ? null : groupOf(raw);
  const members = group ? named(raw).filter((c) => c.type === group.member) : [];
  const isType = raw.type === "binary_expr" && hasToken(raw, "is");

  for (const child of all(raw)) {
    const field = fieldByChildId.get(child.id);
    if (group && members.length > 0 && child.type === group.member) {
      if (child.id !== members[0]!.id) continue;
      const list = added(
        self,
        raw.id + 0.5,
        group.type,
        members[0]!,
        members.at(-1)!,
        raw,
        (own) => ({ nodes: members.map((m) => view(m, own, false)), fields: NO_FIELDS }),
      );
      nodes.push(list);
      fields.set(group.field, list);
      continue;
    }
    if (receiver && field === "parameters") {
      const node = new FlowNode(self, shapeOf(receiver, "parameter_declaration"), (own) =>
        childrenOf(receiver, own, false),
      );
      nodes.push(node);
      fields.set("receiver", node);
    }
    if (self.type === "parameters" && self.parent?.childForFieldName("receiver")?.id === child.id) {
      continue;
    }
    const binds = pattern || field === "pattern" || (isType && field === "right");
    const head =
      (raw.type === "construct_expr" && child.type !== "field_initializer") ||
      (pattern && raw.type === "call_expr" && field === "function") ||
      (raw.type === "field_initializer" && pattern && field === "name") ||
      field === "type" ||
      field === "return" ||
      raw.type === "type_arguments";
    const node = view(child, self, binds, head);
    nodes.push(node);
    if (field) {
      const key = `${raw.type}.${field}`;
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

const view = (raw: Raw, parent: FlowNode | null, pattern: boolean, head = false): FlowNode => {
  const target = unwrap(raw, pattern);
  if (target.type === "path" && parent) {
    const segments = named(target);
    if (segments.length > 1) return memberChain(parent, target, segments);
  }
  if (target.type === "interpolation_name" && parent) return interpolatedName(target, parent);
  return new FlowNode(parent, shapeOf(target, typeOf(target, parent, pattern, head)), (self) =>
    childrenOf(target, self, pattern),
  );
};

export const bloodFlowTree = (root: OutlineSyntaxNode): OutlineSyntaxNode =>
  view(root, null, false);
