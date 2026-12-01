// Thin synchronous gate for the identity chip at the front of the PR capsule
// (spec §8.2, §12). With one identity signed in it reads only the acting answer
// (`useIdentityChoicesSeen`), so the `"multi-identity"` async chunk never loads
// and nothing mounts. Its caller keys it by the tab, so another PR remounts it
// (and its error boundary) whole.
import type { ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";

import { failureToast } from "../actions.ts";
import { useActing, useIdentityChoicesSeen } from "../queries/acting.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";

export const IdentityChip = ({ pr }: { pr: PrRefPayload }): ReactNode => {
  const acting = useActing(pr);
  if (!useIdentityChoicesSeen(acting)) return null;
  const lazyUi = getMultiIdentityLazy();
  return (
    <IdentityUiBoundary lazyId={lazyUi.id}>
      <lazyUi.IdentityChipMenu pr={pr} acting={acting} onFailure={failureToast} />
    </IdentityUiBoundary>
  );
};
