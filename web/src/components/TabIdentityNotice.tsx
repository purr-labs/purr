// Thin synchronous gates for the tab's identity notice and the PR error view's
// "Open as @x" choices (spec §7, §8.2, §12). With one identity signed in these
// gates read only the acting answer (`useActing` / `useIdentityChoicesSeen`),
// so the `"multi-identity"` async chunk (`./multiIdentityUi.tsx`) never loads.
import type { ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";

import { failureToast } from "../actions.ts";
import { ApiError } from "../api.ts";
import { useActing, useIdentityChoicesSeen } from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { useUi } from "../store.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";

const Notice = ({ pr, openAsShown }: { pr: PrRefPayload; openAsShown: boolean }): ReactNode => {
  const acting = useActing(pr);
  if (!useIdentityChoicesSeen(acting)) return null;
  const lazyUi = getMultiIdentityLazy();
  return (
    <IdentityUiBoundary lazyId={lazyUi.id}>
      <lazyUi.NoticeBanner
        pr={pr}
        acting={acting}
        openAsShown={openAsShown}
        onFailure={failureToast}
      />
    </IdentityUiBoundary>
  );
};

/**
 * The re-route notice of the PR on screen, if it has one and a choice; else
 * the one-time chip hint. `openAsShown`: the PR error view is offering "Open
 * as @x" (`offersOpenAs`).
 */
export const TabIdentityNotice = ({ openAsShown }: { openAsShown: boolean }): ReactNode => {
  const pr = useUi((state) => state.pr);
  return pr ? <Notice key={prKey(pr)} pr={pr} openAsShown={openAsShown} /> : null;
};

/**
 * Whether the PR error view offers "Open as @x" for `error`: a PR the tab's
 * identity cannot see, or one its org's SAML enforcement refuses to it.
 * `OpenAsChoices` offers only when the acting answer has choices, so with one
 * identity it is the error view's own action alone.
 */
export const offersOpenAs = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.code === "not-found-or-inaccessible" || error.code === "sso-required");

/**
 * The PR error view's "Open as @x", one per other identity, beside its own
 * action (`children`), for a PR the tab's identity cannot see; a candidate
 * that needs SAML authorization for the PR's owner gets "Authorize @x" before
 * its "Open as @x". Without choices (one identity), or for another error, it
 * is `children` alone.
 */
export const OpenAsChoices = ({
  pr,
  offer,
  ssoRequired,
  children,
}: {
  pr: PrRefPayload;
  /** Whether the error is one another identity might not meet (not found, SAML). */
  offer: boolean;
  /** The error is the tab identity's own SAML refusal (its message links to the authorization). */
  ssoRequired?: boolean;
  children: ReactNode;
}): ReactNode => {
  const acting = useActing(pr);
  // `needsAuthorising` is only ever sent beside choices.
  if (!offer || (acting?.choices.length ?? 0) === 0) return children;
  const lazyUi = getMultiIdentityLazy();
  return (
    <IdentityUiBoundary lazyId={lazyUi.id} fallback={children} resetKey={prKey(pr)}>
      <lazyUi.OpenAsChoicesInner
        pr={pr}
        acting={acting}
        onFailure={failureToast}
        ssoRequired={ssoRequired ?? false}
      >
        {children}
      </lazyUi.OpenAsChoicesInner>
    </IdentityUiBoundary>
  );
};
