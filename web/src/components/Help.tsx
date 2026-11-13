import { Fragment, type ReactNode } from "react";
import { X } from "lucide-react";

import { Button } from "../ui/Button/Button.tsx";
import { Sheet, SheetHead } from "../ui/Sheet/Sheet.tsx";
import { closeActiveModal, useUi } from "../store.ts";
import styles from "./Help.module.css";

interface KeySection {
  title: string;
  keys: Array<[string, string]>;
}

/**
 * Grouped by where a key applies, not just dumped in one long list — mirrors
 * how the app itself scopes these bindings (a global map in `App.tsx`'s
 * `useKeyboard`, versus the inbox panel's own `onKeyDown`, versus a mouse
 * gesture read straight off a DOM event). "Panels" was dropped as its own
 * section — it named nothing the app itself calls a "panel" and only ever
 * held two keys (search, the review bar), both already app-wide — they live
 * under Global now. Every key here must correspond to a REAL binding — see
 * `Help.test.tsx`, which drives the actual owning component (App, CommitRail,
 * DiffPane, InboxPanel, MarkdownEditor) and fires the actual event for each
 * one, so a removed/renamed/commented-out binding fails loudly there instead
 * of leaving a stale entry (this bit AND a vacuous string-matching test both
 * happened before — see that file's own doc for how the second was found).
 */
export const SECTIONS: KeySection[] = [
  {
    title: "Global",
    keys: [
      ["⌘K", "open another pull request — or paste a PR URL, owner/repo#N, or a number"],
      ["⌫", "in the PR finder, on an empty box: widen the scope chip — repo → owner → everywhere"],
      ["⇥", "in the PR finder, on a highlighted row: narrow the chip to that row's repo"],
      ["?", "this help"],
      ["⌘,", "settings — theme and color vision"],
      ["t", "sessions menu — switch between open pull requests, close one, or reorder them"],
      ["d", "conversation pane — the PR description, comments and timeline, beside the diff"],
      [
        "m",
        "merge box — opens the conversation pane and focuses the merge button (it never merges on its own)",
      ],
      ["s", "search the PR diff or the repo"],
      ["⌘↵ elsewhere", "open the review bar"],
    ],
  },
  {
    title: "Navigation",
    keys: [
      ["j / k", "next / previous file"],
      [
        "] / [",
        "next / previous scope — All changes, Since my review, then each commit (from a range: jump to its last / first commit)",
      ],
      ["⇧click a commit", "select a range of commits, viewed as one combined diff"],
      [
        "⌥⇧↑ / ⌥⇧↓",
        "move the focused session up / down in the sessions menu — the order is remembered",
      ],
      ["⌥⇧←", "remove focused session from group"],
      ["⌥⇧→", "join focused session to group above"],
      ["↑ / ↓ in the sessions menu", "next / previous session (↵ opens it)"],
    ],
  },
  {
    title: "Review navigation",
    keys: [
      ["n / p in the diff", "next / previous unreviewed change — continues into the next file"],
      [
        "g / ⇧G",
        "back / forward through the places jumps took you (n / p, notes, search, the inbox…)",
      ],
      [
        "N left",
        "in a hunk header: how many of its lines are left to review — click to jump to the first",
      ],
    ],
  },
  {
    title: "Files & diff",
    keys: [
      ["r", "toggle reviewed"],
      ["R", "toggle hunk or selected lines reviewed"],
      ["a", "mark every file in this commit reviewed"],
      ["u", "undo your last review action (again to go further back)"],
      ["v", "unified / split"],
      ["f", "single file / folder document view"],
      ["w", "hide / show whitespace-only changes"],
      ["h", "collapse every comment thread / expand the unresolved ones"],
      ["x", "cycle diff context (3 / 12 / all lines)"],
      ["X", "expand or collapse the focused hunk's symbol"],
      ["/", "filter files"],
      ["⇧⌘O", "changed symbols in this file"],
      ["drag / ⇧click line numbers", "select a range of lines for a comment or review mark"],
      ["⌘click / F12", "peek definition of an identifier"],
      ["⌘F", "find in the pane"],
      ["⌘G / ⇧⌘G", "next / previous match"],
    ],
  },
  {
    title: "Comments",
    keys: [
      ["c", "comment on the focused line or selected range"],
      [
        "⌘↵ in a comment box",
        "submit it — the line/file composer adds to (or starts) a pending review; Add single comment posts immediately; a reply, an edit, or the conversation box posts right away",
      ],
      ["l", "note the focused line"],
    ],
  },
  {
    title: "Inbox",
    keys: [
      ["i", "review inbox — respond to feedback thread by thread"],
      ["n / p", "next / previous thread"],
      ["o / ↵", "open the thread's line in the diff (⌘ splits)"],
      ["e", "resolve / unresolve (resolving advances to the next)"],
      ["y in the inbox", "copy a link to the active thread"],
    ],
  },
  {
    title: "PR dashboard",
    keys: [
      ["/ in the dashboard", "focus the dashboard's filter box"],
      ["j / k in the dashboard", "next / previous row"],
      ["1-7", "switch involvement filter (All, Created, Assigned, …)"],
      ["g r", "toggle group by repo"],
      ["y", "copy a link to the active row"],
      ["o", "open the active row on GitHub"],
      ["↵", "open the active row (⇧ opens it in the background)"],
    ],
  },
];

/**
 * The review rules the sheet states above the keymap (spec §7.5). Plain
 * text: keys are named in the keymap below, and a `<kbd>` here would repeat
 * one.
 */
export const RULES: string[] = [
  "Reviewing a line counts in every view.",
  'When a push removes or undoes something you reviewed, All changes lists it under "changed since review" until you review that change.',
  "u undoes your last review action; press it again to go further back.",
];

/**
 * The Help sheet (?): keyboard shortcut reference.
 * Drops from the toolbar as a Base UI Dialog sheet.
 */
export const Help = (): ReactNode => {
  const open = useUi((state) => state.activeModal === "help");

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeActiveModal();
      }}
      variant="help"
      trap="manual"
      aria-label="Help"
    >
      <SheetHead title="Keyboard" className={styles["help-head"]}>
        <Button variant="ghost" aria-label="Close help" onClick={closeActiveModal}>
          <X size={16} aria-hidden="true" />
        </Button>
      </SheetHead>
      <section className={styles["help-rules"]} aria-label="Review rules">
        <ul>
          {RULES.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </section>
      {SECTIONS.map((section) => (
        <section key={section.title} className={styles["help-section"]}>
          <h4>{section.title}</h4>
          <dl>
            {section.keys.map(([key, description]) => (
              <Fragment key={key}>
                <dt>{key}</dt>
                <dd>{description}</dd>
              </Fragment>
            ))}
          </dl>
        </section>
      ))}
    </Sheet>
  );
};
