import { Fragment, type ReactNode } from "react";

import { useUi } from "../store.ts";

const KEYS: Array<[string, string]> = [
  ["j / k", "next / previous file"],
  ["] / [", "next / previous commit (from a range: jump to its last / first commit)"],
  ["⇧click a commit", "select a range of commits, viewed as one combined diff"],
  ["r", "toggle reviewed"],
  ["a", "mark every file in this commit reviewed"],
  ["v", "unified / split"],
  ["f", "single file / folder document view"],
  ["w", "hide / show whitespace-only changes"],
  ["x", "cycle diff context (3 / 12 / all lines)"],
  ["/", "filter files"],
  ["c", "comment on the focused line or selected range"],
  ["drag / ⇧click line numbers", "select a range of lines for a multi-line comment"],
  [
    "⌘↵ in a comment box",
    "submit it — the line/file composer adds to (or starts) a pending review; Add single comment posts immediately; a reply, an edit, or the conversation box posts right away",
  ],
  ["l", "label the focused line"],
  ["s", "search the PR diff or the repo"],
  ["i", "review inbox — respond to feedback thread by thread"],
  ["n / p", "in the inbox: next / previous thread"],
  ["o / ↵", "in the inbox: open the thread's line in the diff (⌘ splits)"],
  ["e", "in the inbox: resolve / unresolve (resolving advances to the next)"],
  ["⌘↵ elsewhere", "open the review bar"],
  [
    "⌘K",
    "open another pull request — repo/text scopes the search (purr/whitespace), or paste a PR URL, owner/repo#N, or a number",
  ],
  ["?", "this help"],
];

export const Help = (): ReactNode => {
  const open = useUi((state) => state.helpOpen);
  if (!open) return null;
  return (
    <div className="help">
      <h3>Keyboard</h3>
      <dl>
        {KEYS.map(([key, description]) => (
          <Fragment key={key}>
            <dt>{key}</dt>
            <dd>{description}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
};
