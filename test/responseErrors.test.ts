import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bodyOf,
  commandExitMessage,
  commandNameOf,
  REPO_MISSING_MESSAGE,
  responseError,
} from "../src/responseErrors.ts";
import { routeScopeOf } from "../src/errorAnswers.ts";
import { AccountChangedError, SignedOutError } from "../src/account/account.ts";
import { SettingsUnreadableError } from "../src/account/appCredential.ts";
import { CredentialLockBusyError } from "../src/account/credentialLock.ts";
import { AccountNotWritableError } from "../src/githubTransport.ts";
import {
  GitHubAbortError,
  GitHubApiError,
  GitHubNetworkError,
  GitHubTimeoutError,
  RepositoryMovedError,
  SubjectNotFoundError,
} from "../src/githubErrors.ts";
import { GitError, RepoMissingError } from "../src/git.ts";
import { DisposedError } from "../src/cache.ts";
import { UnknownIdentityError } from "../src/identityContexts.ts";

void test("commandExitMessage formats ENOENT, numeric exit codes, and non-ENOENT string codes", () => {
  assert.equal(commandExitMessage("gh", { code: "EACCES" }), "gh exited EACCES");
  assert.equal(commandExitMessage(undefined, { code: "EACCES" }), "command failed");
  assert.equal(commandExitMessage("gh", { code: "ENOENT" }), "gh not found");
  assert.equal(commandExitMessage(undefined, { code: "ENOENT" }), "command not found");
  assert.equal(commandExitMessage("gh", { status: 128 }), "gh exited 128");
  assert.equal(commandExitMessage("git", { code: 1 }), "git exited 1");
  assert.equal(commandExitMessage(undefined, { status: 1 }), "command failed");
  assert.equal(commandExitMessage("gh", {}), "command failed");
});

void test("commandNameOf extracts binary basename across invocation fields", () => {
  assert.equal(commandNameOf({ cmd: "git rev-parse HEAD" }), "git");
  assert.equal(commandNameOf({ command: "/usr/bin/gh pr view" }), "gh");
  assert.equal(commandNameOf({ spawnfile: "C:\\bin\\git.exe" }), "git.exe");
  assert.equal(commandNameOf({ file: "/bin/sh" }), "sh");
  assert.equal(commandNameOf({}), undefined);
  assert.equal(commandNameOf({ cmd: "   " }), undefined);
});

void test("responseError extracts command from syscall when invocation fields are absent", () => {
  const err = Object.assign(new Error("spawn git ENOENT"), {
    code: "ENOENT",
    syscall: "spawn git",
  });
  assert.equal(responseError(err).message, "git not found");
});

void test("responseError maps GitHub errors to structured messages", () => {
  const apiErr = new GitHubApiError("Not Found", {
    status: 404,
    headers: new Headers(),
    body: { message: "Not Found" },
  });
  assert.deepEqual(responseError(apiErr), {
    status: 404,
    message: "Not Found",
  });

  const netErr = new GitHubNetworkError("connection refused");
  assert.deepEqual(responseError(netErr), {
    status: 503,
    message: "connection refused",
  });

  const timeoutErr = new GitHubTimeoutError("timed out");
  assert.deepEqual(responseError(timeoutErr), {
    status: 504,
    message: "timed out",
  });

  const abortErr = new GitHubAbortError("aborted");
  assert.deepEqual(responseError(abortErr), {
    status: 500,
    message: "aborted",
  });
});

void test("responseError keeps an unclassified GitHub status a retryable 500", () => {
  for (const status of [401, 409, 410]) {
    const apiErr = new GitHubApiError("Bad credentials", {
      status,
      headers: new Headers(),
      body: { message: "Bad credentials" },
    });
    assert.equal(responseError(apiErr).status, 500, String(status));
  }
});

void test("PAT hints: source token derives hint from route scope", () => {
  const err403 = new GitHubApiError("Resource not accessible by personal access token", {
    status: 403,
    headers: new Headers(),
    body: { message: "Resource not accessible by personal access token" },
  });

  const respWritePr = responseError(err403, {
    accountHost: null,
    accountSource: "token",
    scope: "write:prs",
  });
  assert.equal(respWritePr.status, 403);
  assert.equal(respWritePr.code, "forbidden");
  assert.equal(respWritePr.hint, "pull requests write");

  const respWriteContents = responseError(err403, {
    accountHost: null,
    accountSource: "token",
    scope: "write:contents",
  });
  assert.equal(respWriteContents.status, 403);
  assert.equal(respWriteContents.code, "forbidden");
  assert.equal(respWriteContents.hint, "contents write");

  const respReadPr = responseError(err403, {
    accountHost: null,
    accountSource: "token",
    scope: "read:prs",
  });
  assert.equal(respReadPr.status, 403);
  assert.equal(respReadPr.code, "forbidden");
  assert.equal(respReadPr.hint, "pull requests read");

  const respReadContents = responseError(err403, {
    accountHost: null,
    accountSource: "token",
    scope: "read:contents",
  });
  assert.equal(respReadContents.status, 403);
  assert.equal(respReadContents.code, "forbidden");
  assert.equal(respReadContents.hint, "contents read");

  const respDefault = responseError(err403, { accountHost: null, accountSource: "token" });
  assert.equal(respDefault.status, 403);
  assert.equal(respDefault.code, "forbidden");
  assert.equal(respDefault.hint, "contents read");

  const respGh = responseError(err403, {
    accountHost: null,
    accountSource: "gh",
    scope: "write:prs",
  });
  assert.equal(respGh.status, 403);
  assert.equal(respGh.code, "forbidden");
  assert.equal(respGh.hint, undefined);
});

void test("routeScopeOf maps HTTP method and pathname to route scope", () => {
  assert.equal(
    routeScopeOf({ method: "POST" }, new URL("http://localhost/api/pr/123/merge")),
    "write:contents",
  );
  assert.equal(
    routeScopeOf({ method: "PUT" }, new URL("http://localhost/api/pr/123/merge")),
    "write:contents",
  );
  // Both write to branches (force-pushes for a rebase), like a merge.
  assert.equal(
    routeScopeOf({ method: "POST" }, new URL("http://localhost/api/pr/123/merge/update-branch")),
    "write:contents",
  );
  assert.equal(
    routeScopeOf({ method: "POST" }, new URL("http://localhost/api/pr/123/merge/rebase-stack")),
    "write:contents",
  );
  assert.equal(
    routeScopeOf({ method: "POST" }, new URL("http://localhost/api/pr/123/comment")),
    "write:prs",
  );
  assert.equal(
    routeScopeOf({ method: "DELETE" }, new URL("http://localhost/api/pr/123/review")),
    "write:prs",
  );
  assert.equal(
    routeScopeOf({ method: "GET" }, new URL("http://localhost/api/pr/123")),
    "read:contents",
  );
  assert.equal(
    routeScopeOf({ method: "HEAD" }, new URL("http://localhost/api/pr/123")),
    "read:contents",
  );
});

void test("PAT hints: source token gets repository access hint on PR 404/NOT_FOUND", () => {
  const err404 = new GitHubApiError("Not Found", {
    status: 404,
    headers: new Headers(),
    body: { message: "Not Found" },
  });

  const respToken = responseError(err404, {
    accountHost: null,
    accountSource: "token",
    isPr: true,
    login: "octocat",
  });
  assert.equal(respToken.status, 404);
  assert.equal(respToken.code, "not-found-or-inaccessible");
  assert.equal(respToken.message, "doesn't exist, or @octocat can't see it");
  assert.equal(respToken.hint, "repository access");

  const respGh = responseError(err404, {
    accountHost: null,
    accountSource: "gh",
    isPr: true,
    login: "octocat",
  });
  assert.equal(respGh.status, 404);
  assert.equal(respGh.code, "not-found-or-inaccessible");
  assert.equal(respGh.message, "doesn't exist, or @octocat can't see it");
  assert.equal(respGh.hint, undefined);
});

void test("bodyOf pins exact JSON wire bodies for every error class/code", () => {
  // 1. SignedOutError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new SignedOutError()))),
    JSON.stringify({ error: "signed out", message: "signed out", code: "signed-out" }),
  );

  // 2. AccountChangedError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new AccountChangedError()))),
    JSON.stringify({
      error: "account changed",
      message: "account changed",
      code: "account-changed",
    }),
  );

  // 3. AccountNotWritableError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new AccountNotWritableError()))),
    JSON.stringify({
      error: "account is unverified",
      message: "account is unverified",
      code: "account-unverified",
    }),
  );

  // 4. RepositoryMovedError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new RepositoryMovedError()))),
    JSON.stringify({
      error: "repository moved",
      message: "repository moved",
      code: "repository-moved",
    }),
  );

  // 5. RepoMissingError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new RepoMissingError()))),
    JSON.stringify({ error: REPO_MISSING_MESSAGE, message: REPO_MISSING_MESSAGE }),
  );

  // 6. GitError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new GitError(["status"], 128, "fatal: bad object")))),
    JSON.stringify({
      error: "git exited 128",
      message: "git exited 128",
      detail: "a commit or file purr needs is missing from the local clone",
    }),
  );

  // 7. sso-required
  const ssoErr = new GitHubApiError("SSO required", {
    status: 403,
    headers: new Headers({
      "x-github-sso": "required; url=https://github.com/orgs/my-org/sso?x=1",
    }),
    body: { message: "SSO required" },
  });
  assert.equal(
    JSON.stringify(bodyOf(responseError(ssoErr, { accountHost: "github.com" }))),
    JSON.stringify({
      error: "Authorize purr for my-org's single sign-on.",
      message: "Authorize purr for my-org's single sign-on.",
      code: "sso-required",
      url: "https://github.com/orgs/my-org/sso?x=1",
      org: "my-org",
    }),
  );

  // Without a host to compare it with, the header's link is not trusted.
  assert.equal(responseError(ssoErr).code, "forbidden");

  // 8. org-restricted
  const orgErr = new GitHubApiError(
    "Resource not accessible by integration because OAuth App access restrictions are enabled for the 'acme' organization.",
    {
      status: 403,
      headers: new Headers(),
      body: {
        message:
          "Resource not accessible by integration because OAuth App access restrictions are enabled for the 'acme' organization.",
      },
    },
  );
  assert.equal(
    JSON.stringify(bodyOf(responseError(orgErr))),
    JSON.stringify({
      error:
        "acme only allows apps its owners have approved. Ask an owner to approve purr, or use the GitHub CLI or a token instead.",
      message:
        "acme only allows apps its owners have approved. Ask an owner to approve purr, or use the GitHub CLI or a token instead.",
      code: "org-restricted",
      org: "acme",
    }),
  );
  assert.equal(
    JSON.stringify(
      bodyOf(responseError(orgErr, { accountHost: null, oauthClientId: "client_123" })),
    ),
    JSON.stringify({
      error:
        "acme only allows apps its owners have approved. Ask an owner to approve purr, or use the GitHub CLI or a token instead.",
      message:
        "acme only allows apps its owners have approved. Ask an owner to approve purr, or use the GitHub CLI or a token instead.",
      code: "org-restricted",
      url: "https://github.com/settings/connections/applications/client_123",
      org: "acme",
    }),
  );

  // 9. not-found-or-inaccessible (isPr with login)
  const notFoundPrLogin = new GitHubApiError("Not Found", {
    status: 404,
    headers: new Headers(),
    body: { message: "Not Found" },
  });
  assert.equal(
    JSON.stringify(
      bodyOf(responseError(notFoundPrLogin, { accountHost: null, isPr: true, login: "alice" })),
    ),
    JSON.stringify({
      error: "doesn't exist, or @alice can't see it",
      message: "doesn't exist, or @alice can't see it",
      code: "not-found-or-inaccessible",
      login: "alice",
    }),
  );

  // 10. not-found-or-inaccessible (isPr without login)
  const notFoundPrNoLogin = new GitHubApiError("Not Found", {
    status: 404,
    headers: new Headers(),
    body: { message: "Not Found" },
  });
  assert.equal(
    JSON.stringify(bodyOf(responseError(notFoundPrNoLogin, { accountHost: null, isPr: true }))),
    JSON.stringify({
      error: "doesn't exist, or you can't see it",
      message: "doesn't exist, or you can't see it",
      code: "not-found-or-inaccessible",
    }),
  );

  // 11. forbidden
  const forbiddenErr = new GitHubApiError("Must have push access", {
    status: 403,
    headers: new Headers(),
    body: { message: "Must have push access" },
  });
  assert.equal(
    JSON.stringify(bodyOf(responseError(forbiddenErr))),
    JSON.stringify({
      error: "GitHub refused this request",
      message: "GitHub refused this request",
      code: "forbidden",
      detail: "Must have push access",
    }),
  );

  // 12. 422
  const unprocErr = new GitHubApiError("Validation Failed", {
    status: 422,
    headers: new Headers(),
    body: { message: "Validation Failed" },
  });
  assert.equal(
    JSON.stringify(bodyOf(responseError(unprocErr))),
    JSON.stringify({ error: "Validation Failed", message: "Validation Failed" }),
  );

  // 13. 5xx
  const gatewayErr = new GitHubApiError("Bad Gateway", {
    status: 502,
    headers: new Headers(),
    body: { message: "Bad Gateway" },
  });
  assert.equal(
    JSON.stringify(bodyOf(responseError(gatewayErr))),
    JSON.stringify({
      error: "GitHub is having trouble — try again",
      message: "GitHub is having trouble — try again",
    }),
  );

  // 14. SubjectNotFoundError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new SubjectNotFoundError("subject not found")))),
    JSON.stringify({ error: "subject not found", message: "subject not found" }),
  );

  // 15. GitHubNetworkError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new GitHubNetworkError("network down")))),
    JSON.stringify({ error: "network down", message: "network down" }),
  );

  // 16. GitHubTimeoutError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new GitHubTimeoutError("request timed out")))),
    JSON.stringify({ error: "request timed out", message: "request timed out" }),
  );

  // 17. GitHubAbortError
  assert.equal(
    JSON.stringify(bodyOf(responseError(new GitHubAbortError("request aborted")))),
    JSON.stringify({ error: "request aborted", message: "request aborted" }),
  );

  // 18. Generic Error
  assert.equal(
    JSON.stringify(bodyOf(responseError(new Error("generic error")))),
    JSON.stringify({ error: "generic error", message: "generic error" }),
  );

  // 19. non-PR 404 (describeGitHubFailure)
  const nonPr404 = new GitHubApiError("Not Found", {
    status: 404,
    headers: new Headers(),
    body: { message: "Not Found" },
  });
  assert.equal(
    JSON.stringify(bodyOf(responseError(nonPr404))),
    JSON.stringify({ error: "Not Found", message: "Not Found" }),
  );

  // 20. unclassified GitHubApiError (409 and 410) -> 500
  const unclass409 = new GitHubApiError("Conflict", {
    status: 409,
    headers: new Headers(),
    body: { message: "Conflict" },
  });
  assert.equal(
    JSON.stringify(bodyOf(responseError(unclass409))),
    JSON.stringify({ error: "Conflict", message: "Conflict" }),
  );
  const unclass410 = new GitHubApiError("Gone", {
    status: 410,
    headers: new Headers(),
    body: { message: "Gone" },
  });
  assert.equal(
    JSON.stringify(bodyOf(responseError(unclass410))),
    JSON.stringify({ error: "Gone", message: "Gone" }),
  );

  // 21. stderr command-failure record (detail without code)
  const cmdErr = { cmd: "git fetch", stderr: "fatal: unable to read tree", status: 128 };
  assert.equal(
    JSON.stringify(bodyOf(responseError(cmdErr))),
    JSON.stringify({
      error: "git exited 128",
      message: "git exited 128",
      detail: "a commit or file purr needs is missing from the local clone",
    }),
  );

  // 22. spawn ENOENT
  const spawnEnoent = { syscall: "spawn git", code: "ENOENT" };
  assert.equal(
    JSON.stringify(bodyOf(responseError(spawnEnoent))),
    JSON.stringify({ error: "git not found", message: "git not found" }),
  );

  // 23. isSystemError -> internal error
  const sysErr = { syscall: "open", code: "EACCES", message: "permission denied" };
  assert.equal(
    JSON.stringify(bodyOf(responseError(sysErr))),
    JSON.stringify({ error: "internal error", message: "internal error" }),
  );

  // 24. sso-required without an org
  const ssoNoOrg = new GitHubApiError("SSO required", {
    status: 403,
    headers: new Headers({ "x-github-sso": "required; url=https://github.com/login/sso" }),
    body: { message: "SSO required" },
  });
  assert.equal(
    JSON.stringify(bodyOf(responseError(ssoNoOrg, { accountHost: "github.com" }))),
    JSON.stringify({
      error: "Authorize purr for single sign-on.",
      message: "Authorize purr for single sign-on.",
      code: "sso-required",
      url: "https://github.com/login/sso",
    }),
  );

  // 25. CredentialLockBusyError -> 503 with lock-busy copy
  const lockBusyResp = responseError(new CredentialLockBusyError());
  assert.deepEqual(lockBusyResp, {
    status: 503,
    message: "Another purr is updating your sign-in. Try again.",
  });
  assert.equal(
    JSON.stringify(bodyOf(lockBusyResp)),
    JSON.stringify({
      error: "Another purr is updating your sign-in. Try again.",
      message: "Another purr is updating your sign-in. Try again.",
    }),
  );
});

void test("settings that can't be read during a refresh answer 503: trying again can work", () => {
  assert.deepEqual(responseError(new SettingsUnreadableError()), {
    status: 503,
    message: "purr can't read its settings right now. Try again.",
  });
});

void test("a removed identity and a retired context's disposed caches answer a PR route like a changed account", () => {
  const accountChanged = { message: "account changed", code: "account-changed", status: 409 };
  assert.deepEqual(
    responseError(new UnknownIdentityError(), { accountHost: null, isPr: true }),
    accountChanged,
  );
  assert.deepEqual(responseError(new UnknownIdentityError()), accountChanged);
  assert.deepEqual(
    responseError(new DisposedError('Cache "x" is disposed'), { accountHost: null, isPr: true }),
    accountChanged,
  );
  // Outside a PR route a disposed cache stays what it was: an internal error.
  assert.deepEqual(responseError(new DisposedError('Cache "x" is disposed')), {
    status: 500,
    message: 'Cache "x" is disposed',
  });
});

void test("a git run that reported an error but exited 0 is not called an exit", () => {
  const answer = responseError(new GitError(["merge-base"], 0, "error: Could not read abc"));
  assert.equal(answer.message, "command failed");
  assert.equal(answer.status, 500);
});
