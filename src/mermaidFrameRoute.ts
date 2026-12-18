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
  // Held from the first request on, so requests arriving together share one read and build.
  let pending: Promise<{ html: string; csp: string } | null> | null = null;
  const build = async (): Promise<{ html: string; csp: string } | null> => {
    const script = await read().catch(() => null);
    return script === null ? null : await mermaidFrameDocument(script).catch(() => null);
  };
  return async () => {
    if (pending === null) {
      const attempt = build();
      pending = attempt;
      // Only a built document is kept; a missing or failed one is asked for again next time.
      void attempt.then((doc) => {
        if (doc === null && pending === attempt) pending = null;
      });
    }
    return await pending;
  };
};
