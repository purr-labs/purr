// A change's notes and its marks' coverage: purr's own work on it, kept with its session, so the
// same whoever hosts it.

import type { MarksPayload, NotesPayload, Side } from "@purr/api-types";
import type { NeutralHandlers, RouteChange } from "./changeRoutes.ts";
import { scopeCoverage } from "./coverage.ts";
import * as marks from "./marks.ts";
import { createReadCollector, withReadCollector } from "./readCollector.ts";
import * as review from "./review.ts";
import type { Session } from "./review.ts";
import {
  isRecord,
  optionalString,
  requirePositiveInteger,
  requireSide,
  requireString,
  scopeFor,
} from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import { identityOf, resolvedScope, ScopeNotResolvedError } from "./scopeResolver.ts";
import * as store from "./state.ts";
import { currentWhitespaceMode } from "./whitespaceMode.ts";

/** Note names are trimmed, then bounded to keep chips and the panel readable. */
const MAX_NOTE_NAME = 50;

const requireNoteName = (value: unknown, field: string): string => {
  const name = requireString(value, field).trim();
  if (name.length === 0) throw new BadRequest(`${field} must not be empty`);
  if (name.length > MAX_NOTE_NAME) {
    throw new BadRequest(`${field} must be ${MAX_NOTE_NAME} characters or fewer`);
  }
  return name;
};

/** A git blob sha is a 40-character lowercase hex SHA-1 — reject anything else outright. */
const GIT_BLOB_SHA = /^[0-9a-f]{40}$/;

const requireBlobSha = (value: unknown, field: string): string => {
  const sha = requireString(value, field);
  if (!GIT_BLOB_SHA.test(sha)) throw new BadRequest(`${field} must be a 40-character hex sha`);
  return sha;
};

/** POST .../notes — a new line note. */
export interface NoteCreateBody {
  blobSha: string;
  line: number;
  side: Side;
  name: string;
  note?: string;
}

export const asNoteCreateBody = (body: unknown): NoteCreateBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    blobSha: requireBlobSha(body.blobSha, "blobSha"),
    line: requirePositiveInteger(body.line, "line"),
    side: requireSide(body.side, "side"),
    name: requireNoteName(body.name, "name"),
    note: optionalString(body.note, "note"),
  };
};

/** PATCH .../notes/:id — rename and/or update a note's body. */
export interface NotePatchBody {
  name?: string;
  note?: string;
}

export const asNotePatchBody = (body: unknown): NotePatchBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (body.name === undefined && body.note === undefined) {
    throw new BadRequest("name or note must be provided");
  }
  return {
    ...(body.name === undefined ? {} : { name: requireNoteName(body.name, "name") }),
    ...(body.note === undefined ? {} : { note: optionalString(body.note, "note") }),
  };
};

/**
 * Applies `edit` to a copy of the change's notes and saves it: the notes are the edited ones
 * only once the save succeeded. One that fails leaves them as they were, so nothing it refused
 * is served, or saved by a later write.
 */
const saveNotes = (session: Session, edit: (state: store.ReviewState) => void): void => {
  const { state } = session;
  const { notes, lastInteractionAt } = state;
  const staged = structuredClone(notes);
  edit({ ...state, notes: staged });
  state.notes = staged;
  try {
    review.persist(session);
  } catch (error) {
    state.notes = notes;
    state.lastInteractionAt = lastInteractionAt;
    throw error;
  }
};

/** The change's notes, each where it lives now. */
const notesOf = async (
  entry: Pick<RouteChange, "session" | "commitViews">,
): Promise<NotesPayload> => {
  // Pure path lookup reads no coverage
  const locate = await review.noteLocator(entry.session, await entry.commitViews("shown"));
  return { snapshotId: entry.session.snapshotId, notes: locate(entry.session.state.notes) };
};

/**
 * A note write (`saveNotes`'s `edit`), as the change's writes run, answered with the change's
 * notes. Where they live is looked up first, inside the write, so writes apply in the order
 * they entered it: a lookup that fails saves nothing, and once the save succeeds nothing is
 * left to fail, so a saved note is never answered as a failure that a retry would save again.
 */
const writeNotes = async (
  entry: Pick<RouteChange, "session" | "commitViews" | "write">,
  edit: (state: store.ReviewState) => void,
): Promise<NotesPayload> => {
  const locate = await entry.write(async () => {
    // Pure path lookup reads no coverage
    const found = await review.noteLocator(entry.session, await entry.commitViews("shown"));
    saveNotes(entry.session, edit);
    return found;
  });
  return { snapshotId: entry.session.snapshotId, notes: locate(entry.session.state.notes) };
};

/**
 * The note `params` name (`NOTE_ID_TAIL`) edited (`PATCH`) or removed (any other method), as
 * the change's writes run (`entry.write`, which each provider's path gives).
 */
export const noteIdRoute = async (
  method: string | undefined,
  entry: Pick<RouteChange, "session" | "commitViews" | "write">,
  params: readonly string[],
  body: unknown,
): Promise<NotesPayload> => {
  const id = decodeURIComponent(params[1] ?? "");
  const patch = method === "PATCH" ? asNotePatchBody(body) : null;
  return await writeNotes(entry, (state) => {
    const found =
      patch !== null ? store.updateNote(state, id, patch) !== null : store.removeNote(state, id);
    if (!found) throw new BadRequest(`no note with id ${id}`);
  });
};

export const noteHandlers = {
  "GET notes": async (entry): Promise<NotesPayload> => await notesOf(entry),

  "POST notes": async (entry, url, body): Promise<NotesPayload> => {
    const note = asNoteCreateBody(body);
    return await writeNotes(entry, (state) => store.addNote(state, note));
  },

  "GET marks": async (entry, url, body, scopes): Promise<MarksPayload> => {
    const mode = currentWhitespaceMode();
    let currentScopes = scopes;
    let preparedSession = entry.session;
    for (let attempt = 0; attempt < 3; attempt++) {
      const resolved = scopeFor(preparedSession, currentScopes, "query.scope");
      const scope = resolved.scope;
      await marks.prepareUntilStable(preparedSession, () =>
        marks.prefetchLineMaps(preparedSession, [resolved], [], mode),
      );
      try {
        const { value, stamp } = await entry.session.ledger.read(async (s) => {
          const collector = createReadCollector();
          return withReadCollector(collector, async () => {
            const r = await resolvedScope(s, scope);
            const projected = await marks.projectMarks(s, r, mode);
            await scopeCoverage(s, r, mode);
            const identity = await identityOf(s, scope);
            return {
              base: r.left,
              head: r.right,
              coverage: marks.serializeCoverage(projected),
              identity,
              complete: !collector.incomplete,
              mode,
            };
          });
        });
        return { ...value, stamp };
      } catch (error) {
        if (
          error instanceof ScopeNotResolvedError &&
          entry.session.ledger.session !== preparedSession
        ) {
          preparedSession = entry.session.ledger.session;
          currentScopes = await entry.host.prepareScopes(
            entry.id,
            preparedSession,
            url,
            body,
            "GET marks",
          );
          continue;
        }
        throw error;
      }
    }
    throw new Error("retry limit reached");
  },
} satisfies NeutralHandlers;
