import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { FileText, X } from "lucide-react";
import { cva, sva } from "styled-system/css";
import type { NotePayload } from "@purr/api-types";

import { Badge, Button, Chip, EmptyState, IconButton, Tooltip, Wrap } from "@/ui";
import { deleteNote, jumpToNote, renameNote } from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { isMiddleClick, isSplitClick } from "../lib/clicks.ts";
import { noteKey, useInflight } from "../lib/inflight.ts";
import { useNotes } from "../queries.ts";
import { useUi } from "../store.ts";
import { ButtonProgress, LoadingLine } from "./Spinner.tsx";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

const notesPanelRecipe = sva({
  slots: [
    "panel",
    "header",
    "title",
    "closeBtn",
    "list",
    "rowEdit",
    "rowMain",
    "jump",
    "rowNote",
    "rowLocation",
    "rowActions",
    "input",
  ],
  base: {
    panel: {
      background: "bg.raised",
      borderStyle: "solid",
      borderColor: "hairline",
      overflowY: "auto",
    },
    header: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      paddingBottom: "4",
    },
    title: {
      fontSize: "body",
      fontWeight: "semibold",
    },
    closeBtn: {
      display: "inline-flex",
    },
    list: {
      display: "flex",
      flexDirection: "column",
      gap: "4",
    },
    rowEdit: {
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border",
      borderRadius: "card",
      paddingBlock: "4",
      paddingInline: "4.5",
      display: "flex",
      flexDirection: "column",
      gap: "3",
    },
    rowMain: {
      display: "flex",
      alignItems: "center",
      gap: "3",
    },
    jump: {
      background: "transparent",
      borderWidth: "0",
      color: "text",
      fontWeight: "semibold",
      cursor: "pointer",
      padding: "0",
      textAlign: "left",
      display: "inline-flex",
      alignItems: "center",
      gap: "2",
      font: "[inherit]",
      "&:disabled": {
        color: "text.muted",
        cursor: "not-allowed",
      },
    },
    rowNote: {
      color: "text.muted",
      fontSize: "caption",
    },
    rowLocation: {
      fontFamily: "mono",
      fontSize: "small",
      color: "text.muted",
      paddingTop: "1",
      display: "flex",
      alignItems: "center",
      gap: "2",
    },
    rowActions: {
      paddingTop: "2",
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-start",
      gap: "2",
      flexWrap: "wrap",
    },
    input: {
      display: "block",
      width: "full",
      font: "[inherit]",
      background: "bg",
      color: "text",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border.muted",
      borderRadius: "control",
      paddingBlock: "2",
      paddingInline: "3",
    },
  },
  variants: {
    inInspector: {
      true: {
        panel: {
          position: "static",
          width: "full",
          height: "full",
          flex: "[1]",
          borderWidth: "0",
          borderRadius: "none",
          boxShadow: "none",
          background: "transparent",
          paddingTop: "4.5",
          paddingBottom: "5",
          paddingInline: "5",
          minHeight: "[0]",
        },
        closeBtn: {
          display: "none",
        },
      },
      false: {
        panel: {
          position: "fixed",
          // oxlint-disable-next-line @pandacss/prefer-token -- 60px top offset clears toolbar below header
          top: "[60px]",
          right: "6",
          bottom: "6",
          width: "[340px]",
          borderWidth: "1px",
          borderRadius: "lg",
          paddingBlock: "5",
          paddingInline: "5.5",
          zIndex: "overlay",
          boxShadow: "pop",
        },
      },
    },
  },
  defaultVariants: {
    inInspector: false,
  },
});

const noteRowRecipe = cva({
  base: {
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border",
    borderRadius: "card",
    paddingBlock: "4",
    paddingInline: "4.5",
    display: "flex",
    flexDirection: "column",
    gap: "1",
  },
  variants: {
    stale: {
      true: {
        opacity: "[0.7]",
      },
      false: {},
    },
  },
  defaultVariants: {
    stale: false,
  },
});

const notesClasses = notesPanelRecipe();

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
    <div className={notesClasses.rowEdit}>
      <input
        {...NO_AUTOCORRECT}
        className={notesClasses.input}
        ref={name}
        defaultValue={note.name}
        maxLength={50}
        placeholder="Name"
        autoFocus
        onKeyDown={onInputKeyDown}
      />
      <input
        className={notesClasses.input}
        ref={body}
        defaultValue={note.note ?? ""}
        placeholder="Note (optional)"
        onKeyDown={onInputKeyDown}
      />
      <Wrap gap="4" justify="end" align="center">
        <Button size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" onClick={save}>
          Save
        </Button>
      </Wrap>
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
    <div className={noteRowRecipe({ stale })}>
      <div className={notesClasses.rowMain}>
        <Tooltip
          content={
            stale
              ? "This note's line no longer exists in any known commit"
              : "Jump to line (ctrl/⌘-click or middle-click to open in a new split)"
          }
        >
          <button
            className={notesClasses.jump}
            disabled={stale}
            onClick={(event) => jumpToNote(note, { split: isSplitClick(event) })}
            onAuxClick={(event) => {
              if (isMiddleClick(event)) jumpToNote(note, { split: true });
            }}
          >
            <FileText size={12} aria-hidden="true" />
            {note.name}
          </button>
        </Tooltip>
        {stale && (
          <Badge tone="neutral" variant="outline" size="sm">
            stale
          </Badge>
        )}
      </div>
      {note.note && <div className={notesClasses.rowNote}>{note.note}</div>}
      <div className={notesClasses.rowLocation}>
        {note.resolved ? `${note.resolved.path}:${note.line}` : `line ${note.line}`}{" "}
        <Chip>{note.side.toLowerCase()}</Chip>
      </div>
      <div className={notesClasses.rowActions}>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => setEditing(true)}
        >
          <ButtonProgress busy={busy} idleLabel="Edit" busyLabel="Saving…" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void deleteNote(note.id)}
        >
          <ButtonProgress busy={busy} idleLabel="Delete" busyLabel="Working…" />
        </Button>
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
  inInspector = false,
}: {
  open?: boolean;
  onClose?: () => void;
  inInspector?: boolean;
} = {}): ReactNode => {
  const storeOpen = useUi((state) => state.notesPanelOpen);
  const open = openProp ?? storeOpen;
  const { data, isPending, isError, error } = useNotes();
  const handleClose = onClose ?? (() => useUi.setState({ notesPanelOpen: false }));
  if (!open) return null;
  const notes = data?.notes ?? [];
  const classes = notesPanelRecipe({ inInspector });
  return (
    <div data-notes-panel="" className={classes.panel}>
      <header className={classes.header}>
        <div role="heading" aria-level={3} className={classes.title}>
          Notes
        </div>
        <div className={classes.closeBtn}>
          <IconButton
            variant="ghost"
            icon={<X size={16} aria-hidden="true" />}
            aria-label="Close notes"
            onClick={handleClose}
          />
        </div>
      </header>
      {isPending && (
        <EmptyState compact>
          <LoadingLine text="Loading…" />
        </EmptyState>
      )}
      {isError && (!isSnapshotChangedError(error) || !data) && (
        <EmptyState compact>
          {isSnapshotChangedError(error) ? SNAPSHOT_CHANGED_NOTICE : "Could not load notes"}
        </EmptyState>
      )}
      {!isPending &&
        (!isError || (isSnapshotChangedError(error) && Boolean(data))) &&
        notes.length === 0 && (
          <EmptyState compact>No notes yet — note a line from the diff gutter.</EmptyState>
        )}
      {(!isError || (isSnapshotChangedError(error) && Boolean(data))) && (
        <div className={classes.list}>
          {notes.map((note) => (
            <NoteRow key={note.id} note={note} />
          ))}
        </div>
      )}
    </div>
  );
};
