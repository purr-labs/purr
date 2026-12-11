// The change a test's Viewed pushes go to: a GitHub pull request bound to `id`.

import type { ProviderCapabilities } from "@purr/api-types";
import { PROVIDER_COLUMNS } from "../../src/providers/capabilities.ts";
import type { ViewedTarget } from "../../src/viewedSync.ts";

export const viewedTarget = (
  id: string,
  capabilities: ProviderCapabilities = PROVIDER_COLUMNS.github,
): ViewedTarget => ({ change: { repo: "o/r", number: 1, id }, capabilities });
