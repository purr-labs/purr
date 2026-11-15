import { escapeHtml } from "./escape.ts";

export const SWATCH_CLASS = "color-swatch";

/**
 * Exact `style` value emitted on `<span class="color-swatch">`: a canonical
 * lowercase 6- or 8-digit hex value (`--swatch-color:#rrggbb` or
 * `--swatch-color:#rrggbbaa`). Shared with `sanitizeHtml.ts` so untrusted
 * markup can never smuggle arbitrary CSS properties or `url(...)` values.
 */
export const SWATCH_STYLE_RE = /^--swatch-color:#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;

export const swatchSpanHtml = (cssHex: string): string =>
  `<span class="${SWATCH_CLASS}" style="--swatch-color:${cssHex}"></span>`;

export interface ColorMatch {
  start: number;
  end: number;
  /** Offset where the swatch element should be inserted (before an enclosing quote when quoted). */
  insertAt: number;
  /** Canonical lowercase `#rrggbb` (when opaque) or `#rrggbbaa`. */
  cssHex: string;
}

/**
 * Optional tree-sitter AST classification for `#` positions on a single source line
 * (`src/highlight/engine.ts`).
 */
export interface LineColorAstContext {
  /** Columns where `#` is non-color language syntax (e.g. JS `#private`, CSS `#id`, `#comment`). */
  excludedHashCols?: ReadonlySet<number>;
  /** Columns where CSS/SCSS parsed an explicit `(color_value)` node (e.g. `color: #123;`, `color: #bed;`). */
  cssColorCols?: ReadonlySet<number>;
}

const EMPTY_MATCHES: readonly ColorMatch[] = [];

const QUICK_TEXT_COLOR_RE = /#[0-9a-fA-F]{3}|rgba?\(/i;
const CANDIDATE_RE = /#[0-9a-fA-F]{3,}|rgba?\(/gi;

const HEX_PREV_FORBIDDEN_RE = /[\p{L}\p{N}_/.&#$-]/u;
const HEX_NEXT_FORBIDDEN_RE = /[\p{L}\p{N}_#$([-]/u;
const RGB_PREV_FORBIDDEN_RE = /[\p{L}\p{N}_$-]/u;

const NUMBER_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const PERCENT_RE = /^(?:\d+(?:\.\d+)?|\.\d+)%$/;
const PURE_DIGITS_RE = /^\d+$/;
const PURE_HEX_LETTERS_RE = /^[a-fA-F]+$/;

const byteHex = (n: number): string => {
  const clamped = Math.max(0, Math.min(255, Math.round(n)));
  return clamped.toString(16).padStart(2, "0");
};

const formatRgbaHex = (r: number, g: number, b: number, a: number): string => {
  const rgb = `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;
  const alphaByte = Math.max(0, Math.min(255, Math.round(a)));
  return alphaByte === 255 ? rgb : `${rgb}${byteHex(alphaByte)}`;
};

const isRepeatedChar = (chars: string): boolean => {
  const first = chars[0]?.toLowerCase();
  for (let i = 1; i < chars.length; i++) {
    if (chars[i]?.toLowerCase() !== first) return false;
  }
  return true;
};

const isQuoteChar = (ch: string): boolean => ch === '"' || ch === "'" || ch === "`";

const insertionOffset = (text: string, start: number, end: number): number => {
  if (start > 0 && end < text.length) {
    const open = text[start - 1]!;
    if (isQuoteChar(open) && text[end] === open) {
      return start - 1;
    }
  }
  return start;
};

const normalizeHexLiteral = (
  text: string,
  hashIndex: number,
  rawHex: string,
  astContext?: LineColorAstContext,
): string | null => {
  const len = rawHex.length;
  if (len !== 3 && len !== 4 && len !== 6 && len !== 8) return null;
  if (astContext?.excludedHashCols?.has(hashIndex)) return null;

  const prev = hashIndex > 0 ? text[hashIndex - 1]! : "";
  if (prev !== "" && HEX_PREV_FORBIDDEN_RE.test(prev)) return null;

  const end = hashIndex + 1 + len;
  const next = end < text.length ? text[end]! : "";
  if (next !== "" && HEX_NEXT_FORBIDDEN_RE.test(next)) return null;

  // Non-repeated 3- or 4-char single-class tokens:
  // - Pure digits (`#153`, `#252`, `#1005`) are issue/PR numbers unless CSS/SCSS parsed
  //   an explicit `(color_value)` node (`color: #123;`) or the token is a standalone
  //   quoted literal (`"#123"`).
  // - Pure `[a-fA-F]` letters (`#fade`, `#cafe`, `#dead`, `#bed`, `#add`, `#fab`) are
  //   English words, CSS ID selectors (`querySelector("#add")`), or URL fragments
  //   (`href="#bed"`) even when quoted, so they require an explicit CSS `(color_value)`
  //   node (`color: #bed;`, `border-color: #cafe;`).
  if ((len === 3 || len === 4) && !isRepeatedChar(rawHex)) {
    const isCssAstColor = astContext?.cssColorCols?.has(hashIndex) ?? false;
    if (PURE_HEX_LETTERS_RE.test(rawHex)) {
      if (!isCssAstColor) return null;
    } else if (PURE_DIGITS_RE.test(rawHex)) {
      const isQuotedLiteral = (prev === '"' && next === '"') || (prev === "'" && next === "'");
      if (!isCssAstColor && !isQuotedLiteral) return null;
    }
  }

  const lower = rawHex.toLowerCase();
  if (len === 3) {
    return `#${lower[0]}${lower[0]}${lower[1]}${lower[1]}${lower[2]}${lower[2]}`;
  }
  if (len === 4) {
    const rgb = `#${lower[0]}${lower[0]}${lower[1]}${lower[1]}${lower[2]}${lower[2]}`;
    return lower[3] === "f" ? rgb : `${rgb}${lower[3]}${lower[3]}`;
  }
  if (len === 6) {
    return `#${lower}`;
  }
  return lower.endsWith("ff") ? `#${lower.slice(0, 6)}` : `#${lower}`;
};

interface ParsedChannel {
  byte: number;
  isPercent: boolean;
}

const parseRgbChannel = (token: string): ParsedChannel | null => {
  if (PERCENT_RE.test(token)) {
    const pct = Number(token.slice(0, -1));
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    return { byte: Math.round((pct / 100) * 255), isPercent: true };
  }
  if (NUMBER_RE.test(token)) {
    const num = Number(token);
    if (!Number.isFinite(num) || num < 0 || num > 255) return null;
    return { byte: Math.round(num), isPercent: false };
  }
  return null;
};

const parseAlphaChannel = (token: string): number | null => {
  if (PERCENT_RE.test(token)) {
    const pct = Number(token.slice(0, -1));
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    return Math.round((pct / 100) * 255);
  }
  if (NUMBER_RE.test(token)) {
    const num = Number(token);
    if (!Number.isFinite(num) || num < 0 || num > 1) return null;
    return Math.round(num * 255);
  }
  return null;
};

const parseRgbArgs = (rawArgs: string): string | null => {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.includes(",")) {
    if (trimmed.includes("/")) return null;
    const parts = trimmed.split(",");
    if (parts.length !== 3 && parts.length !== 4) return null;
    const r = parseRgbChannel(parts[0]!.trim());
    const g = parseRgbChannel(parts[1]!.trim());
    const b = parseRgbChannel(parts[2]!.trim());
    if (!r || !g || !b) return null;
    if (r.isPercent !== g.isPercent || r.isPercent !== b.isPercent) return null;
    let alpha = 255;
    if (parts.length === 4) {
      const parsedAlpha = parseAlphaChannel(parts[3]!.trim());
      if (parsedAlpha === null) return null;
      alpha = parsedAlpha;
    }
    return formatRgbaHex(r.byte, g.byte, b.byte, alpha);
  }

  const slashIdx = trimmed.indexOf("/");
  let rgbPart = trimmed;
  let alpha = 255;
  if (slashIdx !== -1) {
    if (trimmed.indexOf("/", slashIdx + 1) !== -1) return null;
    rgbPart = trimmed.slice(0, slashIdx).trim();
    const alphaPart = trimmed.slice(slashIdx + 1).trim();
    const parsedAlpha = parseAlphaChannel(alphaPart);
    if (parsedAlpha === null) return null;
    alpha = parsedAlpha;
  }

  const parts = rgbPart.split(/\s+/);
  if (parts.length !== 3) return null;
  const r = parseRgbChannel(parts[0]!);
  const g = parseRgbChannel(parts[1]!);
  const b = parseRgbChannel(parts[2]!);
  if (!r || !g || !b) return null;
  return formatRgbaHex(r.byte, g.byte, b.byte, alpha);
};

export const hasColorCandidate = (text: string): boolean =>
  text.length >= 4 && QUICK_TEXT_COLOR_RE.test(text);

export const scanLineColors = (
  text: string,
  astContext?: LineColorAstContext,
): readonly ColorMatch[] => {
  if (!hasColorCandidate(text)) return EMPTY_MATCHES;

  let matches: ColorMatch[] | null = null;
  CANDIDATE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = CANDIDATE_RE.exec(text)) !== null) {
    const token = m[0];
    const start = m.index;

    if (token[0] === "#") {
      const cssHex = normalizeHexLiteral(text, start, token.slice(1), astContext);
      if (cssHex !== null) {
        const end = start + token.length;
        matches ??= [];
        matches.push({ start, end, insertAt: insertionOffset(text, start, end), cssHex });
      }
      continue;
    }

    const prev = start > 0 ? text[start - 1]! : "";
    if (prev !== "" && RGB_PREV_FORBIDDEN_RE.test(prev)) continue;

    const openParen = start + token.length - 1;
    const limit = Math.min(text.length, openParen + 64);
    let closeParen = -1;
    for (let k = openParen + 1; k < limit; k++) {
      const ch = text[k]!;
      if (ch === ")") {
        closeParen = k;
        break;
      }
      if (ch === "(" || ch === "\n" || ch === "\r") {
        break;
      }
    }
    if (closeParen === -1) continue;

    const cssHex = parseRgbArgs(text.slice(openParen + 1, closeParen));
    if (cssHex !== null) {
      const end = closeParen + 1;
      matches ??= [];
      matches.push({ start, end, insertAt: insertionOffset(text, start, end), cssHex });
      CANDIDATE_RE.lastIndex = end;
    }
  }

  return matches ?? EMPTY_MATCHES;
};

/**
 * Escapes `text` into HTML while inserting `<span class="color-swatch" ...></span>`
 * before each hex or `rgb(a)` color literal in a single pass.
 *
 * Used for surfaces without server tree-sitter highlighting: plain-text files
 * (`.txt`, unknown extensions), placeholder rows before highlighting arrives,
 * and Markdown inline code, prose, and unhighlighted code fences.
 */
export const escapeHtmlWithSwatches = (
  text: string,
  escapeFn: (segment: string) => string = escapeHtml,
): string => {
  const matches = scanLineColors(text);
  if (matches.length === 0) return escapeFn(text);

  let out = "";
  let cursor = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    if (m.insertAt > cursor) {
      out += escapeFn(text.slice(cursor, m.insertAt));
      cursor = m.insertAt;
    }
    out += swatchSpanHtml(m.cssHex);
  }
  if (cursor < text.length) {
    out += escapeFn(text.slice(cursor));
  }
  return out;
};
