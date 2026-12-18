/**
 * The messages between purr and its Mermaid render frame (`@purr/mermaid-frame`). Untrusted both
 * ways: each side reads only these exact shapes and drops anything else.
 *
 * Handshake: the frame posts `ready` to its parent window; the parent answers the first one with
 * `port`, transferring one end of a `MessageChannel`. Requests and replies then go over that port.
 */

export type FrameHelloType = "purr-mermaid-ready" | "purr-mermaid-port";

/** Mermaid's theme variables, as purr builds them: flat, primitive values only. */
export type FrameThemeVariables = Record<string, string | number | boolean>;

export interface FrameRequest {
  readonly type: "purr-mermaid-render";
  readonly id: number;
  readonly source: string;
  readonly themeVariables: FrameThemeVariables;
}

export type FrameReply =
  | { readonly type: "purr-mermaid-result"; readonly id: number; readonly svg: string }
  | { readonly type: "purr-mermaid-result"; readonly id: number; readonly error: string };

/** The longest error a reply carries: the frame cuts it to this before posting. */
export const MAX_FRAME_ERROR_CHARS = 500;

const isRecord = (data: unknown): data is Record<string, unknown> =>
  typeof data === "object" && data !== null && !Array.isArray(data);

const hasExactKeys = (data: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(data);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(data, key));
};

const isId = (value: unknown): value is number => Number.isSafeInteger(value);

const isThemeVariables = (value: unknown): value is FrameThemeVariables =>
  isRecord(value) &&
  Object.values(value).every(
    (v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
  );

/** Whether `data` is exactly the handshake message `type`. */
export const isFrameHello = (data: unknown, type: FrameHelloType): boolean =>
  isRecord(data) && hasExactKeys(data, ["type"]) && data.type === type;

export const parseFrameRequest = (data: unknown): FrameRequest | null => {
  if (!isRecord(data) || !hasExactKeys(data, ["type", "id", "source", "themeVariables"])) {
    return null;
  }
  const { type, id, source, themeVariables } = data;
  if (type !== "purr-mermaid-render" || !isId(id) || typeof source !== "string") return null;
  if (!isThemeVariables(themeVariables)) return null;
  return { type, id, source, themeVariables };
};

export const parseFrameReply = (data: unknown): FrameReply | null => {
  if (!isRecord(data) || data.type !== "purr-mermaid-result" || !isId(data.id)) return null;
  if (hasExactKeys(data, ["type", "id", "svg"]) && typeof data.svg === "string") {
    return { type: data.type, id: data.id, svg: data.svg };
  }
  if (
    hasExactKeys(data, ["type", "id", "error"]) &&
    typeof data.error === "string" &&
    data.error.length <= MAX_FRAME_ERROR_CHARS
  ) {
    return { type: data.type, id: data.id, error: data.error };
  }
  return null;
};
