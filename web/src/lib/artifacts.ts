// The Artifacts tab's list, as words and groups. The server decides every relation, version and
// selection (AGENTS.md §5); this module only groups, filters and words what it sent (spec §5.2,
// §5.4).

import type {
  ArtifactActor,
  ArtifactFormat,
  ArtifactSummary,
  ArtifactVersionRef,
  ArtifactsPayload,
  SessionPayload,
} from "@purr/api-types";

import {
  resolveCommentLink,
  type CommentLinkContext,
  type CommentLinkTarget,
} from "./commentLinkTarget.ts";

export type ArtifactGroupId =
  | "this-commit"
  | "pr-wide"
  | "other-commit"
  | "newer-upstream"
  | "missing"
  | "unloaded";

/** The list's groups, in the order they show. */
const GROUP_ORDER: readonly ArtifactGroupId[] = [
  "this-commit",
  "pr-wide",
  "other-commit",
  "newer-upstream",
  "missing",
  "unloaded",
];

export const ARTIFACT_GROUP_LABELS: Record<ArtifactGroupId, string> = {
  "this-commit": "This commit",
  "pr-wide": "PR-wide",
  "other-commit": "Other commits",
  "newer-upstream": "Newer push",
  missing: "No version for this commit",
  // The commit's list was cut short without this artifact: whether it has a version is unknown.
  unloaded: "Couldn't load this commit's version",
};

export interface ArtifactGroup {
  id: ArtifactGroupId;
  label: string;
  items: ArtifactSummary[];
}

/**
 * Which of an artifact's versions the reader shows: the commit's, the newest it was asked for, or
 * the one pinned by a search result.
 */
export type ArtifactWhich = "selected" | "newest" | "pinned";

/**
 * The version a row (and the reader) shows: the commit's own, else the newest, as missing
 * evidence when the commit has none, and as the only one known when the commit's list was cut
 * short without it (`selectedKnown` false). The newest when "View latest version" asked for it.
 */
export const shownVersion = (
  artifact: ArtifactSummary,
  which: Exclude<ArtifactWhich, "pinned"> = "selected",
): ArtifactVersionRef =>
  which === "newest" ? artifact.newest : (artifact.selected ?? artifact.newest);

/** A version as the reader shows it. Of one no list names, only what its content says is known. */
export type ShownVersion = Omit<ArtifactVersionRef, "size"> & { readonly size: number | null };

/** What is known of `ref` where no list judges it: the version itself, and nothing on its relation. */
const unjudged = (ref: ShownVersion): ShownVersion => ({
  ...ref,
  relation: "unknown-commit",
  commitsBehind: null,
});

/**
 * The version `fingerprint` names, as the first of `rows` that has it: a search found it, so it is
 * pinned whatever the lists name later. No row has it once it was replaced: its fingerprint is
 * then all that is known, and it goes by the artifact's number.
 */
const versionToPin = (
  rows: readonly [ArtifactSummary, ...ArtifactSummary[]],
  fingerprint: string,
): ShownVersion =>
  rows
    .flatMap(({ selected, newest }) => [selected, newest])
    .find((ref) => ref?.fingerprint === fingerprint) ?? {
    fingerprint,
    title: rows[0].number === null ? "Artifact" : `Artifact #${rows[0].number}`,
    revision: null,
    relation: "unknown-commit",
    commitsBehind: null,
    selectable: false,
    createdBy: null,
    updatedBy: null,
    createdAt: null,
    updatedAt: null,
    size: null,
  };

/** The pinned version as the row judges it now, or without a relation once the row doesn't name it. */
const pinnedVersion = ({ selected, newest }: ArtifactSummary, pinned: ShownVersion): ShownVersion =>
  [selected, newest].find((ref) => ref?.fingerprint === pinned.fingerprint) ?? unjudged(pinned);

/**
 * The panel's one record of what the reader has open. Which version shows is derived from the
 * row as it stands (`openArtifactOf`); only what the list can no longer say is kept beside its key.
 */
export interface ArtifactSelection {
  readonly key: string;
  /**
   * The version and format to describe it by once no list has its row. A pinned one's version is
   * the pinned one itself.
   */
  readonly lastKnown: { readonly version: ShownVersion; readonly format: ArtifactFormat };
  /**
   * How its version is chosen: by the row; its newest, for `scope` alone ("View latest version");
   * or the one a search matched, whatever the lists name, until the reader picks another.
   */
  readonly choice:
    | { readonly which: "selected" }
    | { readonly which: "newest"; readonly scope: string }
    | { readonly which: "pinned" };
}

/** `row` opened: at the scope's own version, or its newest when asked for in `newestIn`. */
export const selectionOf = (
  row: ArtifactSummary,
  newestIn: string | null = null,
): ArtifactSelection => {
  const choice: ArtifactSelection["choice"] =
    newestIn === null ? { which: "selected" } : { which: "newest", scope: newestIn };
  return {
    key: row.key,
    lastKnown: { version: shownVersion(row, choice.which), format: row.format },
    choice,
  };
};

/** The artifact of `rows` (its row in each list that has it) opened on the version `fingerprint`. */
export const pinnedSelectionOf = (
  rows: readonly [ArtifactSummary, ...ArtifactSummary[]],
  fingerprint: string,
): ArtifactSelection => ({
  key: rows[0].key,
  lastKnown: { version: versionToPin(rows, fingerprint), format: rows[0].format },
  choice: { which: "pinned" },
});

/** `selection` in `scope`: "View latest version" lasts only for the scope it was picked in. */
export const selectionIn = (selection: ArtifactSelection, scope: string): ArtifactSelection =>
  selection.choice.which === "newest" && selection.choice.scope !== scope
    ? { ...selection, choice: { which: "selected" } }
    : selection;

/** The open artifact as the list stands, resolved once for the switcher and the reader. */
export interface OpenArtifact {
  readonly key: string;
  /** Its row; undefined once the list no longer has it (deleted, or a list cut short). */
  readonly row: ArtifactSummary | undefined;
  readonly which: ArtifactWhich;
  /** The version the row names now, the pinned one, or the last known one without a row. */
  readonly version: ShownVersion;
  readonly format: ArtifactFormat;
}

export const openArtifactOf = (
  selection: ArtifactSelection,
  artifacts: readonly ArtifactSummary[],
  scope: string,
): OpenArtifact => {
  const { key, lastKnown, choice } = selectionIn(selection, scope);
  const row = artifacts.find((artifact) => artifact.key === key);
  const { which } = choice;
  let { version } = lastKnown;
  if (row !== undefined)
    version = which === "pinned" ? pinnedVersion(row, version) : shownVersion(row, which);
  return { key, row, which, version, format: (row ?? lastKnown).format };
};

/** The row's title, as GitHub names the artifact. */
export const artifactTitle = (artifact: ArtifactSummary): string => shownVersion(artifact).title;

/** Who added the shown version, if GitHub says. */
export const artifactAuthor = (artifact: ArtifactSummary): ArtifactActor | null =>
  shownVersion(artifact).createdBy;

const groupOf = (artifact: ArtifactSummary): ArtifactGroupId => {
  if (artifact.selected === null) return artifact.selectedKnown ? "missing" : "unloaded";
  const { relation } = artifact.selected;
  return relation === "unknown-commit" ? "other-commit" : relation;
};

/** Number order; an artifact GitHub gave no number goes last, by key. */
const byNumber = (a: ArtifactSummary, b: ArtifactSummary): number => {
  if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
  if (a.number === null && b.number !== null) return 1;
  if (a.number !== null && b.number === null) return -1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
};

/**
 * The list in its groups, in `GROUP_ORDER`, each in number order. A row with no version for the
 * commit goes to "No version for this commit", one whose commit list was cut short without it to
 * "Couldn't load this commit's version"; an unknown commit's to "Other commits". Empty groups are
 * omitted.
 */
export const groupArtifacts = (list: readonly ArtifactSummary[]): ArtifactGroup[] => {
  const buckets = new Map<ArtifactGroupId, ArtifactSummary[]>();
  for (const artifact of list) {
    const id = groupOf(artifact);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(artifact);
    else buckets.set(id, [artifact]);
  }
  const groups: ArtifactGroup[] = [];
  for (const id of GROUP_ORDER) {
    const items = buckets.get(id);
    if (items)
      groups.push({ id, label: ARTIFACT_GROUP_LABELS[id], items: items.toSorted(byNumber) });
  }
  return groups;
};

export interface ArtifactFilter {
  author?: string;
  format?: ArtifactFormat;
}

/**
 * The rows whose shown title holds `query` (case-insensitive; GitHub filters names only), and,
 * when given, whose author and format match.
 */
export const filterArtifacts = (
  list: readonly ArtifactSummary[],
  query: string,
  { author, format }: ArtifactFilter = {},
): ArtifactSummary[] => {
  const needle = query.trim().toLocaleLowerCase();
  return list.filter(
    (artifact) =>
      (needle === "" || artifactTitle(artifact).toLocaleLowerCase().includes(needle)) &&
      (author === undefined || artifactAuthor(artifact)?.login === author) &&
      (format === undefined || artifact.format === format),
  );
};

/** The authors present in the list, once each, in name order (the author filter's choices). */
export const artifactAuthors = (list: readonly ArtifactSummary[]): string[] =>
  [
    ...new Set(
      list.flatMap((artifact) => {
        const login = artifactAuthor(artifact)?.login;
        return login === undefined ? [] : [login];
      }),
    ),
  ].toSorted((a, b) => a.localeCompare(b));

/** A commit as a person reads it: seven characters. */
export const shortOid = (oid: string): string => oid.slice(0, 7);

/** "{n} commit(s)". */
const commits = (n: number): string => `${n} ${n === 1 ? "commit" : "commits"}`;

/**
 * The row's relation pill for `ref`, judged against the list's commit (spec §5.2). The commit's
 * own version, off the displayed head, says how far behind the head that commit is.
 */
export const relationPill = (ref: ArtifactVersionRef, payload: ArtifactsPayload): string => {
  const atHead = payload.commit === payload.displayedHead;
  const words: Record<ArtifactVersionRef["relation"], () => string> = {
    "this-commit": () => {
      if (atHead) return "Current commit";
      return ref.commitsBehind === null ? "Outdated" : `${commits(ref.commitsBehind)} behind`;
    },
    "pr-wide": () => "No associated commit",
    "other-commit": () =>
      atHead || ref.revision === null ? "Outdated" : `From ${shortOid(ref.revision)}`,
    "newer-upstream": () => "Newer push",
    "unknown-commit": () => "Unknown commit",
  };
  return words[ref.relation]();
};

/**
 * What a row with no version for the list's commit says instead of substituting one: "No version
 * for {C} · last published for {newest}"; when the commit's list was cut short without it
 * (`selectedKnown` false), "Couldn't load this commit's version · last published for {newest}",
 * since whether the commit has one is unknown. Null for a row that has a version.
 */
export const missingEvidence = (
  artifact: ArtifactSummary,
  payload: ArtifactsPayload,
): string | null => {
  if (artifact.selected !== null) return null;
  const { revision } = artifact.newest;
  const where = revision === null ? "with no associated commit" : `for ${shortOid(revision)}`;
  return artifact.selectedKnown
    ? `No version for ${shortOid(payload.commit)} · last published ${where}`
    : `Couldn't load this commit's version · last published ${where}`;
};

/** A newer push's sentence in the reader (spec §5.2), for a `newer-upstream` version at `revision`. */
export const newerPushSentence = (revision: string): string =>
  `For a newer push (${shortOid(revision)}) · Refresh to review it`;

/**
 * Whether an artifact's text has anything to show or copy: an empty or blank body is "This
 * artifact is empty.", with no Copy contents, whatever its format.
 */
export const hasText = (text: string | null | undefined): text is string =>
  text !== null && text !== undefined && /\S/.test(text);

/**
 * Whether `payload` was answered for another head than this tab's session holds (a Refresh's
 * list read failed, so TanStack keeps the old head's answer).
 * An identity check of the server's answer against the tab's own session, like `sessionHasCommit`; not a re-decision of any relation.
 */
export const answeredForOtherHead = (payload: ArtifactsPayload, session: SessionPayload): boolean =>
  payload.displayedHead !== session.head;

/**
 * The reader card's head: §5.2's relation in compact form (spec §5.4, F10). `label` is its words;
 * `commit` a sha shown as a chip, a button selecting that commit's scope when `reviewable` (the
 * server says it is `selectable` now, this tab's session holds it (`inSession`), and it is not the
 * commit the list was judged against);
 * `behind` "(n commits behind)" where §5.2's wording gives a count.
 */
export interface HeadRelation {
  label: string | null;
  commit: string | null;
  reviewable: boolean;
  behind: string | null;
}

export const headRelation = (
  ref: ShownVersion,
  payload: ArtifactsPayload,
  inSession: boolean,
): HeadRelation => {
  const atHead = payload.commit === payload.displayedHead;
  const none: HeadRelation = { label: null, commit: null, reviewable: false, behind: null };
  if (ref.revision === null) {
    // A version no list names any more: whether it had a commit isn't known.
    if (ref.relation === "unknown-commit") return none;
    if (ref.relation !== "this-commit") return { ...none, label: "PR-wide" };
    return { ...none, label: atHead ? "Current commit" : "This commit" };
  }
  const commit = ref.revision;
  // A commit the session can't serve yet (paging incomplete), or the one under review already,
  // would select nothing new: plain, not a button.
  // `inSession`: the tab's own navigability check on its own data, not a copy of the server's (§5).
  const reviewable = ref.selectable && inSession && commit !== payload.commit;
  const behind = ref.commitsBehind === null ? null : `(${commits(ref.commitsBehind)} behind)`;
  const words: Record<ArtifactVersionRef["relation"], () => HeadRelation> = {
    "this-commit": () =>
      atHead ? { ...none, label: "Current commit" } : { ...none, commit, reviewable, behind },
    "pr-wide": () => ({ ...none, label: "PR-wide" }),
    "other-commit": () => ({ ...none, commit, reviewable, behind: atHead ? behind : null }),
    "newer-upstream": () => ({ ...none, label: "Newer push", commit }),
    "unknown-commit": () => ({ ...none, commit }),
  };
  return words[ref.relation]();
};

/** How much of a long Markdown artifact is parsed and rendered before "Show all" (spec §5.4, S7). */
export const ARTIFACT_MARKDOWN_PREVIEW_CHARS = 64 * 1024;

/** A line that opens or closes a fence: up to three spaces, then three or more ` or ~. */
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * The part of `text` the reader renders first: all of it when it is at most `limit` characters,
 * else up to the last line break at or before `limit` (a single longer line is cut at `limit`).
 * A fence the cut leaves open is closed with its opener's character and length, so the rest of
 * the prefix still renders as code and nothing after it is swallowed.
 */
export const markdownPrefix = (
  text: string,
  limit: number = ARTIFACT_MARKDOWN_PREVIEW_CHARS,
): { prefix: string; truncated: boolean } => {
  if (text.length <= limit) return { prefix: text, truncated: false };
  const lineEnd = text.lastIndexOf("\n", limit);
  let cut = lineEnd > 0 ? lineEnd : limit;
  // Never split a surrogate pair.
  const last = text.charCodeAt(cut - 1);
  if (lineEnd <= 0 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
  const prefix = text.slice(0, cut);

  // Only top-level fences are tracked, not ones nested in list items or blockquotes; that is
  // harmless, since markdown-it closes a fence left open at the end of the document anyway.
  let open: { char: string; length: number } | null = null;
  // Split on CRLF too, so a Windows-authored body's fences match; the prefix itself is a slice
  // of the original text, so its offsets are untouched.
  for (const line of prefix.split(/\r?\n/)) {
    const match = FENCE_LINE_RE.exec(line);
    if (!match) continue;
    const run = match[1] ?? "";
    const rest = match[2] ?? "";
    const char = run.charAt(0);
    if (open === null) {
      // A backtick fence's info string may not hold a backtick.
      if (char === "`" && rest.includes("`")) continue;
      open = { char, length: run.length };
    } else if (char === open.char && run.length >= open.length && rest.trim() === "") {
      open = null;
    }
  }
  return {
    prefix: open === null ? prefix : `${prefix}\n${open.char.repeat(open.length)}`,
    truncated: true,
  };
};

/** A colour scheme: purr's theme, or a frame document's used scheme. */
export type ColorScheme = "light" | "dark";

/** A frame document's message, once validated (spec §5.6, S11). */
export type FrameMessage =
  | { type: "link"; href: string }
  | { type: "escape" }
  | { type: "scheme"; scheme: ColorScheme }
  /** The frame route's expired page: the version left the server's store. */
  | { type: "expired" }
  /** The helper, as its document starts: that document's nonce. */
  | { type: "hello"; nonce: string }
  /** The helper's answer to the parent's ping `n`, with its document's nonce. */
  | { type: "pong"; n: string; nonce: string };

/** A non-empty string: the helper's nonce and the parent's ping ids are. */
const isToken = (value: unknown): value is string => typeof value === "string" && value !== "";

/** Longer `color-scheme` values count as light: no real declaration comes close. */
const MAX_SCHEME_LENGTH = 256;
/** Metas past this many are not read: no real document has more than one. */
const MAX_SCHEME_METAS = 16;
/** A CSS identifier, lower-cased (ASCII only; escapes and non-ASCII don't occur in real schemes). */
const IDENT_RE = /^(?:--|-?[a-z_])[a-z0-9_-]*$/;
/** CSS-wide keywords and `default`, which a `<custom-ident>` may not be. */
const NOT_CUSTOM = new Set(["initial", "inherit", "unset", "revert", "revert-layer", "default"]);

/**
 * What `value` declares, by `color-scheme`'s grammar
 * (`normal | [ light | dark | <custom-ident> ]+ && only?`): `"normal"`, the `light`/`dark`
 * keywords it names (`only` and custom identifiers dropped, as browsers ignore them; possibly
 * none), or null when it is invalid. Tokens are split on HTML whitespace and ASCII lower-cased, as
 * a meta's content allows.
 */
const declaredSchemes = (value: unknown): ColorScheme[] | "normal" | null => {
  if (typeof value !== "string" || value.length > MAX_SCHEME_LENGTH) return null;
  const tokens = value
    .toLowerCase()
    .split(/[\t\n\f\r ]+/)
    .filter((token) => token !== "");
  if (tokens.length === 1 && tokens[0] === "normal") return "normal";
  // `only` may lead or trail the keywords, once.
  if (tokens[0] === "only") tokens.shift();
  else if (tokens.at(-1) === "only") tokens.pop();
  if (tokens.length === 0) return null;
  const schemes: ColorScheme[] = [];
  for (const token of tokens) {
    if (token === "light" || token === "dark") schemes.push(token);
    else if (
      !IDENT_RE.test(token) ||
      NOT_CUSTOM.has(token) ||
      token === "only" ||
      token === "normal"
    ) {
      return null;
    }
  }
  return schemes;
};

/**
 * The used scheme of a document whose root computes `root` for `color-scheme`, whose
 * `color-scheme` metas hold `metas` (tree order), and whose own `prefers-color-scheme` is dark or
 * not. The root wins unless it is `normal`; then the first meta that parses validly counts, as the
 * HTML spec picks it. Dark when only dark is declared, or both while preferring dark: WebKitGTK's
 * frame follows the OS, not purr, so a `light dark` document can be light while purr is dark.
 * Anything else, garbage included, is light.
 */
const usedScheme = (root: unknown, metas: unknown, prefersDark: boolean): ColorScheme => {
  const fromRoot = declaredSchemes(root);
  let declared = Array.isArray(fromRoot) ? fromRoot : null;
  if (declared === null && Array.isArray(metas)) {
    for (const meta of metas.slice(0, MAX_SCHEME_METAS)) {
      const parsed = declaredSchemes(meta);
      if (parsed === null) continue;
      declared = parsed === "normal" ? [] : parsed;
      break;
    }
  }
  if (declared === null) return "light";
  const dark = declared.includes("dark");
  const light = declared.includes("light");
  return dark && (!light || prefersDark) ? "dark" : "light";
};

/**
 * `event` as a frame message, or null. Only `frame`'s own window is heard, and every message is
 * untrusted: a link must parse as an absolute `http:` or `https:` URL, and is returned parsed; a
 * scheme report needs a boolean `prefersDark`, and any scheme it doesn't know counts as light (a
 * lying frame only picks its own backdrop). An expiry report carries nothing; a lying frame only
 * hides itself behind the parent's notice, whose one Reload waits for a click.
 */
export const parseFrameMessage = (
  event: MessageEvent,
  frame: Window | null,
): FrameMessage | null => {
  if (frame === null || event.source !== frame) return null;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || !("type" in data)) return null;
  if (data.type === "purr-artifact-escape") return { type: "escape" };
  if (data.type === "purr-artifact-expired") return { type: "expired" };
  if (data.type === "purr-artifact-hello") {
    return "nonce" in data && isToken(data.nonce) ? { type: "hello", nonce: data.nonce } : null;
  }
  if (data.type === "purr-artifact-pong") {
    return "n" in data && isToken(data.n) && "nonce" in data && isToken(data.nonce)
      ? { type: "pong", n: data.n, nonce: data.nonce }
      : null;
  }
  if (data.type === "purr-artifact-scheme") {
    if (!("prefersDark" in data) || typeof data.prefersDark !== "boolean") return null;
    const root = "scheme" in data ? data.scheme : undefined;
    const metas = "metas" in data ? data.metas : undefined;
    return { type: "scheme", scheme: usedScheme(root, metas, data.prefersDark) };
  }
  if (data.type !== "purr-artifact-link" || !("href" in data) || typeof data.href !== "string") {
    return null;
  }
  let url: URL;
  try {
    url = new URL(data.href);
  } catch {
    return null;
  }
  // The parsed form: what the strip shows is exactly what Open opens.
  return url.protocol === "http:" || url.protocol === "https:"
    ? { type: "link", href: url.href }
    : null;
};

/**
 * What purr does with a frame's validated link (spec §5.6, S11). A frame's script can post links
 * at will, with no click in purr, so only a file in this PR's diff is followed directly: that only
 * moves the selection in the diff already loaded, so at worst a hostile script moves the reader
 * around inside the PR. Everything else waits on the parent-owned strip, which acts only on a
 * click:
 * - a file at one of the PR's commits or its base that the diff doesn't show (a `blob` target):
 *   following it opens a new split panel per path and revision, each with its own reads, and an
 *   unchanged file's history can start an on-demand history download, so a script posting
 *   without a click could open panels and start fetches without bound (PR #80 F1 review);
 * - another PR, which would open a tab and may clone;
 * - this PR's own conversation, which purr has no action for;
 * - any other page.
 * `inPurr` is what the strip's "Open in purr" opens, when purr can open the link itself.
 * `resolveCommentLink` stays as it is for comments, whose links are clicked in purr's own DOM.
 */
export type FrameLinkAction =
  | { kind: "follow"; target: Extract<CommentLinkTarget, { kind: "file" }> }
  | {
      kind: "strip";
      href: string;
      inPurr: Extract<CommentLinkTarget, { kind: "pr" | "blob" }> | null;
    };

export const frameLinkAction = (href: string, context: CommentLinkContext): FrameLinkAction => {
  const target = resolveCommentLink(href, context);
  if (target?.kind === "file") return { kind: "follow", target };
  const inPurr = target?.kind === "pr" || target?.kind === "blob" ? target : null;
  return { kind: "strip", href, inPurr };
};

/** The frame's permissions: every powerful feature off, as the frame document's own policy. */
export const FRAME_ALLOW =
  "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; " +
  "clipboard-write 'none'; display-capture 'none'; fullscreen 'none'; payment 'none'; usb 'none'; " +
  "serial 'none'; hid 'none'; bluetooth 'none'; midi 'none'; xr-spatial-tracking 'none'";
