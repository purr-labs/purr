import { Fragment, type ReactNode } from "react";

import { useUi } from "../store.ts";

const KEYS: Array<[string, string]> = [
  ["j / k", "next / previous file"],
  ["] / [", "next / previous commit"],
  ["r", "toggle reviewed"],
  ["a", "mark every file in this commit reviewed"],
  ["v", "unified / split"],
  ["w", "hide / show whitespace-only changes"],
  ["/", "filter files"],
  ["s", "sync viewed state"],
  ["c", "comment on the focused line"],
  ["⌘↵", "open submit drawer"],
  ["⌘K", "open another pull request"],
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
