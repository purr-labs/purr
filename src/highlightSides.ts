// Syntax highlighting for diff sides (a rev and a path), one or many per
// request. A side resolves to its blob once: a PR rev is a commit (or its
// parent), so rev + path always names the same blob, and the resolution is
// kept. Resolution batches git per rev (`cat-file --batch-check` and
// `check-attr`), off the event loop, and reuses blob oids and generated
// attributes already computed for session shapes and diffs. The blob is read
// only when the highlight cache (keyed by blob oid) misses: a cache hit costs
// no git at all. A miss sizes the blob first, and one past the file view's
// limit (`MAX_BLOB_VIEW_BYTES`) is never read: it is answered unhighlighted.
import type {
  BlocksPayload,
  CodeBlock,
  DiffResponse,
  HighlightPayload,
  LineRun,
} from "@purr/api-types";
import { languageFor } from "@purr/highlight";
import { isOid } from "@purr/scope";

import { isFormattingLanguage } from "./highlight/formatting.ts";
import { isGeneratedFile } from "./generated.ts";
import {
  blobsAt,
  checkAttrGenerated,
  resolveRev,
  viewableBlobContent,
  viewableBlobContents,
} from "./git.ts";
import type { HighlightPriority } from "./highlightService.ts";
import type { HighlightFlowEngineQuery, HighlightFlowEngineResult } from "./symbols/flow.ts";
import type { ServerBlobOutline } from "./symbols/extract.ts";
import type { ScopeResolveQuery, ScopeResolveResult } from "./symbols/scopes.ts";
import { ABSENT_BLOB } from "./state.ts";
import { whitespaceSignificant } from "./whitespace.ts";
import { createCache, type DisposerScope } from "./cache.ts";

/** Resolutions kept (oldest out): a big PR's files at each of its revs. */
const MAX_RESOLVED = 20_000;

/** A binary blob has a NUL in its first 8000 bytes (git's own test). */
const BINARY_PROBE = 8000;

export class UnknownHighlightRevError extends Error {
  readonly rev: string;
  constructor(rev: string) {
    super(`unknown revision: ${rev}`);
    this.name = "UnknownHighlightRevError";
    this.rev = rev;
  }
}

export interface HighlightSide {
  rev: string;
  path: string;
}

export interface HighlightKnownRevs {
  head?: string;
  base?: string;
  has?: (oid: string) => boolean;
}

export interface HighlightRememberedSide {
  rev: string;
  path: string;
  oid?: string | null;
  generated?: boolean;
}

export interface HighlightShapeFile {
  path: string;
  oldPath?: string;
  status?: string;
  blob: string;
  generated: boolean;
}

export interface HighlightDiffFile {
  oldPath: string | null;
  path: string | null;
  oldBlob: string | null;
  newBlob: string | null;
  oldMode?: string | null;
  newMode?: string | null;
}

const isGitattributesPath = (path: string | undefined): boolean =>
  path === ".gitattributes" || (path !== undefined && path.endsWith("/.gitattributes"));

export interface HighlightSidesDeps {
  resolveRev: typeof resolveRev;
  blobsAt: typeof blobsAt;
  generatedAttrs: typeof checkAttrGenerated;
  /** A blob's text, or null when it is past the file view's size limit (never read). */
  blobContent: (oid: string, dir?: string) => Promise<string | null>;
  /** Many blobs' text in one read; a blob it leaves out is read with `blobContent`. */
  blobContents: (oids: readonly string[], dir?: string) => Promise<Map<string, string | null>>;
}

const defaultDeps: HighlightSidesDeps = {
  resolveRev: resolveRev,
  blobsAt: blobsAt,
  generatedAttrs: checkAttrGenerated,
  blobContent: viewableBlobContent,
  blobContents: viewableBlobContents,
};

const revKeyOf = (dir: string, rev: string): string => `${dir}\0${rev}`;
const keyOf = (dir: string, side: HighlightSide): string => `${dir}\0${side.rev}\0${side.path}`;

interface Resolved {
  oid?: string | null;
  generated?: boolean;
}

const isSideResolved = (path: string, entry: Resolved | undefined): boolean => {
  if (entry === undefined || entry.oid === undefined) return false;
  if (entry.oid === null) return true;
  if (languageFor(path) === null) return true;
  return entry.generated !== undefined;
};

const unlessBinary = (text: string | null): string | null =>
  text === null || text.slice(0, BINARY_PROBE).includes("\0") ? null : text;

export interface Highlighter {
  highlight: (
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    priority?: HighlightPriority,
  ) => Promise<string[] | null>;
  outline?: (
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    priority?: HighlightPriority,
  ) => Promise<ServerBlobOutline | null>;
  /** Whether `outline` would answer from memory, without reading the blob. */
  holdsOutline?: (blob: string, language: string) => boolean;
  blocks?: (
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    priority?: HighlightPriority,
  ) => Promise<CodeBlock[] | null>;
  resolve?: (
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    line: number,
    column: number,
    query?: ScopeResolveQuery,
    beforeLargeParse?: () => Promise<void>,
  ) => Promise<ScopeResolveResult | null>;
  flow?: (
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    query: HighlightFlowEngineQuery,
  ) => Promise<HighlightFlowEngineResult | null>;
  formatting?: (
    oldBlob: string,
    newBlob: string,
    language: string,
    runs: readonly LineRun[],
    loadOld: () => Promise<string | null>,
    loadNew: () => Promise<string | null>,
    priority?: HighlightPriority,
    onBackgroundComplete?: (runs: LineRun[]) => void,
  ) => Promise<LineRun[]>;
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
    knownRevs?: HighlightKnownRevs,
  ) => Promise<(HighlightPayload | null)[]>;
  /** Each side's symbol outline, in order; null for a side with no file, generated, binary, or unsupported language. */
  outline: (
    dir: string,
    sides: HighlightSide[],
    priority?: HighlightPriority,
    knownRevs?: HighlightKnownRevs,
  ) => Promise<(ServerBlobOutline | null)[]>;
  /**
   * `outline` for many sides at once: git reads the blobs together, and a side
   * whose outline is unavailable costs only itself.
   */
  outlineEach: (
    dir: string,
    sides: HighlightSide[],
    priority?: HighlightPriority,
    knownRevs?: HighlightKnownRevs,
  ) => Promise<PromiseSettledResult<ServerBlobOutline | null>[]>;
  /** Whether each side is a file at its rev, asked of git together. */
  present: (
    dir: string,
    sides: HighlightSide[],
    knownRevs?: HighlightKnownRevs,
  ) => Promise<boolean[]>;
  /** Each side's blocks, in order; null for a side with no file at its rev. */
  blocks: (
    dir: string,
    sides: HighlightSide[],
    priority?: HighlightPriority,
    knownRevs?: HighlightKnownRevs,
  ) => Promise<(BlocksPayload | null)[]>;
  /** Resolves the binding and member chain at `(line, column)` on `side`, at foreground priority (§3.1). */
  resolve: (
    dir: string,
    side: HighlightSide,
    line: number,
    column: number,
    knownRevs?: HighlightKnownRevs,
    query?: ScopeResolveQuery,
    beforeLargeParse?: () => Promise<void>,
  ) => Promise<ScopeResolveResult | null>;
  /** Runs intra-file flow slicing or AST call-site extraction on `side` at foreground priority. */
  flow: (
    dir: string,
    side: HighlightSide,
    query: HighlightFlowEngineQuery,
    knownRevs?: HighlightKnownRevs,
  ) => Promise<HighlightFlowEngineResult | null>;
  /** Formatting-only line runs among `runs` between `oldSide` and `newSide` (§6). */
  formatting: (
    dir: string,
    oldSide: HighlightSide,
    newSide: HighlightSide,
    runs: readonly LineRun[],
    priority?: HighlightPriority,
    knownRevs?: HighlightKnownRevs,
    onBackgroundComplete?: (runs: LineRun[]) => void,
  ) => Promise<LineRun[]>;
  /** Records blob oids and/or generated flags already computed for immutable revs. */
  remember: (dir: string, entries: readonly HighlightRememberedSide[]) => void;
  /** Records right-side blobs and generated flags (and left-side generated flags when .gitattributes is unchanged) from a span's file shape. */
  rememberSpan: (
    dir: string,
    leftRev: string,
    rightRev: string,
    files: readonly HighlightShapeFile[],
  ) => void;
  /** Records oldBlob and newBlob from diff responses at their left and right revisions. */
  rememberDiffs: (
    dir: string,
    diffs: readonly { revs: DiffResponse["revs"]; files: readonly HighlightDiffFile[] }[],
  ) => void;
} => {
  const scope = options.scope;
  const resolvedRevs = createCache<string, string>(
    {
      name: "highlight-revs-resolved",
      invalidation: {
        on: "never",
        why: "verified full commit oids in a clone are immutable",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: MAX_RESOLVED,
    },
    { scope },
    (k) => k,
  );
  const resolved = createCache<string, Resolved>(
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
  // Side resolution batches missing paths per rev into one `blobsAt` + `generatedAttrs`
  // pair, so one git flight populates many cache keys at once (unlike `createCache.get`,
  // which loads a single key). `inFlightSides` lets concurrent callers join a running
  // batch for any path it covers.
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight batched side resolutions by key
  const inFlightSides = new Map<string, Promise<void>>();

  const resolveRevFor = async (
    dir: string,
    raw: string,
    knownRevs?: HighlightKnownRevs,
  ): Promise<string> => {
    const target =
      knownRevs?.head && raw === "head"
        ? knownRevs.head
        : knownRevs?.base && raw === "base"
          ? knownRevs.base
          : raw;
    if (
      isOid(target) &&
      (target === knownRevs?.head || target === knownRevs?.base || knownRevs?.has?.(target))
    ) {
      return target;
    }
    const key = revKeyOf(dir, target);
    const answer = await resolvedRevs.get(key, async () => {
      const resolvedOid = await deps.resolveRev(target, dir);
      if (!resolvedOid) throw new UnknownHighlightRevError(raw);
      if (isOid(resolvedOid) && resolvedOid !== target) {
        const oidKey = revKeyOf(dir, resolvedOid);
        if (resolvedRevs.peek(oidKey) === undefined) {
          resolvedRevs.put(oidKey, { kind: "ok", value: resolvedOid });
        }
      }
      // A ref or other expression can move: its resolution shares this
      // active load but must not persist. Deleting the entry stops the
      // settled load from being kept; callers already waiting still get it.
      if (!isOid(target) || resolvedOid !== target) {
        resolvedRevs.delete(key);
      }
      return { kind: "ok", value: resolvedOid };
    });
    return answer.value;
  };

  const resolveRevs = async (
    dir: string,
    sides: HighlightSide[],
    knownRevs?: HighlightKnownRevs,
  ): Promise<HighlightSide[]> => {
    if (sides.length === 0) return [];
    const uniqueRevs = [...new Set(sides.map((s) => s.rev))];
    const resolvedByRev = new Map<string, string>();
    await Promise.all(
      uniqueRevs.map(async (rev) => {
        resolvedByRev.set(rev, await resolveRevFor(dir, rev, knownRevs));
      }),
    );
    return sides.map((side) => ({ rev: resolvedByRev.get(side.rev)!, path: side.path }));
  };

  const remember = (dir: string, entries: readonly HighlightRememberedSide[]): void => {
    for (const entry of entries) {
      if (!entry.rev || !entry.path) continue;
      if (isOid(entry.rev)) {
        const revKey = revKeyOf(dir, entry.rev);
        if (resolvedRevs.peek(revKey) === undefined) {
          resolvedRevs.put(revKey, { kind: "ok", value: entry.rev });
        }
      }
      const k = keyOf(dir, entry);
      const prev = resolved.peek(k)?.value;
      const nextOid =
        entry.oid !== undefined ? (entry.oid === ABSENT_BLOB ? null : entry.oid) : prev?.oid;
      const nextGenerated = entry.generated !== undefined ? entry.generated : prev?.generated;
      if (prev !== undefined && prev.oid === nextOid && prev.generated === nextGenerated) {
        continue;
      }
      resolved.put(k, {
        kind: "ok",
        value: { oid: nextOid, generated: nextGenerated },
      });
    }
  };

  const rememberSpan = (
    dir: string,
    leftRev: string,
    rightRev: string,
    files: readonly HighlightShapeFile[],
  ): void => {
    const entries: HighlightRememberedSide[] = [];
    const canShareGeneratedAtLeft =
      isOid(leftRev) &&
      !files.some((f) => isGitattributesPath(f.path) || isGitattributesPath(f.oldPath));
    for (const file of files) {
      entries.push({
        rev: rightRev,
        path: file.path,
        oid: file.blob === ABSENT_BLOB ? null : file.blob,
        generated: file.generated,
      });
      if (file.status === "added" && !file.oldPath && isOid(leftRev)) {
        entries.push({
          rev: leftRev,
          path: file.path,
          oid: null,
          generated: file.generated,
        });
      } else if (canShareGeneratedAtLeft && (!file.oldPath || file.oldPath === file.path)) {
        entries.push({
          rev: leftRev,
          path: file.path,
          generated: file.generated,
        });
      }
    }
    if (entries.length > 0) {
      remember(dir, entries);
    }
  };

  const rememberDiffs = (
    dir: string,
    diffs: readonly { revs: DiffResponse["revs"]; files: readonly HighlightDiffFile[] }[],
  ): void => {
    const entries: HighlightRememberedSide[] = [];
    for (const diff of diffs) {
      const { left, right } = diff.revs;
      for (const file of diff.files) {
        if (file.oldPath !== null && file.oldMode !== "160000") {
          entries.push({
            rev: left,
            path: file.oldPath,
            oid: file.oldBlob,
          });
        }
        if (file.path !== null && file.newMode !== "160000") {
          entries.push({
            rev: right,
            path: file.path,
            oid: file.newBlob,
          });
        }
      }
    }
    if (entries.length > 0) {
      remember(dir, entries);
    }
  };

  /**
   * `oid`'s text for the highlighter's `load`: null for a binary blob, or one
   * past the file view's size limit, whose content is never read.
   */
  const textOf = async (oid: string, dir: string): Promise<string | null> =>
    unlessBinary(await deps.blobContent(oid, dir));

  /**
   * `textOf` for blobs likely to be asked for together: the first one asked
   * for reads them all. One the batch lacks, or all when it fails, are read
   * alone, so a blob git cannot read fails by itself.
   */
  const textsOf = (
    oids: readonly string[],
    dir: string,
  ): ((oid: string) => Promise<string | null>) => {
    if (oids.length < 2) return (oid) => textOf(oid, dir);
    let batch: Promise<Map<string, string | null>> | undefined;
    return async (oid) => {
      batch ??= deps.blobContents(oids, dir).catch(() => new Map<string, string | null>());
      const text = (await batch).get(oid);
      return text === undefined ? textOf(oid, dir) : unlessBinary(text);
    };
  };

  const resolve = async (dir: string, sides: HighlightSide[]): Promise<void> => {
    const waitPromises: Promise<void>[] = [];
    const missingByRev = new Map<string, Set<string>>();
    for (const side of sides) {
      const k = keyOf(dir, side);
      if (isSideResolved(side.path, resolved.peek(k)?.value)) continue;
      const existingFlight = inFlightSides.get(k);
      if (existingFlight) {
        waitPromises.push(existingFlight);
        continue;
      }
      let paths = missingByRev.get(side.rev);
      if (!paths) {
        paths = new Set<string>();
        missingByRev.set(side.rev, paths);
      }
      paths.add(side.path);
    }
    for (const [rev, pathSet] of missingByRev) {
      const paths = [...pathSet];
      const needBlob: string[] = [];
      const needAttr: string[] = [];
      for (const path of paths) {
        const prev = resolved.peek(keyOf(dir, { rev, path }))?.value;
        if (prev?.oid === undefined) needBlob.push(path);
        if (prev?.generated === undefined && languageFor(path) !== null) needAttr.push(path);
      }
      const keys = paths.map((path) => keyOf(dir, { rev, path }));
      const batchPromise = (async () => {
        try {
          const [blobs, attrs] = await Promise.all([
            needBlob.length > 0
              ? deps.blobsAt(rev, needBlob, dir)
              : Promise.resolve<Record<string, string>>({}),
            needAttr.length > 0
              ? deps.generatedAttrs(rev, needAttr, dir)
              : Promise.resolve<Record<string, boolean | undefined>>({}),
          ]);
          for (const path of paths) {
            const k = keyOf(dir, { rev, path });
            const prev = resolved.peek(k)?.value;
            const rawOid = prev?.oid !== undefined ? prev.oid : blobs[path];
            const oid = rawOid === undefined || rawOid === ABSENT_BLOB ? null : rawOid;
            const generated =
              prev?.generated !== undefined ? prev.generated : isGeneratedFile(path, attrs[path]);
            resolved.put(k, {
              kind: "ok",
              value: { oid, generated },
            });
          }
        } finally {
          for (const k of keys) {
            inFlightSides.delete(k);
          }
        }
      })();
      for (const k of keys) {
        inFlightSides.set(k, batchPromise);
      }
      waitPromises.push(batchPromise);
    }
    if (waitPromises.length > 0) {
      await Promise.all(waitPromises);
    }
  };

  const outlineEach = async (
    dir: string,
    sides: HighlightSide[],
    priority: HighlightPriority = "foreground",
    knownRevs?: HighlightKnownRevs,
  ): Promise<PromiseSettledResult<ServerBlobOutline | null>[]> => {
    if (!service.outline) return sides.map(() => ({ status: "fulfilled", value: null }));
    const outlineFn = service.outline.bind(service);
    const resolvedSides = await resolveRevs(dir, sides, knownRevs);
    await resolve(dir, resolvedSides);
    const outlined = resolvedSides.map((side): { oid: string; language: string } | null => {
      const blob = resolved.peek(keyOf(dir, side))?.value;
      const language = languageFor(side.path);
      return blob?.oid && language && !blob.generated ? { oid: blob.oid, language } : null;
    });
    const unread = outlined.flatMap((side) =>
      side && !service.holdsOutline?.(side.oid, side.language) ? [side.oid] : [],
    );
    const load = textsOf(unread, dir);
    return Promise.allSettled(
      outlined.map(async (side) =>
        side ? outlineFn(side.oid, side.language, () => load(side.oid), priority) : null,
      ),
    );
  };

  return {
    remember,
    rememberSpan,
    rememberDiffs,
    highlight: async (dir, sides, priority = "foreground", knownRevs) => {
      const resolvedSides = await resolveRevs(dir, sides, knownRevs);
      await resolve(dir, resolvedSides);
      return Promise.all(
        resolvedSides.map(async (side): Promise<HighlightPayload | null> => {
          const blob = resolved.peek(keyOf(dir, side))?.value;
          const oid = blob?.oid;
          if (!oid) return null;
          const language = languageFor(side.path);
          if (!language || blob.generated) return { blob: oid, language, lines: null };
          const lines = await service.highlight(oid, language, () => textOf(oid, dir), priority);
          return { blob: oid, language, lines };
        }),
      );
    },
    present: async (dir, sides, knownRevs) => {
      const resolvedSides = await resolveRevs(dir, sides, knownRevs);
      await resolve(dir, resolvedSides);
      return resolvedSides.map((side) => Boolean(resolved.peek(keyOf(dir, side))?.value.oid));
    },
    outlineEach,
    outline: async (dir, sides, priority, knownRevs) =>
      (await outlineEach(dir, sides, priority, knownRevs)).map((settled) => {
        if (settled.status === "rejected") throw settled.reason;
        return settled.value;
      }),
    blocks: async (dir, sides, priority = "foreground", knownRevs) => {
      if (!service.blocks) return sides.map(() => null);
      const blocksFn = service.blocks.bind(service);
      const resolvedSides = await resolveRevs(dir, sides, knownRevs);
      await resolve(dir, resolvedSides);
      return Promise.all(
        resolvedSides.map(async (side): Promise<BlocksPayload | null> => {
          const blob = resolved.peek(keyOf(dir, side))?.value;
          const oid = blob?.oid;
          if (!oid) return null;
          const language = languageFor(side.path);
          if (!language || blob.generated) return { blob: oid, language, blocks: null };
          const blocks = await blocksFn(oid, language, () => textOf(oid, dir), priority);
          return { blob: oid, language, blocks };
        }),
      );
    },
    resolve: async (dir, side, line, column, knownRevs, query, beforeLargeParse) => {
      if (!service.resolve) return null;
      const resolveFn = service.resolve.bind(service);
      const [resolvedSide] = await resolveRevs(dir, [side], knownRevs);
      if (!resolvedSide) return null;
      await resolve(dir, [resolvedSide]);
      const blob = resolved.peek(keyOf(dir, resolvedSide))?.value;
      const oid = blob?.oid;
      if (!oid) return null;
      const language = languageFor(resolvedSide.path);
      if (!language || blob.generated) return null;
      return resolveFn(
        oid,
        language,
        () => textOf(oid, dir),
        line,
        column,
        query,
        beforeLargeParse,
      );
    },
    flow: async (dir, side, query, knownRevs) => {
      if (!service.flow) return null;
      const flowFn = service.flow.bind(service);
      const [resolvedSide] = await resolveRevs(dir, [side], knownRevs);
      if (!resolvedSide) return null;
      await resolve(dir, [resolvedSide]);
      const blob = resolved.peek(keyOf(dir, resolvedSide))?.value;
      const oid = blob?.oid;
      if (!oid) return null;
      const language = languageFor(resolvedSide.path);
      if (!language || blob.generated) return null;
      return flowFn(oid, language, () => textOf(oid, dir), query);
    },
    formatting: async (
      dir,
      oldSide,
      newSide,
      runs,
      priority = "background",
      knownRevs,
      onBackgroundComplete,
    ) => {
      if (!service.formatting || runs.length === 0) return [];
      if (whitespaceSignificant(oldSide.path) || whitespaceSignificant(newSide.path)) {
        return [];
      }
      const language = languageFor(newSide.path) ?? languageFor(oldSide.path);
      if (!language || !isFormattingLanguage(language)) return [];
      const formattingFn = service.formatting.bind(service);
      const resolvedSides = await resolveRevs(dir, [oldSide, newSide], knownRevs);
      await resolve(dir, resolvedSides);
      const resolvedOld = resolvedSides[0];
      const resolvedNew = resolvedSides[1];
      if (!resolvedOld || !resolvedNew) return [];
      const oldBlob = resolved.peek(keyOf(dir, resolvedOld))?.value;
      const newBlob = resolved.peek(keyOf(dir, resolvedNew))?.value;
      const oldOid = oldBlob?.oid;
      const newOid = newBlob?.oid;
      if (!oldOid || !newOid || oldBlob?.generated || newBlob?.generated) {
        return [];
      }
      return formattingFn(
        oldOid,
        newOid,
        language,
        runs,
        () => textOf(oldOid, dir),
        () => textOf(newOid, dir),
        priority,
        onBackgroundComplete,
      );
    },
  };
};
