import { useMemo, useState, type ReactNode } from "react";
import type { AssigneePayload } from "@purr/api-types";

import { addAssignee, removeAssignee } from "../actions.ts";
import { assigneeKey, useInflight } from "../lib/inflight.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";
import { useTooltip } from "../lib/useTooltip.ts";
import { useUi } from "../store.ts";
import { Avatar } from "./Avatar.tsx";
import { PersonPicker } from "./PersonPicker.tsx";
import { Spinner } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The single pill's text — `octocat`, `octocat + 2`, or `Assign` when
 * there are none yet (the pill always renders; adding the first assignee
 * has to be reachable from somewhere, same reasoning as `ReviewStatusPill`'s
 * `reviewerPillLabel`). Unlike reviewers, assignees carry no per-person
 * STATE (GitHub's Assignees is a plain set, not a request/response flow),
 * so there's no "viewer's own row" wording to special-case.
 */
export const assigneePillLabel = (assignees: readonly AssigneePayload[]): string => {
  if (assignees.length === 0) return "Assign";
  const [first, ...rest] = assignees;
  return rest.length === 0 ? first!.login : `${first!.login} + ${rest.length}`;
};

/**
 * One popover row: the assignee's login plus a remove ("×") — unlike a
 * reviewer, GitHub's Assignees has no submitted/pending distinction to
 * honor, so every row is removable, EXCEPT while `locked` (a MERGED/CLOSED
 * PR — GitHub 422s an assignee mutation on one — or an unknown viewer, same
 * policy `ReviewerRow` uses).
 */
const AssigneeRow = ({
  assignee,
  locked,
}: {
  assignee: AssigneePayload;
  locked: boolean;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const pending = useInflight(pr ? assigneeKey(pr, assignee.login) : null);
  return (
    <li className="assignee-row">
      <span className="assignee-row-login">
        <Avatar login={assignee.login} size={16} />
        <span className="assignee-row-login-text">{assignee.login}</span>
      </span>
      {!locked && (
        <Tooltip content="Unassign">
          <button
            type="button"
            className="reviewer-remove-btn"
            disabled={pending}
            aria-busy={pending || undefined}
            aria-label={`Unassign ${assignee.login}`}
            onClick={() => void removeAssignee(assignee.login)}
          >
            {pending ? <Spinner size="sm" /> : "×"}
          </button>
        </Tooltip>
      )}
    </li>
  );
};

const AddAssigneeRow = ({ assignees }: { assignees: readonly AssigneePayload[] }): ReactNode => {
  const pr = useUi((state) => state.pr);
  const [pickedLogin, setPickedLogin] = useState<string | null>(null);
  const pending = useInflight(pr && pickedLogin ? assigneeKey(pr, pickedLogin) : null);
  const exclude = useMemo(
    () => new Set(assignees.map((assignee) => assignee.login.toLowerCase())),
    [assignees],
  );
  return (
    <li className="assignee-add-row">
      <PersonPicker
        placeholder="Add assignee…"
        exclude={exclude}
        pending={pending}
        onPick={(login) => {
          setPickedLogin(login);
          void addAssignee(login);
        }}
      />
    </li>
  );
};

/**
 * The header's assignees pill (mirrors `ReviewStatusPill`'s pattern exactly,
 * simpler per-row shape): always exactly one chip, however many assignees —
 * everyone assignable/removable lives in its hover/focus popover. Assignee
 * management is a sanctioned mutation this layer adds, same standing as
 * reviewer management (see the design doc's v2.6 addendum).
 */
export const AssigneeStrip = ({
  assignees,
  locked = false,
}: {
  assignees: AssigneePayload[];
  /** MERGED/CLOSED PR, or an unknown viewer — see `AssigneeRow`'s doc.
   * Withholds add/remove; rows stay read-only. */
  locked?: boolean;
}): ReactNode => {
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close } = useTooltip({
    hoverDelayMs: 0,
  });
  const descendantAncestors = useTooltipNesting(open, close);

  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      <span
        ref={triggerRef}
        className="chip assignee-pill"
        {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
        {...triggerProps}
        aria-describedby={undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        // See ReviewStatusPill's identical `title` doc: a hover title only
        // while the popover itself is closed, so it never competes with the
        // dialog's own content once open.
        title={open ? undefined : "Assignees"}
      >
        {assigneePillLabel(assignees)}
        {open && (
          <span
            id={id}
            ref={tooltipRef}
            role="dialog"
            aria-label="Assignees"
            className={`assignee-popover${position?.above ? " assignee-popover-above" : ""}`}
            style={{
              position: "fixed",
              top: position?.top ?? 0,
              left: position?.left ?? 0,
              visibility: position ? "visible" : "hidden",
            }}
          >
            <p className="assignee-popover-heading">Assignees</p>
            <ul className="assignee-popover-list">
              {assignees.map((assignee) => (
                <AssigneeRow key={assignee.login} assignee={assignee} locked={locked} />
              ))}
              {!locked && <AddAssigneeRow assignees={assignees} />}
            </ul>
          </span>
        )}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};
