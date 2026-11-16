// The blame popover's line history, client side: folding a page's NDJSON
// records into page state, and laying several pages out as one list. Every
// decision (which entries collapse, why the walk ended) is the server's; this
// only merges and renders what it was sent.

import type {
  LineBeforePayload,
  LineHistoryEndReason,
  LineHistoryEntry,
  LineHistoryRecord,
  LineHistoryTop,
} from "@purr/api-types";

export const LINE_BEFORE_NONE_TEXT: Record<
  Extract<LineBeforePayload, { kind: "none" }>["reason"],
  string
> = {
  created: "The file was created in this commit",
  root: "This is the repository's first commit",
  shallow: "Older history isn't downloaded",
  binary: "This is a binary change: there are no lines to follow",
};

export interface PageState {
  walk: { id: string; history: "full" | "shallow"; deep: boolean } | null;
  top: LineHistoryTop | null;
  entries: LineHistoryEntry[];
  collapsed: { from: number; to: number; reason: "whitespace" | "ignored" }[];
  end: { reason: LineHistoryEndReason; nextIndex: number; message?: string } | null;
}

export const emptyPage = (): PageState => ({
  walk: null,
  top: null,
  entries: [],
  collapsed: [],
  end: null,
});

export const reducePage = (state: PageState, record: LineHistoryRecord): PageState => {
  switch (record.kind) {
    case "walk":
      return { ...state, walk: { id: record.id, history: record.history, deep: record.deep } };
    case "blame":
      return { ...state, top: record.top };
    case "entry":
      return { ...state, entries: [...state.entries, record.entry] };
    case "collapsed":
      return {
        ...state,
        collapsed: [
          ...state.collapsed,
          { from: record.from, to: record.to, reason: record.reason },
        ],
      };
    case "end":
      return {
        ...state,
        end: {
          reason: record.reason,
          nextIndex: record.nextIndex,
          ...(record.message === undefined ? {} : { message: record.message }),
        },
      };
  }
  return state;
};

export type DisplayItem =
  | { kind: "entry"; entry: LineHistoryEntry }
  | { kind: "run"; reason: "whitespace" | "ignored"; entries: LineHistoryEntry[] };

/**
 * The pages as one list, newest first: entries in raw order, each collapsed
 * run as one item (adjacent runs with the same reason merge, across pages),
 * without the walk's first entry when it repeats the top.
 */
export const displayItems = (pages: readonly PageState[]): DisplayItem[] => {
  const top = pages[0]?.top ?? null;
  const entries = new Map<number, LineHistoryEntry>();
  const runOf = new Map<number, "whitespace" | "ignored">();
  for (const page of pages) {
    for (const entry of page.entries) entries.set(entry.index, entry);
    for (const run of page.collapsed) {
      for (let index = run.from; index < run.to; index++) runOf.set(index, run.reason);
    }
  }
  const items: DisplayItem[] = [];
  for (const index of [...entries.keys()].toSorted((a, b) => a - b)) {
    const entry = entries.get(index)!;
    if (index === 0 && top?.sameAsFirst) continue;
    const reason = runOf.get(index);
    if (!reason) {
      items.push({ kind: "entry", entry });
      continue;
    }
    const last = items.at(-1);
    const previous = last?.kind === "run" ? last.entries.at(-1) : undefined;
    if (last?.kind === "run" && last.reason === reason && previous?.index === index - 1) {
      last.entries.push(entry);
    } else items.push({ kind: "run", reason, entries: [entry] });
  }
  return items;
};

/** `12 whitespace-only changes`, `1 change ignored by blame` — the folded
 * run's button text (the button leads it with an ellipsis icon). */
export const runLabel = (reason: "whitespace" | "ignored", count: number): string => {
  const changes = count === 1 ? "change" : "changes";
  return reason === "whitespace"
    ? `${count} whitespace-only ${changes}`
    : `${count} ${changes} ignored by blame`;
};

/** What the server established about an entry, in the popover's words (spec §2.1). */
export const entryLabel = (entry: LineHistoryEntry): string | null => {
  if (entry.source) {
    const where = entry.source.path;
    if (entry.source.relation === "moved") return `Moved here from ${where}`;
    if (entry.source.relation === "copied") return `Copied here from ${where}`;
    return `Moved or copied from ${where}`;
  }
  if (entry.shape === "split") return "Split from one line";
  if (entry.shape === "joined") return `Joined from ${entry.joinedCount ?? 2} lines`;
  if (entry.confidence === "likely") return "Likely previous version";
  return null;
};

/** Whether an ending can offer deep search: not at a true root, nor once already deep. */
export const offersDeepSearch = (
  reason: LineHistoryEndReason,
  last: LineHistoryEntry | undefined,
  deep: boolean,
): boolean => {
  if (deep) return false;
  if (reason === "unclear-rewritten") return true;
  if (reason !== "first-seen") return false;
  // A true root has no parent at all; nothing older to search.
  return last?.parent !== null && last?.parent !== undefined;
};

/**
 * Endings that say nothing about the history itself — it took too long, an
 * object is missing here, git failed — so asking again may answer. Every
 * surface that shows a line's history offers Retry for exactly these.
 */
export const isRetryable = (reason: LineHistoryEndReason): boolean =>
  reason === "paused" || reason === "unavailable" || reason === "error";

/** What a retryable ending says, before its Retry. */
export const retryText = (reason: LineHistoryEndReason, message?: string): string => {
  if (reason === "paused") return "Taking longer than expected";
  if (reason === "unavailable") return "History not available here";
  return `Couldn't load more history — ${message ?? "git failed"}`;
};

/** How the history ended, in the popover's words (spec §2.1); null while it goes on. */
export const endingText = (reason: LineHistoryEndReason, sha: string): string | null => {
  switch (reason) {
    case "first-seen":
      return `First seen in ${sha}`;
    case "unclear-rewritten":
      return `Earlier history unclear: rewritten in ${sha}`;
    case "unclear-ambiguous":
      return `Earlier history unclear: several identical lines in ${sha}`;
    case "unclear-too-large":
      return `Earlier history unclear: change too large in ${sha}`;
    case "inconsistent":
      return `Earlier history unclear in ${sha}`;
    case "shallow":
      return `≤ ${sha}`;
    case "unavailable":
      return "History not available here";
    case "budget":
      return "Stopped: history too long";
    default:
      return null;
  }
};
