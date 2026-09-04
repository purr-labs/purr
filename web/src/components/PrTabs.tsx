// The repo-level tab strip: one tab per open PR. Deliberately a plain tab
// bar, not Dockview — PR tabs never split or float, and a fixed strip is the
// clearer UX; Dockview earns its keep at the PR level (see PrDock). Clicking
// a tab re-activates that PR with the exact UI state it was left in; closing
// one drops its state (openTab/closeTab in the store).

import type { ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";

import { openPr } from "../actions.ts";
import { samePrRef } from "../lib/hash.ts";
import { closeTab, useUi } from "../store.ts";

const label = ({ repo, number }: PrRefPayload): string => `${repo}#${number}`;

const title = ({ owner, repo, number }: PrRefPayload): string => `${owner}/${repo}#${number}`;

export const PrTabs = (): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const pr = useUi((state) => state.pr);
  if (tabs.length === 0) return null;
  return (
    <nav className="pr-tabs" aria-label="Open pull requests">
      {tabs.map((tab) => (
        <div
          key={title(tab)}
          role="tab"
          aria-selected={samePrRef(tab, pr)}
          className={`pr-tab${samePrRef(tab, pr) ? " active" : ""}`}
          title={title(tab)}
          onClick={() => openPr(tab)}
          onAuxClick={(event) => {
            if (event.button === 1) closeTab(tab);
          }}
        >
          <span className="pr-tab-label">{label(tab)}</span>
          <button
            type="button"
            className="pr-tab-close"
            title={`Close ${title(tab)}`}
            onClick={(event) => {
              event.stopPropagation();
              closeTab(tab);
            }}
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        className="pr-tab-add"
        title="Open another PR (⌘K)"
        onClick={() => useUi.setState({ selectorOpen: true })}
      >
        +
      </button>
    </nav>
  );
};
