export const decodeJsStringLiteral = (rawText: string): string => {
  let inner = rawText.trim();
  if (
    inner.length >= 2 &&
    ((inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'")) ||
      (inner.startsWith("`") && inner.endsWith("`")))
  ) {
    inner = inner.slice(1, -1);
  }
  if (!inner.includes("\\")) return inner;
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\" || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[++i]!;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "v":
        out += "\v";
        break;
      case "0":
        out += "\0";
        break;
      case "x": {
        const hex = inner.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 2;
        } else {
          out += "x";
        }
        break;
      }
      case "u": {
        if (inner[i + 1] === "{") {
          const close = inner.indexOf("}", i + 2);
          const hex = close !== -1 ? inner.slice(i + 2, close) : "";
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            const cp = Number.parseInt(hex, 16);
            out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
            i = close;
          } else {
            out += "u";
          }
        } else {
          const hex = inner.slice(i + 1, i + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 4;
          } else {
            out += "u";
          }
        }
        break;
      }
      case "\r":
        if (inner[i + 1] === "\n") i++;
        break;
      case "\n":
        break;
      default:
        out += next;
        break;
    }
  }
  return out;
};

export const normalizeJsNumberLiteral = (rawText: string): string => {
  const cleaned = rawText.trim().replace(/_/g, "");
  if (cleaned === "") return "";
  const num = Number(cleaned);
  return Number.isNaN(num) ? cleaned : String(num);
};

export interface ExpressionSyntaxNode {
  readonly type: string;
  readonly text: string;
  readonly isNamed?: boolean;
  readonly children?: readonly (ExpressionSyntaxNode | null)[];
  readonly namedChildren: readonly (ExpressionSyntaxNode | null)[];
  childForFieldName(name: string): ExpressionSyntaxNode | null;
}

export const nodeEndLine = (node: {
  readonly startPosition: { readonly row: number };
  readonly endPosition: { readonly row: number; readonly column: number };
}): number =>
  node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row
    ? node.endPosition.row
    : node.endPosition.row + 1;

export const hasAnonymousChild = (
  node: {
    readonly children?: readonly ({
      readonly isNamed?: boolean;
      readonly type: string;
    } | null)[];
  },
  tokenType: string,
): boolean => {
  if (node.children) {
    return node.children.some((c) => c !== null && c.isNamed === false && c.type === tokenType);
  }
  return false;
};

/**
 * Unwraps parenthesized, `as`, `satisfies`, non-null (`!`), and `<T>`
 * type-assertion wrappers around an expression node.
 */
export const unwrapSyntaxExpression = <T extends ExpressionSyntaxNode>(
  node: T | null,
): T | null => {
  let cur: ExpressionSyntaxNode | null = node;
  while (
    cur &&
    (cur.type === "parenthesized_expression" ||
      cur.type === "as_expression" ||
      cur.type === "satisfies_expression" ||
      cur.type === "type_assertion" ||
      cur.type === "non_null_expression")
  ) {
    const children = cur.namedChildren;
    cur =
      cur.type === "type_assertion"
        ? (children[children.length - 1] ?? null)
        : (children[0] ?? null);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- children of T have the same concrete syntax node type T
  return cur as T | null;
};

const isMemberOrSubscriptNode = (node: ExpressionSyntaxNode): boolean =>
  node.type === "member_expression" ||
  node.type === "subscript_expression" ||
  node.type === "attribute" ||
  node.type === "subscript";

/**
 * Walks `.object` / `.value` through `member_expression`, `subscript_expression`,
 * `attribute`, and `subscript` chains, unwrapping parenthesized, `as`, `satisfies`,
 * non-null (`!`), and type-assertion wrappers at EVERY step, and returns the
 * root identifier node (or `null` if the chain is not rooted at an identifier).
 */
export const extractMutationRootNode = <T extends ExpressionSyntaxNode>(
  lhs: T | null,
  options?: { readonly requireMemberOrSubscript?: boolean },
): T | null => {
  let cur = unwrapSyntaxExpression(lhs);
  if (!cur) return null;
  if (options?.requireMemberOrSubscript && !isMemberOrSubscriptNode(cur)) {
    return null;
  }
  while (cur && isMemberOrSubscriptNode(cur)) {
    const next: ExpressionSyntaxNode | null =
      cur.childForFieldName("object") ?? cur.childForFieldName("value");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- children of T have the same concrete syntax node type T
    cur = unwrapSyntaxExpression(next as T | null);
  }
  if (cur && (cur.type === "identifier" || cur.type === "shorthand_property_identifier_pattern")) {
    return cur;
  }
  return null;
};

export const decodeIdentifierEscapes = (rawText: string): string | null => {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  if (!trimmed.includes("\\")) return trimmed;
  let out = "";
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch !== "\\") {
      out += ch;
      i++;
      continue;
    }
    if (trimmed[i + 1] !== "u") return null;
    if (trimmed[i + 2] === "{") {
      const close = trimmed.indexOf("}", i + 3);
      if (close === -1) return null;
      const hex = trimmed.slice(i + 3, close);
      if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return null;
      const cp = Number.parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return null;
      }
      out += String.fromCodePoint(cp);
      i = close + 1;
      continue;
    }
    const hex4 = trimmed.slice(i + 2, i + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex4)) return null;
    const cp = Number.parseInt(hex4, 16);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (trimmed[i + 6] === "\\" && trimmed[i + 7] === "u" && trimmed[i + 8] !== "{") {
        const lowHex = trimmed.slice(i + 8, i + 12);
        if (/^[0-9a-fA-F]{4}$/.test(lowHex)) {
          const lowCp = Number.parseInt(lowHex, 16);
          if (lowCp >= 0xdc00 && lowCp <= 0xdfff) {
            out += String.fromCharCode(cp, lowCp);
            i += 12;
            continue;
          }
        }
      }
      return null;
    }
    if (cp >= 0xdc00 && cp <= 0xdfff) {
      return null;
    }
    out += String.fromCharCode(cp);
    i += 6;
  }
  return out;
};
