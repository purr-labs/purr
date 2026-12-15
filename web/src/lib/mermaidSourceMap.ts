import type { EffectiveTheme } from "./theme.ts";

export type MermaidDiagramKind = "flowchart" | "state" | "sequence" | "other";

export interface MermaidNodeInfo {
  id: string;
  label: string;
  /** 1-based line number in the diagram source where this node is first defined/labeled. */
  line: number;
  /** Normalized incident/outgoing edge signatures (direction, endpoint, arrow type, edge label). */
  edges: string[];
}

export interface MermaidSourceIndex {
  kind: MermaidDiagramKind;
  nodes: Map<string, MermaidNodeInfo>;
  lines: string[];
  explicitStyledIds: Set<string>;
}

const FLOWCHART_HEADER_RE = /^\s*(?:flowchart|graph)\b/i;
const STATE_HEADER_RE = /^\s*stateDiagram(?:-v2)?\b/i;
const SEQUENCE_HEADER_RE = /^\s*sequenceDiagram\b/i;

const DIRECTIVE_SKIP_RE =
  /^\s*(?:%%|style\b|classDef\b|class\b|click\b|linkStyle\b|direction\b|subgraph\b|end\b|accTitle\b|accDescr\b)/i;

const STYLE_LINE_RE = /^\s*style\s+([A-Za-z_][A-Za-z0-9_-]*)\b/i;

/** Detects the Mermaid diagram family from the first non-comment, non-blank line. */
export const detectMermaidKind = (source: string): MermaidDiagramKind => {
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) continue;
    if (FLOWCHART_HEADER_RE.test(line)) return "flowchart";
    if (STATE_HEADER_RE.test(line)) return "state";
    if (SEQUENCE_HEADER_RE.test(line)) return "sequence";
    return "other";
  }
  return "other";
};

interface ParsedFlowNode {
  id: string;
  label: string;
  hasExplicitLabel: boolean;
}

interface ParsedFlowArrow {
  arrow: string;
  label: string;
}

interface ParsedFlowStatement {
  /** Groups of parallel nodes separated by arrows (e.g. `A & B -->|yes| C` -> `[[A, B], [C]]`). */
  groups: ParsedFlowNode[][];
  /** Arrow connecting `groups[k]` to `groups[k + 1]`. */
  arrows: ParsedFlowArrow[];
}

const FLOW_KEYWORD_RE = /^(?:subgraph|end|direction|style|classDef|class|click|linkStyle)$/i;

const FLOWCHART_ARROWS = [
  "<-->",
  "<==>",
  "-.->",
  "-.-",
  "-->",
  "---",
  "==>",
  "~~~",
  "o--o",
  "x--x",
  "--o",
  "--x",
] as const;

const INLINE_ARROW_PAIRS: ReadonlyArray<readonly [string, string, string]> = [
  ["-- ", " -->", "-->"],
  ["-- ", " ---", "---"],
  ["-. ", " .->", "-.->"],
  ["== ", " ==>", "==>"],
];

/**
 * Matches a flowchart arrow starting at `pos` in `line` (outside quotes/brackets).
 * Captures arrow type and optional inline or `|label|` edge label using plain
 * string matching (no regexes).
 */
const matchFlowchartArrowAt = (
  line: string,
  pos: number,
): { arrow: string; label: string; end: number } | null => {
  const slice = line.slice(pos);

  // 1. Inline-labeled arrow: `-- some text -->`, `-. some text .->`, `== some text ==>`
  for (const [open, close, arrow] of INLINE_ARROW_PAIRS) {
    if (!slice.startsWith(open)) continue;
    const closeIdx = slice.indexOf(close, open.length);
    if (closeIdx === -1) continue;
    const label = slice.slice(open.length, closeIdx).trim();
    if (!label || label.includes("\n")) continue;
    return { arrow, label, end: pos + closeIdx + close.length };
  }

  // 2. Standard arrows optionally followed by `|edge label|`
  for (const arrow of FLOWCHART_ARROWS) {
    if (!slice.startsWith(arrow)) continue;
    let cursor = arrow.length;
    while (cursor < slice.length && (slice[cursor] === " " || slice[cursor] === "\t")) cursor++;
    if (slice[cursor] === "|") {
      const endPipe = slice.indexOf("|", cursor + 1);
      if (endPipe !== -1) {
        return {
          arrow,
          label: slice.slice(cursor + 1, endPipe).trim(),
          end: pos + endPipe + 1,
        };
      }
    }
    return { arrow, label: "", end: pos + arrow.length };
  }

  return null;
};

/**
 * Parses a single flowchart node operand (e.g. `api-gateway["Paid & delivered"]`
 * or `Auth{Valid Token?}` or bare `Client`) respecting nested brackets and quotes.
 */
const parseFlowchartNodeOperand = (raw: string): ParsedFlowNode | null => {
  const s = raw.trim();
  if (!s) return null;

  // Node IDs in Mermaid flowcharts can include letters, digits, `_`, and `-`
  // (single hyphens inside IDs like `api-gateway`, stopping before `--`, `-.`,
  // whitespace, or shape delimiters).
  let i = 0;
  if (!/[A-Za-z_]/.test(s[0]!)) return null;
  while (i < s.length) {
    const ch = s[i]!;
    if (/[A-Za-z0-9_]/.test(ch)) {
      i++;
    } else if (ch === "-" && i + 1 < s.length && /[A-Za-z0-9_]/.test(s[i + 1]!)) {
      i++;
    } else {
      break;
    }
  }
  const id = s.slice(0, i);
  if (!id || FLOW_KEYWORD_RE.test(id)) return null;

  // Strip optional `:::className` suffix when no shape follows.
  let rest = s.slice(i).trim();
  if (!rest || rest.startsWith(":::")) {
    return { id, label: id, hasExplicitLabel: false };
  }

  // Match Mermaid shape delimiters: ([...]), [(...)], ((...)), [[...]], {{...}}, [...], (...), {...}, >...]
  const shapePairs: ReadonlyArray<readonly [string, string]> = [
    ["([", "])"],
    ["[(", ")]"],
    ["((", "))"],
    ["[[", "]]"],
    ["{{", "}}"],
    ["[/", "/]"],
    ["[\\", "\\]"],
    ["[", "]"],
    ["(", ")"],
    ["{", "}"],
    [">", "]"],
  ];

  for (const [open, close] of shapePairs) {
    if (!rest.startsWith(open)) continue;
    // Find matching closing delimiter outside double-quoted strings.
    let j = open.length;
    let inQuote = false;
    let closeIdx = -1;
    while (j <= rest.length - close.length) {
      const ch = rest[j]!;
      if (ch === '"' && rest[j - 1] !== "\\") {
        inQuote = !inQuote;
        j++;
        continue;
      }
      if (!inQuote && rest.startsWith(close, j)) {
        closeIdx = j;
        break;
      }
      j++;
    }
    if (closeIdx !== -1) {
      const rawLabel = rest.slice(open.length, closeIdx).trim();
      const cleaned = rawLabel.replace(/^["']|["']$/g, "").trim();
      return { id, label: cleaned || id, hasExplicitLabel: true };
    }
  }

  return { id, label: id, hasExplicitLabel: false };
};

/**
 * Splits a flowchart statement into parallel node groups and connecting arrows
 * without splitting inside brackets (`[...]`, `(...)`, `{...}`) or `"..."` quotes.
 */
const parseFlowchartStatement = (line: string): ParsedFlowStatement => {
  const groups: ParsedFlowNode[][] = [];
  const arrows: ParsedFlowArrow[] = [];

  let currentGroup: ParsedFlowNode[] = [];
  let segStart = 0;
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inQuote = false;

  const pushOperand = (endIdx: number) => {
    const parsed = parseFlowchartNodeOperand(line.slice(segStart, endIdx));
    if (parsed) currentGroup.push(parsed);
  };

  while (i < line.length) {
    const ch = line[i]!;
    if (inQuote) {
      if (ch === '"' && line[i - 1] !== "\\") inQuote = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i++;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      i++;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i++;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }

    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === "&") {
        pushOperand(i);
        segStart = i + 1;
        i++;
        continue;
      }
      if (ch === "-" || ch === "=" || ch === "<" || ch === "~" || ch === "o" || ch === "x") {
        // Attempt complete arrow recognition before treating `-` as part of a
        // hyphenated identifier: a single `-` in `api-gateway` will not match
        // an arrow, while compact arrows like `A-->B` and `api-gateway-->B` will.
        // Only guard `o`/`x` endpoints (`o--o`, `x--x`) against mid-identifier letters.
        const prevChar = i > 0 ? line[i - 1]! : " ";
        const isMidLetterEndpoint = (ch === "o" || ch === "x") && /[A-Za-z0-9_]/.test(prevChar);
        if (!isMidLetterEndpoint) {
          const arrowHit = matchFlowchartArrowAt(line, i);
          if (arrowHit) {
            pushOperand(i);
            groups.push(currentGroup);
            arrows.push({ arrow: arrowHit.arrow, label: arrowHit.label });
            currentGroup = [];
            i = arrowHit.end;
            segStart = i;
            continue;
          }
        }
      }
    }

    i++;
  }

  pushOperand(line.length);
  if (currentGroup.length > 0 || groups.length > 0) {
    groups.push(currentGroup);
  }

  return { groups, arrows };
};

const splitTopLevelStatements = (line: string): string[] => {
  const out: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuote) {
      if (ch === '"' && line[i - 1] !== "\\") inQuote = false;
      continue;
    }
    if (ch === '"') inQuote = true;
    else if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === ";" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const seg = line.slice(start, i).trim();
      if (seg) out.push(seg);
      start = i + 1;
    }
  }
  const tail = line.slice(start).trim();
  if (tail) out.push(tail);
  return out;
};

const indexFlowchart = (lines: string[]): MermaidSourceIndex => {
  const nodes = new Map<string, MermaidNodeInfo>();
  const explicitStyledIds = new Set<string>();

  const upsert = (tok: ParsedFlowNode, lineNum: number) => {
    const existing = nodes.get(tok.id);
    if (!existing) {
      nodes.set(tok.id, { id: tok.id, label: tok.label, line: lineNum, edges: [] });
      return;
    }
    if (tok.hasExplicitLabel && existing.label === existing.id && tok.label !== tok.id) {
      existing.label = tok.label;
      existing.line = lineNum;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("%%")) continue;

    // Split top-level semicolon statements FIRST so header-line statements
    // (`graph TD; A-->B`) and inline `style` directives (`A-->B; style A fill:#f00`)
    // are each classified individually without losing the physical line number.
    const statements = splitTopLevelStatements(trimmed);
    for (const stmt of statements) {
      const styleMatch = STYLE_LINE_RE.exec(stmt);
      if (styleMatch) {
        explicitStyledIds.add(styleMatch[1]!);
        continue;
      }
      if (FLOWCHART_HEADER_RE.test(stmt) || DIRECTIVE_SKIP_RE.test(stmt)) continue;

      const { groups, arrows } = parseFlowchartStatement(stmt);
      for (const group of groups) {
        for (const tok of group) {
          upsert(tok, i + 1);
        }
      }
      for (let g = 0; g < arrows.length; g++) {
        const fromGroup = groups[g] ?? [];
        const toGroup = groups[g + 1] ?? [];
        const { arrow, label } = arrows[g]!;
        for (const fromTok of fromGroup) {
          const fromNode = nodes.get(fromTok.id);
          if (!fromNode) continue;
          for (const toTok of toGroup) {
            fromNode.edges.push(`${fromTok.id}${arrow}${toTok.id}|${label}`);
          }
        }
      }
    }
  }

  return { kind: "flowchart", nodes, lines, explicitStyledIds };
};

const STATE_ID_TOKEN_RE = /^(?:\[\*\]|[A-Za-z_][A-Za-z0-9_-]*)$/;
const STATE_ALIAS_RE = /^\s*state\s+"([^"]+)"\s+as\s+([A-Za-z_][A-Za-z0-9_-]*)/i;
const STATE_DESC_RE = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.+)$/;

const parseStateTransition = (
  trimmed: string,
): { from: string; to: string; edgeLabel: string } | null => {
  const arrowIdx = trimmed.indexOf("-->");
  if (arrowIdx === -1) return null;
  const from = trimmed.slice(0, arrowIdx).trim();
  if (!STATE_ID_TOKEN_RE.test(from)) return null;
  const rhs = trimmed.slice(arrowIdx + 3).trim();
  const colonIdx = rhs.indexOf(":");
  const to = (colonIdx === -1 ? rhs : rhs.slice(0, colonIdx)).trim();
  if (!STATE_ID_TOKEN_RE.test(to)) return null;
  const edgeLabel = colonIdx === -1 ? "" : rhs.slice(colonIdx + 1).trim();
  return { from, to, edgeLabel };
};

const indexStateDiagram = (lines: string[]): MermaidSourceIndex => {
  const nodes = new Map<string, MermaidNodeInfo>();
  const explicitStyledIds = new Set<string>();

  const upsert = (id: string, label: string, lineNum: number, preferLabel = false) => {
    if (id === "[*]") return;
    const existing = nodes.get(id);
    if (!existing) {
      nodes.set(id, { id, label, line: lineNum, edges: [] });
      return;
    }
    if (preferLabel && label) {
      existing.label = label;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const styleMatch = STYLE_LINE_RE.exec(trimmed);
    if (styleMatch) {
      explicitStyledIds.add(styleMatch[1]!);
      continue;
    }
    if (STATE_HEADER_RE.test(trimmed) || DIRECTIVE_SKIP_RE.test(trimmed)) continue;

    const alias = STATE_ALIAS_RE.exec(trimmed);
    if (alias) {
      upsert(alias[2]!, alias[1]!.trim(), i + 1, true);
      continue;
    }
    const trans = parseStateTransition(trimmed);
    if (trans) {
      const { from, to, edgeLabel } = trans;
      upsert(from, from, i + 1);
      upsert(to, to, i + 1);
      if (from === "[*]" && to !== "[*]") {
        // Track transitions from start pseudo-node on the destination state so
        // adding/removing/relabeling `[*] --> S` is detected in semantic diffs.
        nodes.get(to)?.edges.push(`[*]-->${to}|${edgeLabel}`);
      } else if (from !== "[*]") {
        nodes.get(from)?.edges.push(`${from}-->${to}|${edgeLabel}`);
      }
      continue;
    }
    const desc = STATE_DESC_RE.exec(trimmed);
    if (desc) {
      upsert(desc[1]!, desc[2]!.trim(), i + 1, true);
    }
  }

  return { kind: "state", nodes, lines, explicitStyledIds };
};

const SEQUENCE_PARTICIPANT_RE = /^\s*(?:participant|actor)\s+([A-Za-z0-9_-]+)(?:\s+as\s+(.+))?$/i;

const indexSequenceDiagram = (lines: string[]): MermaidSourceIndex => {
  const nodes = new Map<string, MermaidNodeInfo>();
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    const match = SEQUENCE_PARTICIPANT_RE.exec(trimmed);
    if (match) {
      const id = match[1]!;
      const label = (match[2] ?? id).trim();
      if (!nodes.has(id)) {
        nodes.set(id, { id, label, line: i + 1, edges: [] });
      }
    }
  }
  return { kind: "sequence", nodes, lines, explicitStyledIds: new Set() };
};

export const indexMermaidSource = (source: string): MermaidSourceIndex => {
  const lines = source.split(/\r?\n/);
  const kind = detectMermaidKind(source);
  if (kind === "flowchart") return indexFlowchart(lines);
  if (kind === "state") return indexStateDiagram(lines);
  if (kind === "sequence") return indexSequenceDiagram(lines);
  return { kind: "other", nodes: new Map(), lines, explicitStyledIds: new Set() };
};

const MERMAID_FLOWCHART_ID_RE = /(?:^|-)flowchart-([A-Za-z_][A-Za-z0-9_-]*)-\d+$/;
const MERMAID_STATE_ID_RE = /(?:^|-)state-([A-Za-z_][A-Za-z0-9_-]*)-\d+$/;
const MERMAID_ENTITY_ID_RE = /(?:^|-)entity-([A-Za-z_][A-Za-z0-9_-]*)-\d+$/;

const extractNodeIdFromElementId = (elId: string): string | null => {
  const flowMatch = MERMAID_FLOWCHART_ID_RE.exec(elId);
  if (flowMatch) return flowMatch[1]!;
  const stateMatch = MERMAID_STATE_ID_RE.exec(elId);
  if (stateMatch) return stateMatch[1]!;
  const entityMatch = MERMAID_ENTITY_ID_RE.exec(elId);
  if (entityMatch) return entityMatch[1]!;
  return null;
};

export interface MermaidClickHit {
  /** 1-based line number in the Mermaid source. */
  line: number;
  nodeId?: string;
  label?: string;
}

/**
 * Resolves a click target inside a rendered Mermaid SVG back to its 1-based
 * defining source line (for click-node-to-source-line navigation & commenting).
 *
 * Resolves exact node IDs first; when falling back to visible label text, only
 * resolves when the match is unambiguous so duplicate labels never jump to the
 * wrong line.
 */
export const resolveMermaidClickLine = (
  target: EventTarget | null,
  source: string,
): MermaidClickHit | null => {
  if (!(target instanceof Element)) return null;
  const index = indexMermaidSource(source);

  let cur: Element | null = target;
  let clickedNodeEl: Element | null = null;
  while (cur && cur.tagName.toLowerCase() !== "svg") {
    const id = cur.getAttribute("id") ?? "";
    const parsedId = id ? extractNodeIdFromElementId(id) : null;
    if (parsedId) {
      const node = index.nodes.get(parsedId);
      if (node) {
        return { line: node.line, nodeId: node.id, label: node.label };
      }
    }
    const actorName = cur.classList.contains("actor") ? cur.getAttribute("name")?.trim() : null;
    if (actorName) {
      const actorNode = index.nodes.get(actorName);
      if (actorNode) {
        return { line: actorNode.line, nodeId: actorNode.id, label: actorNode.label };
      }
    }
    if (
      !clickedNodeEl &&
      (cur.classList.contains("node") ||
        cur.classList.contains("statediagram-state") ||
        cur.classList.contains("actor") ||
        cur.classList.contains("note") ||
        cur.classList.contains("cluster"))
    ) {
      clickedNodeEl = cur;
    }
    cur = cur.parentElement;
  }

  // Fallback: match the clicked node's visible text only when unambiguous.
  // Shape elements like `<rect class="actor">` or `<rect class="note">` are
  // siblings of their `<text>` inside an enclosing `<g>`, so when the clicked
  // element itself has no text, look at its immediate enclosing `<g>` (not `<svg>`).
  let candidateEl: Element = clickedNodeEl ?? target;
  let text = candidateEl.textContent?.trim().replace(/\s+/g, " ") ?? "";
  if (!text) {
    const parentG = candidateEl.parentElement;
    if (parentG && parentG.tagName.toLowerCase() === "g") {
      candidateEl = parentG;
      text = candidateEl.textContent?.trim().replace(/\s+/g, " ") ?? "";
    }
  }
  if (!text) return null;
  const lower = text.toLowerCase();

  const labelMatches: MermaidNodeInfo[] = [];
  for (const node of index.nodes.values()) {
    if (node.label.toLowerCase() === lower || node.id.toLowerCase() === lower) {
      labelMatches.push(node);
    }
  }
  if (labelMatches.length === 1) {
    const hit = labelMatches[0]!;
    return { line: hit.line, nodeId: hit.id, label: hit.label };
  }
  if (labelMatches.length > 1) {
    // Ambiguous label (multiple nodes share this text and no unique ID was found).
    return null;
  }

  // Last resort for non-indexed diagram types (ER, sequence messages, etc.):
  // match only if exactly one non-comment source line contains the clicked text.
  if (text.length >= 2) {
    let matchedLine: number | null = null;
    for (let i = 0; i < index.lines.length; i++) {
      const raw = index.lines[i]!;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("%%")) continue;
      if (raw.toLowerCase().includes(lower)) {
        if (matchedLine !== null) return null;
        matchedLine = i + 1;
      }
    }
    if (matchedLine !== null) {
      return { line: matchedLine, label: text };
    }
  }

  return null;
};

export interface MermaidDiffAnnotation {
  supported: boolean;
  hasChanges: boolean;
  beforeAnnotated: string;
  afterAnnotated: string;
  counts: {
    added: number;
    removed: number;
    modified: number;
  };
}

const sameEdges = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  const sa = a.toSorted();
  const sb = b.toSorted();
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
};

/**
 * Computes a semantic node/edge diff for modified flowcharts and state diagrams
 * and returns annotated copies of `beforeSource` / `afterSource` with subtle
 * theme-aware `classDef` highlights for added, removed, and modified nodes.
 * Nodes with explicit author `style <id>` directives are left untouched.
 */
export const annotateMermaidDiff = (
  beforeSource: string,
  afterSource: string,
  effective: EffectiveTheme,
): MermaidDiffAnnotation => {
  const beforeIdx = indexMermaidSource(beforeSource);
  const afterIdx = indexMermaidSource(afterSource);

  const supported =
    (beforeIdx.kind === "flowchart" || beforeIdx.kind === "state") &&
    beforeIdx.kind === afterIdx.kind;

  if (!supported) {
    return {
      supported: false,
      hasChanges: false,
      beforeAnnotated: beforeSource,
      afterAnnotated: afterSource,
      counts: { added: 0, removed: 0, modified: 0 },
    };
  }

  const addedIds: string[] = [];
  const removedIds: string[] = [];
  const modifiedIds: string[] = [];

  for (const [id, bNode] of beforeIdx.nodes) {
    const aNode = afterIdx.nodes.get(id);
    if (!aNode) {
      removedIds.push(id);
    } else if (bNode.label !== aNode.label || !sameEdges(bNode.edges, aNode.edges)) {
      modifiedIds.push(id);
    }
  }
  for (const id of afterIdx.nodes.keys()) {
    if (!beforeIdx.nodes.has(id)) {
      addedIds.push(id);
    }
  }

  const hasChanges = addedIds.length > 0 || removedIds.length > 0 || modifiedIds.length > 0;
  if (!hasChanges) {
    return {
      supported: true,
      hasChanges: false,
      beforeAnnotated: beforeSource,
      afterAnnotated: afterSource,
      counts: { added: 0, removed: 0, modified: 0 },
    };
  }

  const isDark = effective === "dark";
  const addedDef = isDark
    ? "classDef purrDiffAdded fill:#12261e,stroke:#3fb950,stroke-width:2px,color:#aff5b4"
    : "classDef purrDiffAdded fill:#dafbe1,stroke:#1a7f37,stroke-width:2px,color:#116329";
  const removedDef = isDark
    ? "classDef purrDiffRemoved fill:#2d1517,stroke:#f85149,stroke-width:2px,color:#ffdcd7"
    : "classDef purrDiffRemoved fill:#ffebe9,stroke:#cf222e,stroke-width:2px,color:#82071e";
  const modifiedDef = isDark
    ? "classDef purrDiffModified fill:#2b2111,stroke:#d29922,stroke-width:2px,color:#f8e3a1"
    : "classDef purrDiffModified fill:#fff8c5,stroke:#9a6700,stroke-width:2px,color:#633c01";

  const beforeLines: string[] = [];
  const removedUnstyled = removedIds.filter((id) => !beforeIdx.explicitStyledIds.has(id));
  const modifiedBeforeUnstyled = modifiedIds.filter((id) => !beforeIdx.explicitStyledIds.has(id));
  if (removedUnstyled.length > 0) {
    beforeLines.push(removedDef, `class ${removedUnstyled.join(",")} purrDiffRemoved`);
  }
  if (modifiedBeforeUnstyled.length > 0) {
    beforeLines.push(modifiedDef, `class ${modifiedBeforeUnstyled.join(",")} purrDiffModified`);
  }

  const afterLines: string[] = [];
  const addedUnstyled = addedIds.filter((id) => !afterIdx.explicitStyledIds.has(id));
  const modifiedAfterUnstyled = modifiedIds.filter((id) => !afterIdx.explicitStyledIds.has(id));
  if (addedUnstyled.length > 0) {
    afterLines.push(addedDef, `class ${addedUnstyled.join(",")} purrDiffAdded`);
  }
  if (modifiedAfterUnstyled.length > 0) {
    afterLines.push(modifiedDef, `class ${modifiedAfterUnstyled.join(",")} purrDiffModified`);
  }

  return {
    supported: true,
    hasChanges: true,
    beforeAnnotated:
      beforeLines.length > 0
        ? `${beforeSource.trimEnd()}\n${beforeLines.join("\n")}`
        : beforeSource,
    afterAnnotated:
      afterLines.length > 0 ? `${afterSource.trimEnd()}\n${afterLines.join("\n")}` : afterSource,
    counts: {
      added: addedIds.length,
      removed: removedIds.length,
      modified: modifiedIds.length,
    },
  };
};
