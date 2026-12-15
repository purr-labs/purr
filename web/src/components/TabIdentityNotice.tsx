// Thin synchronous gates for the tab's identity notice and the PR error view's
// "Open as @x" choices (spec §7, §8.2, §12). With one identity signed in these
// gates read only the acting answer (`useActing` / `useIdentityChoicesSeen`),
// so the `"multi-identity"` async chunk (`./multiIdentityUi.tsx`) never loads.
import { useContext, type ReactNode } from "react";
import type { PrActingPayload } from "@purr/api-types";

import { failureToast } from "../actions.ts";
import { ApiError } from "../api.ts";
import { ActivePrActingContext, useActing, useIdentityChoicesSeen } from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { useUi } from "../store.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";

import type { PrTab } from "../lib/prRef.ts";
const NoticeView = ({
  pr,
  acting,
  openAsShown,
}: {
  pr: PrTab;
  acting: PrActingPayload | undefined;
  openAsShown: boolean;
}): ReactNode => {
  // A refused keychain has its Try again even with no other identity to choose.
  if (!useIdentityChoicesSeen(acting) && acting?.keychainRefused === undefined) return null;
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

const NoticeStandalone = ({ pr, openAsShown }: { pr: PrTab; openAsShown: boolean }): ReactNode => {
  const acting = useActing(pr);
  return <NoticeView pr={pr} acting={acting} openAsShown={openAsShown} />;
};

const Notice = ({ pr, openAsShown }: { pr: PrTab; openAsShown: boolean }): ReactNode => {
  const active = useContext(ActivePrActingContext);
  if (active !== null && (active.ref === pr || active.pr === prKey(pr))) {
    return <NoticeView pr={pr} acting={active.acting} openAsShown={openAsShown} />;
  }
  return <NoticeStandalone pr={pr} openAsShown={openAsShown} />;
};

/**
 * The re-route notice of the PR on screen, if it has one and a choice, below
 * the keychain refusal of its pinned identity, if any; else the one-time chip
 * hint. `openAsShown`: the PR error view is offering "Open as @x"
 * (`offersOpenAs`), which then names the refusal itself.
 */
export const TabIdentityNotice = ({ openAsShown }: { openAsShown: boolean }): ReactNode => {
  const pr = useUi((state) => state.pr);
  return pr && pr.needsAccount !== false ? (
    <Notice key={prKey(pr)} pr={pr} openAsShown={openAsShown} />
  ) : null;
};

/**
 * Whether the PR error view offers "Open as @x" for `error`: a PR the tab's
 * identity cannot see, one its org's SAML enforcement refuses to it, or one
 * whose pinned identity is signed out (`identity-signed-out`; when its
 * keychain refused, the view also names that with Try again). `OpenAsChoices`
 * offers only when the acting answer has choices, so with one identity it is
 * the error view's own action alone (one identity never answers
 * `identity-signed-out`).
 */
export const offersOpenAs = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.code === "not-found-or-inaccessible" ||
    error.code === "sso-required" ||
    error.code === "identity-signed-out");

/**
 * The PR error view's "Open as @x", one per other identity, beside its own
 * action (`children`), for a PR the tab's identity cannot see; a candidate
 * that needs SAML authorization for the PR's owner gets "Authorize @x" before
 * its "Open as @x"; a pinned identity whose keychain refused
 * (`acting.keychainRefused`) gets its Try again first, in place of
 * `children`. Without choices or a refusal (one identity), or for another
 * error, it is `children` alone.
 */
export const OpenAsChoices = ({
  pr,
  offer,
  ssoRequired,
  children,
}: {
  pr: PrTab;
  /** Whether the error is one another identity might not meet (not found, SAML, signed out). */
  offer: boolean;
  /** The error is the tab identity's own SAML refusal (its message links to the authorization). */
  ssoRequired?: boolean;
  children: ReactNode;
}): ReactNode => {
  const acting = useActing(pr);
  // `needsAuthorising` is only ever sent beside choices; a refused keychain needs none.
  if (!offer || ((acting?.choices.length ?? 0) === 0 && acting?.keychainRefused === undefined)) {
    return children;
  }
  const lazyUi = getMultiIdentityLazy();
  return (
    <IdentityUiBoundary lazyId={lazyUi.id} fallback={children} resetKey={prKey(pr)}>
      {/* One mount per PR: the refusal copy it holds as first shown is that PR's. */}
      <lazyUi.OpenAsChoicesInner
        key={prKey(pr)}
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
