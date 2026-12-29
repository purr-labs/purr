// Highlighting, symbols, definitions and value-flow traces of a change's files, and of any
// repository's at a revision (`RepoReadServices`): the same whoever hosts it.

import { changedSymbols, extractChangeBlocks } from "@purr/symbols";
import {
  DEFINITIONS_BLOCK_LINES,
  MAX_HIGHLIGHT_BULK_SIDES,
  MAX_HIGHLIGHT_SNIPPETS,
  MAX_HIGHLIGHT_SNIPPETS_CHARS,
  type DefinitionPayload,
  type DefinitionsPayload,
  type DiffResponse,
  type FileSymbolsPayload,
  type HighlightBulkPayload,
  type BlocksPayload,
  type HighlightPayload,
  type HighlightSnippetsBody,
  type HighlightSnippetsPayload,
  type LineRun,
  type RabbitHoleDirection,
  type RabbitHolePayload,
  type RabbitHoleReturnContext,
  type SearchResponse,
  type WhitespaceMode,
} from "@purr/api-types";
import { isPrRev } from "@purr/scope";
import type { DisposerScope } from "./cache.ts";
import type { NeutralHandlers, RequestScopes, RouteChange } from "./changeRoutes.ts";
import {
  findDefinitions,
  findDefinitionsInLines,
  type DefinitionLookupDeps,
  type DefinitionRequest,
  type DefinitionsRequest,
} from "./definition.ts";
import * as diffSearch from "./diffSearch.ts";
import { publishFormattingUpdated } from "./events.ts";
import * as git from "./git.ts";
import type { HighlightPriority, HighlightService } from "./highlightService.ts";
import {
  UnknownHighlightRevError,
  type createHighlightSides,
  type HighlightKnownRevs,
  type HighlightSide,
} from "./highlightSides.ts";
import * as marks from "./marks.ts";
import type { MoveService } from "./moveService.ts";
import type { ChangeRef } from "./providers/dispatch.ts";
import {
  createRabbitHoleFlowCache,
  traceRabbitHole,
  type RabbitHoleDeps,
  type RabbitHoleRequest,
} from "./rabbitHole.ts";
import * as review from "./review.ts";
import type { Session } from "./review.ts";
import {
  isRecord,
  isWhitespaceHidden,
  MAX_LINE_NUMBER,
  NotFound,
  optionalSide,
  prCommitRefsOf,
  requirePositiveInteger,
  requireRepoPath,
  requireString,
  resolveCommit,
  scopeFor,
} from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import {
  ensureScopeRevs,
  knownScopeRevs,
  resolvedScopesOf,
  type ResolvedScope,
} from "./scopeResolver.ts";
import * as store from "./state.ts";
import { toWireBlobOutline, type ServerBlobOutline } from "./symbols/extract.ts";

const asHighlightBulkSides = (body: unknown): { rev: string; path: string }[] => {
  if (!isRecord(body) || !Array.isArray(body.sides)) {
    throw new BadRequest("expected { sides: [{ rev, path }] }");
  }
  if (body.sides.length > MAX_HIGHLIGHT_BULK_SIDES) {
    throw new BadRequest(`at most ${MAX_HIGHLIGHT_BULK_SIDES} sides per request`);
  }
  return (body.sides as unknown[]).map((side) => {
    if (!isRecord(side)) throw new BadRequest("each side must be { rev, path }");
    return {
      rev: requireString(side.rev, "rev"),
      path: requireRepoPath(side.path, "path"),
    };
  });
};

const asHighlightSnippetsBody = (body: unknown): HighlightSnippetsBody => {
  if (!isRecord(body) || !Array.isArray(body.snippets)) {
    throw new BadRequest("expected { snippets: [{ language, text }] }");
  }
  if (body.snippets.length > MAX_HIGHLIGHT_SNIPPETS) {
    throw new BadRequest(`at most ${MAX_HIGHLIGHT_SNIPPETS} snippets per request`);
  }
  const snippets: { language: string; text: string }[] = [];
  let totalChars = 0;
  for (const item of body.snippets as unknown[]) {
    if (!isRecord(item)) throw new BadRequest("each snippet must be { language, text }");
    const language = requireString(item.language, "language");
    const text = requireString(item.text, "text");
    totalChars += text.length;
    if (totalChars > MAX_HIGHLIGHT_SNIPPETS_CHARS) {
      throw new BadRequest(`at most ${MAX_HIGHLIGHT_SNIPPETS_CHARS} characters per request`);
    }
    snippets.push({ language, text });
  }
  return { snippets };
};

/** A change's session, and the host a revision it does not know yet is resolved as. */
type SessionOnHost = Pick<RouteChange, "session" | "host">;

/** What the symbol routes read with: a process's own services, none of a host's. */
export interface ChangeSymbolsDeps {
  /** The moves cached for a file, which its changed symbols are matched by. */
  readonly moves: MoveService;
  /** Highlights text a request carries, which is no file of a clone. */
  readonly highlight: HighlightService;
  /** Highlights and parses files at a revision, over `highlight`: one, for the blobs it remembers. */
  readonly highlightSides: ReturnType<typeof createHighlightSides>;
  /**
   * The same over workers of its own, for what nobody has asked for yet: a job
   * under way cannot be put aside, and a large file's would hold up the diff a
   * reader opens meanwhile. What it parses is found on disk by `highlight`.
   */
  readonly aheadSides: ReturnType<typeof createHighlightSides>;
  /** Test hook: the outlines a definition or value-flow lookup reads, in place of the clone's. */
  readonly outlineFor?: DefinitionLookupDeps["outlineFor"];
  /** The scope the value-flow cache lives in. */
  readonly scope: DisposerScope;
}

/** How many definitions' files a block of lines has highlighted ahead of a peek. */
const MAX_WARMED_FILES = 20;

export const createChangeSymbols = ({
  moves: moveService,
  highlight: highlightService,
  highlightSides,
  aheadSides,
  outlineFor: explicitOutlineFor,
  scope,
}: ChangeSymbolsDeps) => {
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: shape results already seeded into highlightSides
  const seededHighlightShapes = new WeakSet<object>();

  const rememberSessionShapes = (session: Session): void => {
    const head = review.peekHeadShape(session);
    if (head && !seededHighlightShapes.has(head)) {
      seededHighlightShapes.add(head);
      highlightSides.rememberSpan(session.dir, session.base, session.head, head.files);
    }
    const commits = review.peekCommitShapes(session);
    if (commits && !seededHighlightShapes.has(commits)) {
      seededHighlightShapes.add(commits);
      for (const shape of commits) {
        highlightSides.rememberSpan(session.dir, shape.left, shape.oid, shape.files);
      }
    }
  };

  const rememberDiffResponses = (
    dir: string,
    diffs: readonly DiffResponse[],
    session?: Session,
  ): void => {
    if (session) rememberSessionShapes(session);
    highlightSides.rememberDiffs(dir, diffs);
  };

  const knownHighlightRevs = (
    change: SessionOnHost | undefined,
  ): HighlightKnownRevs | undefined => {
    if (!change) return undefined;
    const { session, host } = change;
    let scopeRevs: Set<string> | undefined;
    let resolvedScopes: ResolvedScope[] | undefined;
    return {
      head: session.head,
      base: session.base,
      has: (oid: string): boolean => {
        if (session.pr.commits.some((commit) => commit.oid === oid)) return true;
        scopeRevs ??= knownScopeRevs(session, host.scopeDeps(session));
        if (scopeRevs.has(oid)) return true;
        resolvedScopes ??= resolvedScopesOf(session, host.scopeDeps(session));
        return resolvedScopes.some((r) => r.left === oid || r.right === oid);
      },
    };
  };

  /** The one side a request names, as `read` answers for it. */
  const readOneSide = async <T>(
    url: URL,
    change: SessionOnHost | undefined,
    read: (side: HighlightSide, knownRevs?: HighlightKnownRevs) => Promise<(T | null)[]>,
  ): Promise<T> => {
    const path = requireRepoPath(url.searchParams.get("path"));
    const rev = requireString(url.searchParams.get("rev"), "rev");
    if (change) {
      const { session, host } = change;
      await ensureScopeRevs(session, [rev], host.scopeDeps(session));
      rememberSessionShapes(session);
    }
    let side: T | null | undefined;
    try {
      [side] = await read({ rev, path }, knownHighlightRevs(change));
    } catch (error) {
      if (error instanceof UnknownHighlightRevError) throw new BadRequest(error.message);
      throw error;
    }
    if (!side) throw new NotFound(`file not found: ${path} at ${rev}`);
    return side;
  };

  const highlightOneSide = (
    dir: string,
    url: URL,
    change?: SessionOnHost,
  ): Promise<HighlightPayload> => {
    const priority: HighlightPriority =
      url.searchParams.get("priority") === "background" ? "background" : "foreground";
    return readOneSide(url, change, (side, knownRevs) =>
      highlightSides.highlight(dir, [side], priority, knownRevs),
    );
  };

  /** Blocks wait for highlighting, so they are always read in the background. */
  const blocksOneSide = (dir: string, url: URL, change?: SessionOnHost): Promise<BlocksPayload> =>
    readOneSide(url, change, (side, knownRevs) =>
      highlightSides.blocks(dir, [side], "background", knownRevs),
    );

  const highlightBulkSides = async (
    dir: string,
    body: unknown,
    change?: SessionOnHost,
  ): Promise<HighlightBulkPayload> => {
    const rawSides = asHighlightBulkSides(body);
    if (change) {
      const { session, host } = change;
      await ensureScopeRevs(
        session,
        rawSides.map((s) => s.rev),
        host.scopeDeps(session),
      );
      rememberSessionShapes(session);
    }
    try {
      return {
        sides: await highlightSides.highlight(
          dir,
          rawSides,
          "background",
          knownHighlightRevs(change),
        ),
      };
    } catch (error) {
      if (error instanceof UnknownHighlightRevError) throw new BadRequest(error.message);
      throw error;
    }
  };

  const highlightSnippetsRoute = async (
    body: unknown,
    signal?: AbortSignal,
  ): Promise<HighlightSnippetsPayload> => {
    const { snippets } = asHighlightSnippetsBody(body);
    return { snippets: await highlightService.highlightSnippets(snippets, signal) };
  };

  // Symbol outlines for definition lookup come from the same validated blob
  // pipeline as the symbols route: `createHighlightSides.outline` resolves the
  // rev/path pair against the session's known revs and delegates to
  // `HighlightService.outline`, whose transient failures reject with
  // `OutlineUnavailableError` (definition lookup treats that as unavailable).
  // `change` (when a PR's) names the revs its session already knows; without one, the
  // repo resolves any rev.
  const outlineForIn =
    (
      dir: string,
      change: SessionOnHost | undefined,
      sides = highlightSides,
    ): DefinitionLookupDeps["outlineFor"] =>
    async (commit, path, priority = "background") => {
      const [outline] = await sides.outline(
        dir,
        [{ rev: commit, path }],
        priority,
        knownHighlightRevs(change),
      );
      return outline ?? null;
    };

  const outlinesForIn =
    (
      dir: string,
      change: SessionOnHost | undefined,
      sides = highlightSides,
    ): NonNullable<DefinitionLookupDeps["outlinesFor"]> =>
    (commit, paths, priority) =>
      sides.outlineEach(
        dir,
        paths.map((path) => ({ rev: commit, path })),
        priority,
        knownHighlightRevs(change),
      );

  const filesExistIn =
    (
      dir: string,
      change: SessionOnHost | undefined,
      sides = highlightSides,
    ): NonNullable<DefinitionLookupDeps["filesExist"]> =>
    (commit, paths) =>
      sides.present(
        dir,
        paths.map((path) => ({ rev: commit, path })),
        knownHighlightRevs(change),
      );

  /** The validated `path`, `line` and `column` a definition request names. */
  const definitionPositionOf = (url: URL): { path: string; line: number; column: number } => {
    const path = requireRepoPath(url.searchParams.get("path"));
    const lineRaw = url.searchParams.get("line");
    const colRaw = url.searchParams.get("column");
    if (lineRaw === null || lineRaw.trim() === "") throw new BadRequest("line is required");
    if (colRaw === null || colRaw.trim() === "") throw new BadRequest("column is required");
    const line = requirePositiveInteger(Number(lineRaw), "line");
    if (line > MAX_LINE_NUMBER) throw new BadRequest(`line must be ${MAX_LINE_NUMBER} or less`);
    const column = Number(colRaw);
    if (!Number.isInteger(column) || column < 0 || column > MAX_LINE_NUMBER) {
      throw new BadRequest("column must be a non-negative integer");
    }
    return { path, line, column };
  };

  /** The validated `path` and lines a definitions request names. */
  const definitionLinesOf = (
    url: URL,
  ): Pick<DefinitionsRequest, "path" | "from" | "to" | "shownFor"> => {
    const path = requireRepoPath(url.searchParams.get("path"));
    const lineOf = (name: string): number => {
      const line = requirePositiveInteger(Number(url.searchParams.get(name) ?? ""), name);
      if (line > MAX_LINE_NUMBER) {
        throw new BadRequest(`${name} must be ${MAX_LINE_NUMBER} or less`);
      }
      return line;
    };
    const from = lineOf("from");
    const to = lineOf("to");
    if (to < from || to - from >= DEFINITIONS_BLOCK_LINES) {
      throw new BadRequest(`from and to must name 1 to ${DEFINITIONS_BLOCK_LINES} lines`);
    }
    const shownFor = Number(url.searchParams.get("shownFor") ?? 0);
    if (!Number.isInteger(shownFor) || shownFor < 0) {
      throw new BadRequest("shownFor must be a whole number of milliseconds");
    }
    return { path, from, to, shownFor };
  };

  const rabbitHoleFlowCache = createRabbitHoleFlowCache(scope);

  const parseReturnContextObject = (parsed: unknown, label: string): RabbitHoleReturnContext => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new BadRequest(`${label} must be an object`);
    }
    const rawPath = "path" in parsed ? parsed.path : undefined;
    const rawLine = "line" in parsed ? parsed.line : undefined;
    const rawCol = "column" in parsed ? parsed.column : undefined;
    const rawCallee = "calleeName" in parsed ? parsed.calleeName : undefined;
    const rawOuter = "outerSymbol" in parsed ? parsed.outerSymbol : undefined;
    if (rawOuter !== undefined && typeof rawOuter !== "string") {
      throw new BadRequest(`${label}.outerSymbol must be a string`);
    }
    const retPath = requireRepoPath(typeof rawPath === "string" ? rawPath : null);
    const retLine = typeof rawLine === "number" ? rawLine : Number.NaN;
    const retCol = typeof rawCol === "number" ? rawCol : Number.NaN;
    const retCallee = typeof rawCallee === "string" ? rawCallee.trim() : "";
    const retOuter = typeof rawOuter === "string" ? rawOuter.trim() : undefined;
    if (
      !Number.isInteger(retLine) ||
      retLine < 1 ||
      retLine > MAX_LINE_NUMBER ||
      !Number.isInteger(retCol) ||
      retCol < 0 ||
      !retCallee
    ) {
      throw new BadRequest(`${label} has invalid line, column, or calleeName`);
    }
    const callLine = "callLine" in parsed ? parsed.callLine : undefined;
    const callColumn = "callColumn" in parsed ? parsed.callColumn : undefined;
    if (
      (callLine !== undefined || callColumn !== undefined) &&
      (typeof callLine !== "number" ||
        !Number.isInteger(callLine) ||
        callLine < 1 ||
        callLine > MAX_LINE_NUMBER ||
        typeof callColumn !== "number" ||
        !Number.isInteger(callColumn) ||
        callColumn < 0)
    ) {
      throw new BadRequest(`${label} has invalid callLine or callColumn`);
    }
    return {
      path: retPath,
      line: retLine,
      column: retCol,
      calleeName: retCallee,
      ...(typeof callLine === "number" && typeof callColumn === "number"
        ? { callLine, callColumn }
        : {}),
      ...(retOuter && retOuter.length > 0 ? { outerSymbol: retOuter } : {}),
    };
  };

  const rabbitHoleParamsOf = (
    url: URL,
  ): {
    path: string;
    line: number;
    column: number;
    direction: RabbitHoleDirection;
    onlyDirection?: boolean;
    paramIndex?: number;
    memberName?: string;
    elementCarrier?: boolean;
    transferLabel?: string;
    returnTo?: RabbitHoleReturnContext;
    returnStack?: RabbitHoleReturnContext[];
    includeBelow?: boolean;
    maxCallsiteFiles?: number;
    maxCandidates?: number;
    deepBelow?: boolean;
  } => {
    const position = definitionPositionOf(url);
    const rawDir = url.searchParams.get("direction");
    let direction: RabbitHoleDirection = "down";
    if (rawDir !== null && rawDir.trim() !== "") {
      if (rawDir !== "down" && rawDir !== "up") {
        throw new BadRequest("direction must be down or up");
      }
      direction = rawDir;
    }
    const rawParamIndex = url.searchParams.get("paramIndex");
    let paramIndex: number | undefined;
    if (rawParamIndex !== null && rawParamIndex.trim() !== "") {
      const parsed = Number(rawParamIndex);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_LINE_NUMBER) {
        throw new BadRequest("paramIndex must be a non-negative integer");
      }
      paramIndex = parsed;
    }
    const rawMemberName = url.searchParams.get("memberName")?.trim();
    const memberName = rawMemberName && rawMemberName.length > 0 ? rawMemberName : undefined;
    const rawElementCarrier = url.searchParams.get("elementCarrier");
    const elementCarrier =
      rawElementCarrier === "1" || rawElementCarrier === "true" ? true : undefined;
    const rawTransferLabel = url.searchParams.get("transferLabel")?.trim();
    const transferLabel =
      rawTransferLabel && rawTransferLabel.length > 0 ? rawTransferLabel : undefined;

    let returnTo: RabbitHoleReturnContext | undefined;
    const rawReturnToJson = url.searchParams.get("returnTo");
    if (rawReturnToJson !== null && rawReturnToJson.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawReturnToJson);
      } catch {
        throw new BadRequest("returnTo must be valid JSON");
      }
      returnTo = parseReturnContextObject(parsed, "returnTo");
    }

    let returnStack: RabbitHoleReturnContext[] | undefined;
    const rawReturnStackJson = url.searchParams.get("returnStack");
    if (rawReturnStackJson !== null && rawReturnStackJson.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawReturnStackJson);
      } catch {
        throw new BadRequest("returnStack must be valid JSON");
      }
      if (!Array.isArray(parsed)) {
        throw new BadRequest("returnStack must be an array");
      }
      if (parsed.length > 16) {
        throw new BadRequest("returnStack must have at most 16 items");
      }
      if (parsed.length > 0) {
        returnStack = parsed.map((item, idx) =>
          parseReturnContextObject(item, `returnStack[${idx}]`),
        );
      }
    }

    const rawMaxCallsiteFiles = url.searchParams.get("maxCallsiteFiles");
    let maxCallsiteFiles: number | undefined;
    if (rawMaxCallsiteFiles !== null && rawMaxCallsiteFiles.trim() !== "") {
      const parsed = Number(rawMaxCallsiteFiles);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 256) {
        throw new BadRequest("maxCallsiteFiles must be an integer between 1 and 256");
      }
      maxCallsiteFiles = parsed;
    }

    const rawMaxCandidates = url.searchParams.get("maxCandidates");
    let maxCandidates: number | undefined;
    if (rawMaxCandidates !== null && rawMaxCandidates.trim() !== "") {
      const parsed = Number(rawMaxCandidates);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 48) {
        throw new BadRequest("maxCandidates must be an integer between 1 and 48");
      }
      maxCandidates = parsed;
    }

    const rawIncludeBelow = url.searchParams.get("includeBelow");
    const includeBelow = rawIncludeBelow === "0" || rawIncludeBelow === "false" ? false : undefined;

    const rawDeepBelow = url.searchParams.get("deepBelow");
    const deepBelow = rawDeepBelow === "1" || rawDeepBelow === "true" ? true : undefined;

    return {
      ...position,
      direction,
      onlyDirection: url.searchParams.has("direction"),
      ...(paramIndex !== undefined ? { paramIndex } : {}),
      ...(memberName !== undefined ? { memberName } : {}),
      ...(elementCarrier ? { elementCarrier: true } : {}),
      ...(transferLabel !== undefined ? { transferLabel } : {}),
      ...(returnTo !== undefined ? { returnTo } : {}),
      ...(returnStack !== undefined ? { returnStack } : {}),
      ...(includeBelow !== undefined ? { includeBelow } : {}),
      ...(maxCallsiteFiles !== undefined ? { maxCallsiteFiles } : {}),
      ...(maxCandidates !== undefined ? { maxCandidates } : {}),
      ...(deepBelow ? { deepBelow: true } : {}),
    };
  };

  const runRabbitHoleLookup = (
    dir: string,
    change: SessionOnHost | undefined,
    request: RabbitHoleRequest,
    scopeDiffFiles?: RabbitHoleDeps["scopeDiffFiles"],
  ): Promise<RabbitHolePayload> =>
    traceRabbitHole(request, {
      fileText: async (commit, filePath) => {
        const blob = await git.fileBlobAt(commit, filePath, dir);
        if (!blob || blob.tooLarge || blob.binary) return null;
        return blob.content;
      },
      filesExist: filesExistIn(dir, change),
      fileBlobOid: async (commit, filePath) => {
        const oid = await git.blobAt(commit, filePath, dir);
        return oid === store.ABSENT_BLOB ? null : oid;
      },
      outlineFor: explicitOutlineFor ?? outlineForIn(dir, change),
      resolveFor: (commit, filePath, l, c, query) =>
        highlightSides.resolve(
          dir,
          { rev: commit, path: filePath },
          l,
          c,
          knownHighlightRevs(change),
          query,
        ),
      flowFor: (commit, filePath, query) =>
        highlightSides.flow(
          dir,
          { rev: commit, path: filePath },
          query,
          knownHighlightRevs(change),
        ),
      grepFiles: (commit, name, sig) =>
        diffSearch.grepFilesWithWord(name, {
          rev: commit,
          dir,
          ...(sig ? { signal: sig } : {}),
        }),
      flowCache: rabbitHoleFlowCache,
      ...(scopeDiffFiles ? { scopeDiffFiles } : {}),
    });

  const rabbitHoleRoute = async (
    change: SessionOnHost,
    url: URL,
    scopes: RequestScopes,
    signal?: AbortSignal,
  ): Promise<RabbitHolePayload> => {
    const { session, host } = change;
    const params = rabbitHoleParamsOf(url);
    const rawRev = url.searchParams.get("rev");
    const rawSide = optionalSide(url.searchParams.get("side") ?? undefined, "side");
    const resolvedScopeValue = scopeFor(session, scopes, "query.scope");

    let resolvedRev: string;
    let isLeft = rawSide === "LEFT";
    let isHistoricOutsidePr = false;
    if (!rawRev || rawRev === "head") {
      const targetRev = isLeft ? resolvedScopeValue.left : resolvedScopeValue.right;
      resolvedRev = (await git.resolveRev(targetRev, session.dir)) ?? targetRev;
    } else if (rawRev === "base") {
      isLeft = true;
      resolvedRev =
        (await git.resolveRev(resolvedScopeValue.left, session.dir)) ?? resolvedScopeValue.left;
    } else {
      await ensureScopeRevs(session, [rawRev], host.scopeDeps(session));
      const prCommits = await prCommitRefsOf(session);
      if (
        isPrRev(
          { base: session.base, head: session.head, commits: prCommits },
          rawRev,
          knownScopeRevs(session),
        )
      ) {
        resolvedRev = (await git.resolveRev(rawRev, session.dir)) ?? rawRev;
      } else {
        const historicCommit = await resolveCommit(session.dir, rawRev);
        if (!historicCommit) throw new BadRequest("rev must be a commit of this pull request");
        resolvedRev = historicCommit;
        isHistoricOutsidePr = true;
      }
      if (
        rawSide === undefined &&
        (rawRev === session.base || rawRev === resolvedScopeValue.left || rawRev.endsWith("^"))
      ) {
        isLeft = true;
      }
    }

    return runRabbitHoleLookup(
      session.dir,
      isHistoricOutsidePr ? undefined : change,
      { commit: resolvedRev, ...params, isLeft, ...(signal ? { signal } : {}) },
      isHistoricOutsidePr
        ? undefined
        : async () => {
            const load = await marks.scopeDiffLoad(
              session,
              { base: resolvedScopeValue.left, head: resolvedScopeValue.right },
              "shown",
            );
            return load.files;
          },
    );
  };

  /**
   * Where definitions are looked up. The PR and repo routes differ only in
   * which revs `change` knows and which diff `scopeDiffFiles` ranks candidates
   * against (none: every candidate is `prStatus: "none"`).
   */
  interface DefinitionSource {
    readonly dir: string;
    readonly change?: SessionOnHost;
    readonly commit: string;
    readonly isLeft: boolean;
    readonly scopeDiffFiles?: DefinitionLookupDeps["scopeDiffFiles"];
  }

  const definitionDeps = (
    { dir, change, scopeDiffFiles }: DefinitionSource,
    sides = highlightSides,
  ): DefinitionLookupDeps => ({
    fileText: async (commit, filePath) => {
      const blob = await git.fileBlobAt(commit, filePath, dir);
      if (!blob || blob.tooLarge || blob.binary) return null;
      return blob.content;
    },
    filesExist: filesExistIn(dir, change, sides),
    ...(explicitOutlineFor
      ? { outlineFor: explicitOutlineFor }
      : {
          outlineFor: outlineForIn(dir, change, sides),
          outlinesFor: outlinesForIn(dir, change, sides),
        }),
    resolveFor: (commit, filePath, l, c, query, beforeLargeParse) =>
      sides.resolve(
        dir,
        { rev: commit, path: filePath },
        l,
        c,
        knownHighlightRevs(change),
        query,
        beforeLargeParse,
      ),
    grepFiles: (commit, name, sig) =>
      diffSearch.grepFilesWithWord(name, {
        rev: commit,
        dir,
        ...(sig ? { signal: sig } : {}),
      }),
    ...(scopeDiffFiles ? { scopeDiffFiles } : {}),
  });

  const runDefinitionLookup = (
    source: DefinitionSource,
    position: Pick<DefinitionRequest, "path" | "line" | "column">,
    signal?: AbortSignal,
  ): Promise<DefinitionPayload> =>
    findDefinitions(
      {
        commit: source.commit,
        ...position,
        isLeft: source.isLeft,
        ...(signal ? { signal } : {}),
      },
      definitionDeps(source),
    );

  const runDefinitionsLookup = async (
    source: DefinitionSource,
    lines: Pick<DefinitionsRequest, "path" | "from" | "to" | "shownFor">,
    signal?: AbortSignal,
  ): Promise<DefinitionsPayload> => {
    const { dir, change, commit, isLeft } = source;
    const payload = await findDefinitionsInLines(
      { commit, ...lines, isLeft, ...(signal ? { signal } : {}) },
      definitionDeps(source, aheadSides),
    );
    // A peek shows its definition's file in colour: have it ready too.
    const files = new Set(
      payload.answers.flatMap(({ definition }) => definition.candidates.map(({ path }) => path)),
    );
    files.delete(lines.path);
    if (files.size > 0) {
      void aheadSides
        .highlight(
          dir,
          [...files].slice(0, MAX_WARMED_FILES).map((path) => ({ rev: commit, path })),
          "background",
          knownHighlightRevs(change),
        )
        .catch(() => undefined);
    }
    return payload;
  };

  /** The side of the PR a definition request reads: its `rev`, `side` and `scope`. */
  const definitionSourceOf = async (
    change: SessionOnHost,
    url: URL,
    scopes: RequestScopes,
  ): Promise<DefinitionSource> => {
    const { session, host } = change;
    const rawRev = url.searchParams.get("rev");
    const rawSide = optionalSide(url.searchParams.get("side") ?? undefined, "side");
    const resolvedScopeValue = scopeFor(session, scopes, "query.scope");

    let resolvedRev: string;
    let isLeft = rawSide === "LEFT";
    let isHistoricOutsidePr = false;
    if (!rawRev || rawRev === "head") {
      const targetRev = isLeft ? resolvedScopeValue.left : resolvedScopeValue.right;
      resolvedRev = (await git.resolveRev(targetRev, session.dir)) ?? targetRev;
    } else if (rawRev === "base") {
      isLeft = true;
      resolvedRev =
        (await git.resolveRev(resolvedScopeValue.left, session.dir)) ?? resolvedScopeValue.left;
    } else {
      await ensureScopeRevs(session, [rawRev], host.scopeDeps(session));
      const prCommits = await prCommitRefsOf(session);
      if (
        isPrRev(
          { base: session.base, head: session.head, commits: prCommits },
          rawRev,
          knownScopeRevs(session),
        )
      ) {
        resolvedRev = (await git.resolveRev(rawRev, session.dir)) ?? rawRev;
      } else {
        // A pinned blob panel inside a PR can inspect an older blame commit in
        // `session.dir` (same as `GET blob` and `GET highlight`); reject any
        // rev that is not a real commit in the clone.
        const historicCommit = await resolveCommit(session.dir, rawRev);
        if (!historicCommit) throw new BadRequest("rev must be a commit of this pull request");
        resolvedRev = historicCommit;
        isHistoricOutsidePr = true;
      }
      if (
        rawSide === undefined &&
        (rawRev === session.base || rawRev === resolvedScopeValue.left || rawRev.endsWith("^"))
      ) {
        isLeft = true;
      }
    }

    if (isHistoricOutsidePr) return { dir: session.dir, commit: resolvedRev, isLeft };
    return {
      dir: session.dir,
      change,
      commit: resolvedRev,
      isLeft,
      scopeDiffFiles: async () => {
        const load = await marks.scopeDiffLoad(
          session,
          { base: resolvedScopeValue.left, head: resolvedScopeValue.right },
          "shown",
        );
        if (marks.scopeDiffFailed(load)) throw new Error("git diff failed");
        return load.files;
      },
    };
  };

  /** Seeds the highlight cache with the blob oids a search answered with. */
  const rememberSearchBlobs = (dir: string, response: SearchResponse): void => {
    highlightSides.remember(
      dir,
      response.results.flatMap((r) => {
        if (!r.blob) return [];
        const isLeft = r.kind === "del" || r.side === "LEFT";
        return [
          {
            rev: isLeft ? response.revs.left : response.revs.right,
            path: isLeft ? (r.oldPath ?? r.path) : r.path,
            oid: r.blob,
          },
        ];
      }),
    );
  };

  const buildFileSymbolsPayload = async (
    dir: string,
    {
      change,
      leftRev,
      rightRev,
      diffFile,
      path,
      whitespaceMode = "shown",
      knownRevs,
      onFormattingComplete,
    }: {
      /** Whose cached moves are read. */
      change: ChangeRef;
      leftRev: string;
      rightRev: string;
      diffFile:
        | {
            oldPath: string | null;
            path: string | null;
            status: DiffResponse["files"][number]["status"];
            binary: boolean;
            hunks: DiffResponse["files"][number]["hunks"];
            oldBlob?: string | null;
            newBlob?: string | null;
            blob?: string | null;
          }
        | undefined;
      path: string;
      whitespaceMode?: WhitespaceMode;
      knownRevs?: ReturnType<typeof knownHighlightRevs>;
      onFormattingComplete?: (runs: LineRun[]) => void;
    },
  ): Promise<FileSymbolsPayload> => {
    const oldPath = diffFile ? (diffFile.oldPath ?? diffFile.path ?? path) : path;
    const newPath = diffFile ? (diffFile.path ?? diffFile.oldPath ?? path) : path;
    const runs: LineRun[] =
      diffFile && !diffFile.binary && diffFile.hunks.length > 0
        ? extractChangeBlocks(diffFile.hunks)
        : [];

    const warmSides: { rev: string; path: string }[] = [];
    if (diffFile?.status !== "added" && oldPath && leftRev) {
      warmSides.push({ rev: leftRev, path: oldPath });
    }
    if (diffFile?.status !== "removed" && newPath && rightRev) {
      warmSides.push({ rev: rightRev, path: newPath });
    }
    if (warmSides.length > 0) {
      void highlightSides.highlight(dir, warmSides, "foreground", knownRevs).catch(() => undefined);
    }

    const sideOutline = (rev: string, sidePath: string): Promise<ServerBlobOutline | null> =>
      rev
        ? highlightSides
            .outline(dir, [{ rev, path: sidePath }], "background", knownRevs)
            .then(([out]) => out ?? null)
            .catch(() => null)
        : Promise.resolve(null);
    const [oldOutline, newOutline, formattingOnlyRuns, movesRes] = await Promise.all([
      sideOutline(leftRev, oldPath),
      sideOutline(rightRev, newPath),
      leftRev && rightRev
        ? highlightSides
            .formatting(
              dir,
              { rev: leftRev, path: oldPath },
              { rev: rightRev, path: newPath },
              runs,
              onFormattingComplete ? "background" : "foreground",
              knownRevs,
              onFormattingComplete,
            )
            .catch(() => [])
        : Promise.resolve<LineRun[]>([]),
      leftRev && rightRev
        ? moveService.peek(
            {
              repoDir: dir,
              baseRev: leftRev,
              headRev: rightRev,
              whitespaceMode,
              prRef: change,
            },
            { allowIncomplete: true },
          )
        : Promise.resolve(null),
    ]);
    const rows = diffFile ? diffFile.hunks.flatMap((h) => h.lines) : [];
    const changed =
      oldOutline === null && newOutline === null
        ? []
        : changedSymbols(oldOutline, newOutline, rows, {
            moves: movesRes?.moves,
            oldPath: diffFile ? diffFile.oldPath : oldPath,
            newPath: diffFile ? diffFile.path : newPath,
            formattingOnlyRuns,
          });
    const oldBlob =
      diffFile?.oldBlob && diffFile.oldBlob !== store.ABSENT_BLOB
        ? diffFile.oldBlob
        : (oldOutline?.blob ?? null);
    const newBlob =
      diffFile?.newBlob && diffFile.newBlob !== store.ABSENT_BLOB
        ? diffFile.newBlob
        : diffFile?.blob && diffFile.blob !== store.ABSENT_BLOB
          ? diffFile.blob
          : (newOutline?.blob ?? null);
    return {
      oldBlob,
      newBlob,
      oldOutline: toWireBlobOutline(oldOutline),
      newOutline: toWireBlobOutline(newOutline),
      changed,
      formattingOnlyRuns,
    };
  };

  /**
   * The revision of the clone a repository's definition request reads, outside
   * a PR. `diffOid` (with `parent`, as the commit routes take it) ranks
   * candidates against that commit's diff.
   */
  const repoDefinitionSourceOf = async (dir: string, url: URL): Promise<DefinitionSource> => {
    const rev = requireString(url.searchParams.get("rev"), "rev");
    const side = optionalSide(url.searchParams.get("side") ?? undefined, "side");
    // A commit, not any object: the lookup greps and reads files there.
    const commit = await resolveCommit(dir, rev);
    if (!commit) throw new BadRequest(`unknown revision: ${rev}`);
    const isLeft = side === "LEFT" || (side === undefined && rev.endsWith("^"));
    const diffOid = url.searchParams.get("diffOid");
    if (!diffOid) return { dir, commit, isLeft };
    const diffCommit = await resolveCommit(dir, diffOid);
    if (!diffCommit) throw new BadRequest(`unknown commit: ${diffOid}`);
    // Validated now: a bad parent is the request's 400, not a lookup failure.
    const { parent } = await review.commitParentFor(
      dir,
      diffCommit,
      url.searchParams.get("parent"),
    );
    return {
      dir,
      commit,
      isLeft,
      scopeDiffFiles: async () =>
        (await review.commitDiffFor(dir, diffCommit, { ignoreWhitespace: false, parent })).files,
    };
  };

  /** GET /api/hosts/:host/repos/:owner/:repo/definition */
  const repoDefinitionRoute = async (
    dir: string,
    url: URL,
    signal: AbortSignal,
  ): Promise<DefinitionPayload> => {
    const position = definitionPositionOf(url);
    return runDefinitionLookup(await repoDefinitionSourceOf(dir, url), position, signal);
  };

  /** GET /api/hosts/:host/repos/:owner/:repo/definitions */
  const repoDefinitionsRoute = async (
    dir: string,
    url: URL,
    signal: AbortSignal,
  ): Promise<DefinitionsPayload> => {
    const lines = definitionLinesOf(url);
    return runDefinitionsLookup(await repoDefinitionSourceOf(dir, url), lines, signal);
  };

  const repoRabbitHoleRoute = async (
    dir: string,
    url: URL,
    signal: AbortSignal,
  ): Promise<RabbitHolePayload> => {
    const params = rabbitHoleParamsOf(url);
    const rev = requireString(url.searchParams.get("rev"), "rev");
    const side = optionalSide(url.searchParams.get("side") ?? undefined, "side");
    const commit = await resolveCommit(dir, rev);
    if (!commit) throw new BadRequest(`unknown revision: ${rev}`);
    const diffOid = url.searchParams.get("diffOid");
    let scopeDiffFiles: RabbitHoleDeps["scopeDiffFiles"];
    if (diffOid) {
      const diffCommit = await resolveCommit(dir, diffOid);
      if (!diffCommit) throw new BadRequest(`unknown commit: ${diffOid}`);
      const { parent } = await review.commitParentFor(
        dir,
        diffCommit,
        url.searchParams.get("parent"),
      );
      scopeDiffFiles = async () =>
        (await review.commitDiffFor(dir, diffCommit, { ignoreWhitespace: false, parent })).files;
    }
    return runRabbitHoleLookup(
      dir,
      undefined,
      {
        commit,
        ...params,
        isLeft: side === "LEFT" || (side === undefined && rev.endsWith("^")),
        signal,
      },
      scopeDiffFiles,
    );
  };

  const handlers = {
    // One blob's syntax highlighting, whole-file and per line (see
    // src/highlightService.ts). Accepts any revision the repository resolves
    // and any repo-relative path, like `GET blob`. Generated, binary,
    // unsupported and oversized files answer `lines: null`.
    "GET highlight": (entry, url): Promise<HighlightPayload> =>
      highlightOneSide(entry.session.dir, url, entry),

    "GET blocks": (entry, url): Promise<BlocksPayload> =>
      blocksOneSide(entry.session.dir, url, entry),

    // Many sides in one request (the idle prefetch's batch), validated as the
    // GET validates one.
    "POST highlight/bulk": (entry, _url, body): Promise<HighlightBulkPayload> =>
      highlightBulkSides(entry.session.dir, body, entry),

    "GET symbols": async (entry, url, _body, scopes): Promise<FileSymbolsPayload> => {
      const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      const path = requireRepoPath(url.searchParams.get("path"));
      const resolved = scopeFor(entry.session, scopes, "query.commit");
      rememberSessionShapes(entry.session);
      const scopeFiles = await marks
        .scopeDiffFiles(
          entry.session,
          { base: resolved.left, head: resolved.right },
          whitespaceMode,
        )
        .catch(() => []);
      const diffFile = review.buildRenameLookup(scopeFiles).get(path);
      if (diffFile) {
        rememberDiffResponses(
          entry.session.dir,
          [
            {
              revs: { left: resolved.left, right: resolved.right },
              files: [diffFile],
              whitespaceOnly: false,
            },
          ],
          entry.session,
        );
      }
      const scopeParam = scopes.raw["query.commit"] ?? "head";
      return buildFileSymbolsPayload(entry.session.dir, {
        change: entry.id,
        leftRev: resolved.left === git.EMPTY_TREE_SHA ? "" : resolved.left,
        rightRev: resolved.right,
        diffFile,
        path,
        whitespaceMode,
        knownRevs: knownHighlightRevs(entry),
        onFormattingComplete: (formattingRuns) => {
          if (formattingRuns.length === 0) return;
          publishFormattingUpdated(entry.id, {
            scope: scopeParam,
            path,
          });
        },
      });
    },

    // Definition candidates for the identifier at (commit, path, line, column) (§4).
    "GET definition": async (entry, url, _body, scopes, opts): Promise<DefinitionPayload> => {
      const position = definitionPositionOf(url);
      const source = await definitionSourceOf(entry, url, scopes);
      return runDefinitionLookup(source, position, opts?.signal);
    },

    // The same for the functions used in a block of lines, before any is asked for.
    "GET definitions": async (entry, url, _body, scopes, opts): Promise<DefinitionsPayload> => {
      const lines = definitionLinesOf(url);
      const source = await definitionSourceOf(entry, url, scopes);
      return runDefinitionsLookup(source, lines, opts?.signal);
    },

    // Down the Rabbit Hole value-flow trace at (commit, path, line, column).
    "GET rabbit-hole": (entry, url, _body, scopes, opts): Promise<RabbitHolePayload> =>
      rabbitHoleRoute(entry, url, scopes, opts?.signal),
  } satisfies NeutralHandlers;

  /** What a read of a repository at a revision, for no change, is answered with too. */
  const repoRead = {
    rememberDiffResponses,
    rememberSearchBlobs,
    highlightOneSide,
    blocksOneSide,
    highlightBulkSides,
    highlightSnippetsRoute,
    buildFileSymbolsPayload,
    repoDefinitionRoute,
    repoDefinitionsRoute,
    repoRabbitHoleRoute,
  };
  return { handlers, repoRead, rememberSessionShapes };
};

/** The definition, symbols, highlight and value-flow lookups a repo read is answered with. */
export type RepoReadServices = ReturnType<typeof createChangeSymbols>["repoRead"];
