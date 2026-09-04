// The sessionless state: a deliberately minimal "no PR open" screen listing
// recent PRs (saved sessions + the cwd repo's open PRs) as plain clickable
// entries. The real searchable selector arrives in a later layer.

import type { ReactNode } from "react";
import type { RecentPr } from "@purr/api-types";

import { openPr } from "../actions.ts";
import { useRecentPrs } from "../queries.ts";

const label = (pr: RecentPr): string =>
  `${pr.owner}/${pr.repo}#${pr.number}${pr.title ? ` — ${pr.title}` : ""}`;

export const Landing = (): ReactNode => {
  const recent = useRecentPrs();
  return (
    <main className="landing">
      <h1>purr</h1>
      <p>No pull request open.</p>
      {recent.isPending && <p>Loading recent pull requests…</p>}
      {recent.isError && <p role="alert">Could not load recent PRs: {recent.error.message}</p>}
      {recent.data &&
        (recent.data.prs.length === 0 ? (
          <p>No recent pull requests. Run purr from a repo, or pass a PR: purr owner/repo#42</p>
        ) : (
          <ul className="landing-list">
            {recent.data.prs.map((pr) => (
              <li key={label(pr)}>
                <button
                  type="button"
                  className="landing-entry"
                  onClick={() => openPr({ owner: pr.owner, repo: pr.repo, number: pr.number })}
                >
                  {label(pr)}
                  {pr.source === "session" && <span className="chip">saved session</span>}
                </button>
              </li>
            ))}
          </ul>
        ))}
    </main>
  );
};
