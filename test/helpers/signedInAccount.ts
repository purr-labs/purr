import { fakeAccount } from "./fakeGitHubEngine.ts";

/**
 * octocat on github.com, for a poller whose test is about something else. The sign-in is over
 * before the poller is made: settling later, it would reset the poller as an account change does.
 */
export const signedInAccount = fakeAccount();
await signedInAccount.ready;
