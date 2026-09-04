// A plain-text typeahead over the repo's mentionable users, for the
// reviewer/assignee popovers' "Add…" row. Deliberately NOT a re-use of
// `useMentionAutocomplete` (MentionAutocomplete.tsx): that hook attaches
// native listeners to a `<textarea>` and triggers on a typed `@` inside
// prose, neither of which applies to a plain "type a name, pick a person"
// input. What IS reused is the data layer underneath it — `useMentionable`
// (the same `/mentionable` query every composer already shares, so this adds
// no new `gh` call) and `mentions.ts`'s pure `filterMentionCandidates`/
// `dedupeMentionCandidates` helpers — so ranking/dedup logic has exactly one
// implementation, not two that could drift.

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { MentionableUser } from "@purr/api-types";

import { pushDismissible } from "../lib/dismissStack.ts";
import { dedupeMentionCandidates, filterMentionCandidates } from "../lib/mentions.ts";
import { useMentionable } from "../queries.ts";

export const PersonPicker = ({
  placeholder,
  exclude,
  onPick,
  pending,
}: {
  placeholder: string;
  /** Logins (any case) never offered — already a reviewer/assignee, etc. */
  exclude: ReadonlySet<string>;
  onPick: (login: string) => void;
  pending: boolean;
}): ReactNode => {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  // Fetches on first focus, same "don't pay for a popup nobody opens"
  // deferral `useMentionAutocomplete` uses — not on mount.
  const pool = useMentionable("", open);
  const candidates = useMemo(() => {
    const deduped = dedupeMentionCandidates(pool.data?.users ?? []).filter(
      (user) => !exclude.has(user.login.toLowerCase()),
    );
    return filterMentionCandidates(deduped, query);
  }, [pool.data, query, exclude]);

  const pick = (user: MentionableUser): void => {
    setQuery("");
    setOpen(false);
    onPick(user.login);
  };

  // Registers the candidate list itself with the shared dismiss stack while
  // it's open, rather than handling Escape locally: `dismissStack`'s own
  // listener sits on `document` at the CAPTURE phase, which runs before the
  // event ever reaches this input's (bubble-phase, React-delegated)
  // `onKeyDown` — a local `stopPropagation()` inside that handler is dead
  // code, since the event has already been fully handled (and
  // `stopPropagation`+`preventDefault`'d) by `dismissStack` before it gets
  // here. Registering here means Escape peels this list off FIRST (it opens
  // after, so it's pushed after, so it's topmost) and only a SECOND Escape
  // reaches the popover this input lives inside — same one-layer-at-a-time
  // contract every other nested dismissible in the app follows.
  // Gated on the SAME condition the dropdown itself renders under (open AND
  // at least one candidate) — registering while `open` is true but nothing
  // is actually visible would swallow an Escape meant for the popover this
  // input lives inside, requiring a phantom extra press.
  const listVisible = open && candidates.length > 0;
  useEffect(() => {
    if (!listVisible) return undefined;
    return pushDismissible(() => setOpen(false));
  }, [listVisible]);

  return (
    <div className="person-picker">
      <input
        type="text"
        className="person-picker-input"
        placeholder={placeholder}
        value={query}
        disabled={pending}
        aria-busy={pending || undefined}
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          // Enter picks the top match — same "first match wins" shortcut the
          // mention popup uses, just without the `@`-trigger machinery.
          // Escape is NOT handled here — see the `pushDismissible` effect
          // above for why a local handler can never even run.
          if (event.key === "Enter") {
            const top = candidates[0];
            if (top) {
              event.preventDefault();
              pick(top);
            }
          }
        }}
        // A blur that isn't the result of clicking an option closes the list;
        // options use onMouseDown+preventDefault (below) so a click on one
        // never blurs the input first and races this close.
        onBlur={() => setOpen(false)}
      />
      {listVisible && (
        <ul className="person-picker-list" role="listbox" aria-label={placeholder}>
          {candidates.map((user) => (
            <li key={user.login} role="option" aria-selected={false}>
              <button
                type="button"
                className="person-picker-option"
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(user);
                }}
              >
                <span className="person-picker-login">@{user.login}</span>
                {user.name && <span className="person-picker-name">{user.name}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
