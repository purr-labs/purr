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

import { useMemo, useState, type ReactNode } from "react";
import type { MentionableUser } from "@purr/api-types";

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
          if (event.key === "Enter") {
            const top = candidates[0];
            if (top) {
              event.preventDefault();
              pick(top);
            }
            return;
          }
          if (event.key === "Escape") {
            event.stopPropagation();
            setOpen(false);
          }
        }}
        // A blur that isn't the result of clicking an option closes the list;
        // options use onMouseDown+preventDefault (below) so a click on one
        // never blurs the input first and races this close.
        onBlur={() => setOpen(false)}
      />
      {open && candidates.length > 0 && (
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
