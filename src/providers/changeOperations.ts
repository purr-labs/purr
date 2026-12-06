// The one place the server picks the adapter for a change's operations. Every change is a
// GitHub pull request today; when other providers are registered, the choice is made here.

import type { ProviderCapabilities } from "@purr/api-types";
import type { GitHub } from "../github.ts";
import { type GitHubChange, githubChangeOperations } from "./github/operations.ts";
import type { ChangeOperations } from "./operations.ts";

/** The operations on `change` through `gh`, the client serving it, under its column. */
export const changeOperationsFor = (
  gh: GitHub,
  change: GitHubChange,
  capabilities: ProviderCapabilities,
): ChangeOperations => githubChangeOperations(gh, change, capabilities);
