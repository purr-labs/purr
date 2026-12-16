// What a pull request's state may change to, as this viewer: the one decision behind the state
// badge's menu and the merge box's "Ready for review". The client only renders it.

import type { PrGithubState, ProviderCapabilities, StateAction } from "@purr/api-types";

export interface StateFacts {
  state: PrGithubState;
  isDraft: boolean;
  /**
   * Whether the viewer may edit the change (GitHub's `viewerCanUpdate`: its author, or anyone
   * with write access). Unknown offers: the provider refuses what the viewer may not do.
   */
  viewerCanUpdate: boolean | undefined;
}

/** The state changes offered for `facts`, each only where `capabilities` has its feature. */
export const stateActionsOf = (
  { state, isDraft, viewerCanUpdate }: StateFacts,
  capabilities: ProviderCapabilities,
): StateAction[] => {
  if (viewerCanUpdate === false) return [];
  const actions: StateAction[] = [];
  if (state === "OPEN") {
    if (capabilities.draftEdits) actions.push(isDraft ? "mark-ready" : "convert-to-draft");
    if (capabilities.closeReopen) actions.push("close");
  } else if (state === "CLOSED" && capabilities.closeReopen) {
    actions.push("reopen");
  }
  return actions;
};
