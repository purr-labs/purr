// A safety net behind the adapter contract (`ProviderCapabilities`): an adapter sends no data
// for a capability its column declares false, and this narrows what it sent anyway. The one
// place a capability's data is dropped.
// Organised by field family: each capability names the fields that carry it (by the name the
// provider's answer, or purr's saved copy of it, gives them) and the value each takes when it
// is off, plus the timeline events that announce it. `narrowProviderData` applies every family
// to a raw answer, nested nodes included (stack layers, rows, aliases, timeline items), where
// the answer is parsed: before anything derives from it (readiness, blockers, stack layers,
// timeline items), caches it, or chooses a read or a target by it. Saved copies go through the
// same function when they are loaded. Route refusals stay in `server.ts`.

import type {
  ProviderCapabilities,
  ProviderCapability,
  ReviewPayload,
  ReviewThreadPayload,
} from "@purr/api-types";

/** What carries one capability's data. */
interface Family {
  /** Field name → its value when the capability is off. */
  readonly fields?: Readonly<Record<string, unknown>>;
  /** Timeline entries announcing it: the provider's `__typename`, or purr's saved `type`. */
  readonly events?: readonly string[];
}

const FAMILIES: Readonly<Partial<Record<ProviderCapability, Family>>> = {
  draftState: {
    fields: { isDraft: false },
    events: ["ConvertToDraftEvent", "ReadyForReviewEvent", "convert_to_draft", "ready_for_review"],
  },
  mergeQueue: {
    fields: { mergeQueue: null, mergeQueueEntry: null, isInMergeQueue: false },
  },
  autoMerge: {
    fields: { autoMergeRequest: null, autoMergeAllowed: false },
  },
  nativeStacks: { fields: { stack: null, stackEntry: null } },
  updateFromBase: { fields: { viewerCanUpdateBranch: false } },
  draftEdits: { fields: { viewerCanChangeDraft: false } },
  reactions: { fields: { reactionGroups: [], reactions: [] } },
};

interface Off {
  fields: Map<string, unknown>;
  events: Set<string>;
}

/** The fields and events of every family `capabilities` turns off; null when none is. */
const offIn = (capabilities: ProviderCapabilities): Off | null => {
  const off: Off = { fields: new Map(), events: new Set() };
  for (const [name, family] of Object.entries(FAMILIES)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- FAMILIES' own keys
    if (capabilities[name as ProviderCapability] || !family) continue;
    for (const [field, value] of Object.entries(family.fields ?? {})) off.fields.set(field, value);
    for (const event of family.events ?? []) off.events.add(event);
  }
  return off.fields.size === 0 && off.events.size === 0 ? null : off;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A timeline entry announcing a capability that is off. */
const isOffEvent = (value: unknown, events: Set<string>): boolean =>
  isRecord(value) &&
  ((typeof value.__typename === "string" && events.has(value.__typename)) ||
    (typeof value.type === "string" && events.has(value.type)));

const walk = (value: unknown, off: Off): unknown => {
  if (Array.isArray(value)) {
    return value.filter((item) => !isOffEvent(item, off.events)).map((item) => walk(item, off));
  }
  if (!isRecord(value)) return value;
  const narrowed: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    narrowed[key] = off.fields.has(key) ? off.fields.get(key) : walk(child, off);
  }
  return narrowed;
};

/**
 * Provider data (a raw answer, or a saved copy of one) with every family `capabilities` turns
 * off neutralised, at any depth. The very same value when nothing is off.
 */
export const narrowProviderData = <T>(data: T, capabilities: ProviderCapabilities): T => {
  const off = offIn(capabilities);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same shape, fields neutralised
  return off === null ? data : (walk(data, off) as T);
};

/**
 * Review threads as a provider without pending reviews holds them: no pending comment, and no
 * thread left with nothing else in it. The very same threads when `batchedReview` is on.
 */
export const narrowReviewThreads = (
  threads: ReviewThreadPayload[],
  capabilities: ProviderCapabilities,
): ReviewThreadPayload[] => {
  if (capabilities.batchedReview) return threads;
  return threads.flatMap((thread) => {
    const comments = thread.comments.filter((comment) => !comment.pending);
    if (comments.length === thread.comments.length) return [thread];
    return comments.length === 0 ? [] : [{ ...thread, comments }];
  });
};

/**
 * A review payload assembled from reads already narrowed as they were parsed: without pending
 * reviews, no pending review, no pending comment, and no thread left with nothing else in it;
 * without review edits, no submitted review the viewer may edit.
 */
export const narrowReviewPayload = (
  payload: ReviewPayload,
  capabilities: ProviderCapabilities,
): ReviewPayload => {
  const batched: ReviewPayload = capabilities.batchedReview
    ? payload
    : { ...payload, pending: null, threads: narrowReviewThreads(payload.threads, capabilities) };
  if (capabilities.reviewEdits || !batched.timeline) return batched;
  // A submitted review its provider cannot edit is offered to no one for editing.
  return {
    ...batched,
    timeline: batched.timeline.map((event) =>
      event.type === "review" && event.viewerCanUpdate
        ? { ...event, viewerCanUpdate: false }
        : event,
    ),
  };
};

/**
 * A saved or cached review payload (read by an earlier launch, or kept for offline use) as the
 * PR's provider supports it now: every family neutralised, then as `narrowReviewPayload`.
 */
export const narrowSavedReviewPayload = (
  payload: ReviewPayload,
  capabilities: ProviderCapabilities,
): ReviewPayload => narrowReviewPayload(narrowProviderData(payload, capabilities), capabilities);
