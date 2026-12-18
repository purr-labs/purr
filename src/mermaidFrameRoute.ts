/**
 * `GET /api/mermaid-frame` (external images spec §6, rev 6): the Mermaid render frame's document,
 * built around the frame bundle (`web/dist/mermaid-frame/runtime.js`, from `build:web`).
 */

import { mermaidFrameDocument } from "@purr/mermaid-frame";

/**
 * The frame document, built from the script `read` answers: once, and kept. A missing script
 * (null) or a failed read or build answers null and is asked for again next time, so building the
 * web UI while purr runs is picked up.
 */
export const createMermaidFrameDocument = (
  read: () => Promise<string | null>,
): (() => Promise<{ html: string; csp: string } | null>) => {
  let built: Promise<{ html: string; csp: string }> | null = null;
  return async () => {
    if (built !== null) return await built;
    const script = await read().catch(() => null);
    if (script === null) return null;
    const attempt = mermaidFrameDocument(script);
    built = attempt;
    try {
      return await attempt;
    } catch {
      built = null;
      return null;
    }
  };
};
