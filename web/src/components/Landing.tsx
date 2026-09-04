// The sessionless state: the PR selector is the landing page's main UI.
// With an empty query it lists recents (saved sessions + the cwd repo's open
// PRs); typing searches everything gh can see.

import type { ReactNode } from "react";

import { PrSelector } from "./PrSelector.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";

export const Landing = (): ReactNode => (
  <main className="landing">
    <div className="landing-head">
      <h1>purr</h1>
      <ThemeToggle />
    </div>
    <p>No pull request open.</p>
    <PrSelector variant="inline" />
  </main>
);
