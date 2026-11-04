// Syntax highlighting for diff sides (a rev and a path), one or many per
// request. A side resolves to its blob once: a PR rev is a commit (or its
// parent), so rev + path always names the same blob, and the resolution is
// kept. Resolution batches git per rev (`cat-file --batch-check` and
// `check-attr`), off the event loop. The blob is read only when the
// highlight cache (keyed by blob oid) misses: a cache hit costs no git at all.
// See docs/superpowers/specs/2026-09-25-diff-row-recycling-design.md §3.
import type { HighlightPayload } from "@purr/api-types";
import { languageFor } from "@purr/highlight";

import { isGeneratedFile } from "./generated.ts";
import { blobContent, blobsAt, checkAttrGenerated } from "./git.ts";
import type { HighlightPriority } from "./highlightService.ts";
import { ABSENT_BLOB } from "./state.ts";
import { createCache, type DisposerScope } from "./cache.ts";

/** Resolutions kept (oldest out): a big PR's files at each of its revs. */
const MAX_RESOLVED = 20_000;

/** A binary blob has a NUL in its first 8000 bytes (git's own test). */
const BINARY_PROBE = 8000;

export interface HighlightSide {
  rev: string;
  path: string;
}

export interface HighlightSidesDeps {
  blobsAt: typeof blobsAt;
  generatedAttrs: typeof checkAttrGenerated;
  blobContent: typeof blobContent;
}

const defaultDeps: HighlightSidesDeps = {
  blobsAt: blobsAt,
  generatedAttrs: checkAttrGenerated,
  blobContent: blobContent,
};

const keyOf = (dir: string, side: HighlightSide): string => `${dir}\0${side.rev}\0${side.path}`;

interface Resolved {
  oid: string;
  generated: boolean;
}

export interface Highlighter {
  highlight: (
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    priority?: HighlightPriority,
  ) => Promise<string[] | null>;
}

export interface HighlightSidesOptions {
  scope: DisposerScope;
}

export const createHighlightSides = (
  service: Highlighter,
  deps: HighlightSidesDeps = defaultDeps,
  options: HighlightSidesOptions,
): {
  /** Each side's highlighting, in order; null for a side with no file at its rev. */
  highlight: (
    dir: string,
    sides: HighlightSide[],
    priority?: HighlightPriority,
  ) => Promise<(HighlightPayload | null)[]>;
} => {
  const scope = options.scope;
  const resolved = createCache<string, Resolved | null>(
    {
      name: "highlight-sides-resolved",
      invalidation: {
        on: "never",
        why: "git blob oids and generated attributes at immutable revs",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: MAX_RESOLVED,
    },
    { scope },
    (k) => k,
  );

  const resolve = async (dir: string, sides: HighlightSide[]): Promise<void> => {
    const missing = new Map<string, Set<string>>();
    for (const side of sides) {
      if (resolved.peek(keyOf(dir, side)) !== undefined) continue;
      const paths = missing.get(side.rev) ?? new Set<string>();
      paths.add(side.path);
      missing.set(side.rev, paths);
    }
    await Promise.all(
      [...missing].map(async ([rev, pathSet]) => {
        const paths = [...pathSet];
        const [blobs, attrs] = await Promise.all([
          deps.blobsAt(rev, paths, dir),
          deps.generatedAttrs(rev, paths, dir),
        ]);
        for (const path of paths) {
          const oid = blobs[path];
          resolved.put(keyOf(dir, { rev, path }), {
            kind: "ok",
            value:
              oid === undefined || oid === ABSENT_BLOB
                ? null
                : { oid, generated: isGeneratedFile(path, attrs[path]) },
          });
        }
      }),
    );
  };

  return {
    highlight: async (dir, sides, priority = "foreground") => {
      await resolve(dir, sides);
      return Promise.all(
        sides.map(async (side): Promise<HighlightPayload | null> => {
          const blob = resolved.peek(keyOf(dir, side))?.value;
          if (!blob) return null;
          const language = languageFor(side.path);
          if (!language || blob.generated) return { blob: blob.oid, language, lines: null };
          const lines = await service.highlight(
            blob.oid,
            language,
            async () => {
              const text = await deps.blobContent(blob.oid, dir);
              return text.slice(0, BINARY_PROBE).includes("\0") ? null : text;
            },
            priority,
          );
          return { blob: blob.oid, language, lines };
        }),
      );
    },
  };
};
