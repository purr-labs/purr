import { useRef, useState, type ReactNode } from "react";
import type { LabelPayload } from "@purr/api-types";

import { deleteLabel, jumpToLabel, renameLabel } from "../actions.ts";
import { isMiddleClick, isSplitClick } from "../lib/clicks.ts";
import { labelKey, useInflight } from "../lib/inflight.ts";
import { useLabels } from "../queries.ts";
import { useUi } from "../store.ts";
import { ButtonProgress, LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** One label's editable name/note, toggled by an Edit button. */
const LabelEditor = ({ label, onDone }: { label: LabelPayload; onDone: () => void }): ReactNode => {
  const name = useRef<HTMLInputElement>(null);
  const note = useRef<HTMLInputElement>(null);
  const save = (): void => {
    const nextName = name.current?.value.trim() ?? "";
    const nextNote = note.current?.value.trim() ?? "";
    onDone();
    if (!nextName) return;
    const patch: { name?: string; note?: string } = {};
    if (nextName !== label.name) patch.name = nextName;
    if (nextNote !== (label.note ?? "")) patch.note = nextNote;
    if (Object.keys(patch).length > 0) void renameLabel(label.id, patch);
  };
  return (
    <div className="label-row-edit">
      <input ref={name} defaultValue={label.name} maxLength={50} placeholder="Name" autoFocus />
      <input ref={note} defaultValue={label.note ?? ""} placeholder="Note (optional)" />
      <div className="row">
        <button className="btn" onClick={onDone}>
          Cancel
        </button>
        <button className="btn btn-primary" onClick={save}>
          Save
        </button>
      </div>
    </div>
  );
};

const LabelRow = ({ label }: { label: LabelPayload }): ReactNode => {
  const [editing, setEditing] = useState(false);
  // Rename and delete share this row's key: the editor closes as soon as Save is
  // clicked, so both buttons carry the pending state until the write lands (and
  // a second Delete can't be issued while the first is running).
  const busy = useInflight(labelKey(label.id));
  const stale = label.resolved === null;
  if (editing) return <LabelEditor label={label} onDone={() => setEditing(false)} />;
  return (
    <div className={`label-row ${stale ? "stale" : ""}`}>
      <div className="label-row-main">
        <Tooltip
          content={
            stale
              ? "This label's line no longer exists in any known commit"
              : "Jump to line (ctrl/⌘-click or middle-click to open in a new split)"
          }
        >
          <button
            className="label-jump"
            disabled={stale}
            onClick={(event) => jumpToLabel(label, { split: isSplitClick(event) })}
            onAuxClick={(event) => {
              if (isMiddleClick(event)) jumpToLabel(label, { split: true });
            }}
          >
            🏷 {label.name}
          </button>
        </Tooltip>
        {stale && <span className="chip outdated-chip">stale</span>}
      </div>
      {label.note && <div className="label-row-note">{label.note}</div>}
      <div className="label-row-location">
        {label.resolved ? `${label.resolved.path}:${label.line}` : `line ${label.line}`}{" "}
        <span className="chip">{label.side.toLowerCase()}</span>
      </div>
      <div className="row">
        <button
          className="btn btn-ghost"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => setEditing(true)}
        >
          <ButtonProgress busy={busy} idleLabel="Edit" busyLabel="Saving…" />
        </button>
        <button
          className="btn btn-ghost"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void deleteLabel(label.id)}
        >
          <ButtonProgress busy={busy} idleLabel="Delete" busyLabel="Working…" />
        </button>
      </div>
    </div>
  );
};

/**
 * Every purr-local label in the PR — reachable from the header from any
 * scope or open file. Clicking a resolved label switches scope (if needed),
 * opens its file, and flashes its line; a stale label (no known blob match)
 * shows a "stale" badge with the jump disabled.
 */
export const LabelsPanel = (): ReactNode => {
  const open = useUi((state) => state.labelsPanelOpen);
  const { data, isPending, isError } = useLabels();
  if (!open) return null;
  const labels = data?.labels ?? [];
  return (
    <div className="labels-panel">
      <header>
        <h3>Labels</h3>
        <button
          className="btn btn-ghost"
          onClick={() => useUi.setState({ labelsPanelOpen: false })}
        >
          ×
        </button>
      </header>
      {isPending && <LoadingLine text="Loading…" className="empty" />}
      {isError && <div className="empty">Could not load labels</div>}
      {!isPending && !isError && labels.length === 0 && (
        <div className="empty">No labels yet — label a line from the diff gutter.</div>
      )}
      <div className="label-list">
        {labels.map((label) => (
          <LabelRow key={label.id} label={label} />
        ))}
      </div>
    </div>
  );
};
