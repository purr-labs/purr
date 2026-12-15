// Thin synchronous gate for the identity chip at the front of the PR capsule
// (spec §8.2, §12). With one identity signed in it reads only the acting answer
// (`useIdentityChoicesSeen`), so the `"multi-identity"` async chunk never loads
// and nothing mounts. Its caller keys it by the tab, so another PR remounts it
// (and its error boundary) whole.
import { useContext, type ReactNode } from "react";
import type { PrActingPayload } from "@purr/api-types";

import { failureToast } from "../actions.ts";
import { ActivePrActingContext, useActing, useIdentityChoicesSeen } from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";

import type { PrTab } from "../lib/prRef.ts";
const IdentityChipView = ({
  pr,
  acting,
}: {
  pr: PrTab;
  acting: PrActingPayload | undefined;
}): ReactNode => {
  if (!useIdentityChoicesSeen(acting)) return null;
  const lazyUi = getMultiIdentityLazy();
  return (
    <IdentityUiBoundary lazyId={lazyUi.id}>
      <lazyUi.IdentityChipMenu pr={pr} acting={acting} onFailure={failureToast} />
    </IdentityUiBoundary>
  );
};

const IdentityChipStandalone = ({ pr }: { pr: PrTab }): ReactNode => {
  const acting = useActing(pr);
  return <IdentityChipView pr={pr} acting={acting} />;
};

export const IdentityChip = ({ pr }: { pr: PrTab }): ReactNode => {
  const active = useContext(ActivePrActingContext);
  if (active !== null && (active.ref === pr || active.pr === prKey(pr))) {
    return <IdentityChipView pr={pr} acting={active.acting} />;
  }
  return <IdentityChipStandalone pr={pr} />;
};
