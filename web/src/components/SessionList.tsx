import type { ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";

import { openPr } from "../actions.ts";
import { prTabKey, useUi } from "../store.ts";

const formatRef = (tab: PrRefPayload): string => `${tab.owner}/${tab.repo}#${tab.number}`;

export const SessionList = (): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const identities = useUi((state) => state.identities);

  if (tabs.length === 0) {
    return null;
  }

  return (
    <section className="session-list" aria-label="Open sessions">
      <div className="session-list-header">
        <h2 className="session-list-heading">Open sessions ({tabs.length})</h2>
      </div>
      <div className="session-list-items" role="list">
        {tabs.map((tab) => {
          const key = prTabKey(tab);
          const identity = identities[key];
          const title = identity?.title;
          const refText = formatRef(tab);
          const ariaLabel = title ? `${refText} — ${title}` : refText;

          return (
            <div key={key} role="listitem">
              <button
                type="button"
                className="session-list-row"
                aria-label={ariaLabel}
                onClick={() => openPr(tab, identity)}
              >
                <span className="session-list-row-info">
                  <span className="session-list-row-ref">{refText}</span>
                  {title && <span className="session-list-row-title">{title}</span>}
                </span>
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
};
