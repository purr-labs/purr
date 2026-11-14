import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { FileText, X } from "lucide-react";
import type { NotePayload } from "@purr/api-types";

import { deleteNote, jumpToNote, renameNote } from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { isMiddleClick, isSplitClick } from "../lib/clicks.ts";
import { noteKey, useInflight } from "../lib/inflight.ts";
import { useNotes } from "../queries.ts";
import { useUi } from "../store.ts";
import { ButtonProgress, LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

/** One note's editable name/note, toggled by an Edit button. */
const NoteEditor = ({ note, onDone }: { note: NotePayload; onDone: () => void }): ReactNode => {
  const name = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLInputElement>(null);
  const save = (): void => {
    const nextName = name.current?.value.trim() ?? "";
    const nextNote = body.current?.value.trim() ?? "";
    onDone();
    if (!nextName) return;
    const patch: { name?: string; note?: string } = {};
    if (nextName !== note.name) patch.name = nextName;
    if (nextNote !== (note.note ?? "")) patch.note = nextNote;
    if (Object.keys(patch).length > 0) void renameNote(note.id, patch);
  };
  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      save();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onDone();
    }
  };
  return (
    <div className="note-row-edit">
      <input
        {...NO_AUTOCORRECT}
        ref={name}
        defaultValue={note.name}
        maxLength={50}
        placeholder="Name"
        autoFocus
        onKeyDown={onInputKeyDown}
      />
      <input
        ref={body}
        defaultValue={note.note ?? ""}
        placeholder="Note (optional)"
        onKeyDown={onInputKeyDown}
      />
      <div className="btn-row">
        <button className="btn btn-sm" onClick={onDone}>
          Cancel
        </button>
        <button className="btn btn-primary btn-sm" onClick={save}>
          Save
        </button>
      </div>
    </div>
  );
};

const NoteRow = ({ note }: { note: NotePayload }): ReactNode => {
  const [editing, setEditing] = useState(false);
  // Rename and delete share this row's key: the editor closes as soon as Save is
  // clicked, so both buttons carry the pending state until the write lands (and
  // a second Delete can't be issued while the first is running).
  const busy = useInflight(noteKey(note.id));
  const stale = note.resolved === null;
  if (editing) return <NoteEditor note={note} onDone={() => setEditing(false)} />;
  return (
    <div className={`note-row ${stale ? "stale" : ""}`}>
      <div className="note-row-main">
        <Tooltip
          content={
            stale
              ? "This note's line no longer exists in any known commit"
              : "Jump to line (ctrl/⌘-click or middle-click to open in a new split)"
          }
        >
          <button
            className="note-jump"
            disabled={stale}
            onClick={(event) => jumpToNote(note, { split: isSplitClick(event) })}
            onAuxClick={(event) => {
              if (isMiddleClick(event)) jumpToNote(note, { split: true });
            }}
          >
            <FileText size={12} className="inline-icon mark-icon" aria-hidden="true" />
            {note.name}
          </button>
        </Tooltip>
        {stale && <span className="chip outdated-chip">stale</span>}
      </div>
      {note.note && <div className="note-row-note">{note.note}</div>}
      <div className="note-row-location">
        {note.resolved ? `${note.resolved.path}:${note.line}` : `line ${note.line}`}{" "}
        <span className="chip">{note.side.toLowerCase()}</span>
      </div>
      <div className="btn-row btn-row-tight btn-row-start">
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => setEditing(true)}
        >
          <ButtonProgress busy={busy} idleLabel="Edit" busyLabel="Saving…" />
        </button>
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void deleteNote(note.id)}
        >
          <ButtonProgress busy={busy} idleLabel="Delete" busyLabel="Working…" />
        </button>
      </div>
    </div>
  );
};

/**
 * Every purr-local note in the PR — reachable from the header from any
 * scope or open file. Clicking a resolved note switches scope (if needed),
 * opens its file, and flashes its line; a stale note (no known blob match)
 * shows a "stale" badge with the jump disabled.
 */
export const NotesPanel = ({
  open: openProp,
  onClose,
  className,
}: {
  open?: boolean;
  onClose?: () => void;
  className?: string;
} = {}): ReactNode => {
  const storeOpen = useUi((state) => state.notesPanelOpen);
  const open = openProp ?? storeOpen;
  const { data, isPending, isError, error } = useNotes();
  const handleClose = onClose ?? (() => useUi.setState({ notesPanelOpen: false }));
  if (!open) return null;
  const notes = data?.notes ?? [];
  return (
    <div className={`notes-panel${className ? ` ${className}` : ""}`}>
      <header>
        <h3>Notes</h3>
        <button className="btn btn-ghost" aria-label="Close notes" onClick={handleClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      {isPending && <LoadingLine text="Loading…" className="empty" />}
      {isError && (!isSnapshotChangedError(error) || !data) && (
        <div className="empty">
          {isSnapshotChangedError(error) ? SNAPSHOT_CHANGED_NOTICE : "Could not load notes"}
        </div>
      )}
      {!isPending &&
        (!isError || (isSnapshotChangedError(error) && Boolean(data))) &&
        notes.length === 0 && (
          <div className="empty">No notes yet — note a line from the diff gutter.</div>
        )}
      {(!isError || (isSnapshotChangedError(error) && Boolean(data))) && (
        <div className="note-list">
          {notes.map((note) => (
            <NoteRow key={note.id} note={note} />
          ))}
        </div>
      )}
    </div>
  );
};
