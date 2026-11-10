import { useMemo, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { createPortal } from "react-dom";
import type { AssigneePayload } from "@purr/api-types";

import { addAssignee, removeAssignee } from "../actions.ts";
import { assigneeKey, useInflight } from "../lib/inflight.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  TooltipPortalContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";
import { useTooltip } from "../lib/useTooltip.ts";
import { cx } from "../lib/cx.ts";
import { Surface } from "../ui/Surface/Surface.tsx";
import { positionStyle } from "../ui/surface.ts";
import { useUi } from "../store.ts";
import { Avatar } from "./Avatar.tsx";
import { PersonPicker } from "./PersonPicker.tsx";
import { Spinner } from "./Spinner.tsx";
import styles from "./AssigneeStrip.module.css";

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
 *
 * The "×" carries a plain `title`, NOT the `<Tooltip>` primitive (adversarial
 * review, C4): `<Tooltip>` makes its trigger's own `focus` open a NESTED
 * tooltip, and `useTooltipNesting` closes every ANCESTOR the instant a
 * nested one opens ("topmost trigger wins" — see `lib/tooltipNesting.ts`).
 * A real click on this button focuses it (the browser's own default action
 * for a button) before `click` ever fires — which opened the nested tip,
 * which closed THIS popover (an interactive dialog, not a passive hover
 * aside) out from under its own child, unmounting the "×" before the click
 * that was supposed to land on it. Nesting is the right call for a
 * decorative trigger stacked under a hoverable ancestor (a PR tab's own
 * close button); it is never right for a control INSIDE an interactive
 * popover the user is actively operating. `aria-label` above already gives
 * this button its accessible name; `title` adds the same text as a plain
 * hover hint, with none of the nested-dismissal machinery.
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
    <li className={styles["assignee-row"]}>
      <span className={styles["assignee-row-login"]}>
        <Avatar login={assignee.login} size={16} />
        <span className={styles["assignee-row-login-text"]}>{assignee.login}</span>
      </span>
      {!locked && (
        // `title` matches `aria-label` exactly (adversarial review, cheap):
        // a sighted mouse user's hover hint and a screen reader's announced
        // name should never say two different things for the same button.
        <button
          type="button"
          className="reviewer-remove-btn"
          title={`Unassign ${assignee.login}`}
          disabled={pending}
          aria-busy={pending || undefined}
          aria-label={`Unassign ${assignee.login}`}
          onClick={() => void removeAssignee(assignee.login)}
        >
          {pending ? <Spinner size="sm" /> : <X size={12} aria-hidden="true" />}
        </button>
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
    <li className={styles["assignee-add-row"]}>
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
  portal = false,
}: {
  assignees: AssigneePayload[];
  /** MERGED/CLOSED PR, or an unknown viewer — see `AssigneeRow`'s doc.
   * Withholds add/remove; rows stay read-only. */
  locked?: boolean;
  portal?: boolean;
}): ReactNode => {
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close, registerPortal } =
    useTooltip({
      hoverDelayMs: 0,
    });
  const descendantAncestors = useTooltipNesting(open, close);

  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      {/* Stays a <span> — see ReviewStatusPill's identical trigger note
          (adversarial review, cheap): same span-holds-a-<div> nesting one
          level up, deliberately left rather than risking `.chip`'s shared
          inline layout across ~24 call sites for a markup-conformance-only
          concern (React builds this DOM directly, never through an HTML
          parser, so nothing breaks at runtime either way). */}
      <span
        ref={triggerRef}
        className={cx("chip", styles["assignee-pill"])}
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
        {open &&
          (() => {
            const popoverNode = (
              <Surface
                kind="popover"
                tone="card"
                as="div"
                id={id}
                ref={tooltipRef}
                role="dialog"
                aria-label="Assignees"
                className={cx(
                  styles["assignee-popover"],
                  position?.above && styles["assignee-popover-above"],
                )}
                style={positionStyle(position)}
              >
                <p className={styles["assignee-popover-heading"]}>Assignees</p>
                <ul className={styles["assignee-popover-list"]}>
                  {assignees.map((assignee) => (
                    <AssigneeRow key={assignee.login} assignee={assignee} locked={locked} />
                  ))}
                  {!locked && (
                    <TooltipPortalContext.Provider value={registerPortal}>
                      <AddAssigneeRow assignees={assignees} />
                    </TooltipPortalContext.Provider>
                  )}
                </ul>
              </Surface>
            );
            return portal ? createPortal(popoverNode, document.body) : popoverNode;
          })()}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};
