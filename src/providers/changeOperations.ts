// The one place the server picks the adapter for a change's operations. Every change is a
// GitHub pull request today; when other providers are registered, the choice is made here.

import type { ProviderCapabilities } from "@purr/api-types";
import type { GitHub } from "../github.ts";
import {
  type GitHubChange,
  type GitHubDiffPosition,
  githubChangeOperations,
} from "./github/operations.ts";
import type { ChangeOperations } from "./operations.ts";

/**
 * The operations on `change` through `gh`, the client serving it, under its column.
 * `diffPosition` reads positions in the change's diff from purr's clone of it, where one is open.
 */
export const changeOperationsFor = (
  gh: GitHub,
  change: GitHubChange,
  capabilities: ProviderCapabilities,
  diffPosition?: GitHubDiffPosition,
): ChangeOperations => githubChangeOperations(gh, change, capabilities, diffPosition);
