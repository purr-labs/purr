import { test } from "node:test";
import assert from "node:assert/strict";
import { SecretStoreError } from "../src/account/secrets.ts";
import { ghIdentity, identityHarness } from "./helpers/accountFakes.ts";
import { createFakeGitHubEngine } from "./helpers/fakeGitHubEngine.ts";

/** octocat stored and active through gh; `known`: its token's fingerprint is on record. */
const octocatOnGh = (opts?: { known?: boolean; viewer?: boolean; network?: boolean }) =>
  identityHarness({
    settings: {
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat")],
    },
    seed: (h) => {
      h.gh.set("octocat", "tok_octocat");
      h.ghActive.name = "octocat";
      if (opts?.known !== false) h.know("tok_octocat", "octocat");
      if (opts?.viewer !== false)
        h.viewers.set("tok_octocat", { id: "U_octocat", login: "octocat" });
      if (opts?.network) {
        h.viewerHook.fn = async () => {
          throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
        };
      }
    },
  });

void test("storedUserId names the active user while signed in", async () => {
  const h = octocatOnGh();
  await h.account.ready;
  assert.equal(h.account.state().kind, "signed-in");
  // Answered from the last snapshot: no settings, keychain or gh read.
  const reads = { settings: 0, secrets: 0, gh: h.ghReads.length };
  const settingsGet = h.settings.get.bind(h.settings);
  h.settings.get = () => {
    reads.settings++;
    return settingsGet();
  };
  const secretsGet = h.secrets.get.bind(h.secrets);
  h.secrets.get = async (name) => {
    reads.secrets++;
    return secretsGet(name);
  };
  assert.equal(h.account.storedUserId(), "U_octocat");
  assert.deepEqual(reads, { settings: 0, secrets: 0, gh: h.ghReads.length });
});

void test("a caller changing what identities() returned does not change storedUserId", async () => {
  const h = identityHarness({
    settings: {
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat")],
    },
    seed: (f) => {
      f.gh.set("octocat", "tok_octocat");
      f.ghActive.name = "octocat";
      f.know("tok_octocat", "octocat");
      // Like the file store: every get is a fresh copy.
      const get = f.settings.get.bind(f.settings);
      f.settings.get = () => structuredClone(get());
    },
  });
  await h.account.ready;
  h.account.identities().splice(0);
  assert.equal(h.account.storedUserId(), "U_octocat");
});

void test("storedUserId names the active user while unverified", async () => {
  const h = octocatOnGh({ known: false, network: true });
  await h.account.ready;
  assert.equal(h.account.state().kind, "unverified");
  assert.equal(h.account.storedUserId(), "U_octocat");
});

void test("storedUserId still names the active user after its token is rejected", async () => {
  const h = octocatOnGh({ known: false, viewer: false });
  await h.account.ready;
  const state = h.account.state();
  assert.equal(state.kind === "signed-out" && state.reason, "rejected");
  assert.equal(h.account.storedUserId(), "U_octocat");
});

void test("storedUserId still names the active user after a keychain refusal", async () => {
  const h = identityHarness({
    settings: {
      mode: { source: "app" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat", { source: "app", ghAccount: undefined })],
    },
    seed: (f) => {
      f.secrets.get = async () => {
        throw new SecretStoreError("Secret store read failed: keychain access refused");
      };
    },
  });
  await h.account.ready;
  const state = h.account.state();
  assert.equal(state.kind === "signed-out" && state.reason, "keychain");
  assert.equal(h.account.storedUserId(), "U_octocat");
});

void test("storedUserId is null after the user signs out", async () => {
  const h = octocatOnGh();
  await h.account.ready;
  await h.account.signOut();
  assert.equal(h.account.state().kind, "signed-out");
  assert.equal(h.account.storedUserId(), null);
});

void test("storedUserId is null for a legacy gh install whose user is unknown", async () => {
  const h = identityHarness({
    settings: { mode: "auto" },
    hasPriorState: true,
    seed: (f) => {
      f.gh.set("octocat", "tok_octocat");
      f.ghActive.name = "octocat";
      f.viewerHook.fn = async () => {
        throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
      };
    },
  });
  await h.account.ready;
  assert.deepEqual(h.account.state(), { kind: "unverified", source: "gh" });
  assert.equal(h.account.storedUserId(), null);
});

void test("storedUserId is null for a legacy token install until its entry is written", async () => {
  let online = false;
  const h = identityHarness({
    settings: { mode: { source: "token" }, activeUserId: "U_octocat" },
    seed: (f) => {
      f.secrets.data.set("github.com:U_octocat", "tok_octocat");
      f.viewers.set("tok_octocat", { id: "U_octocat", login: "octocat" });
      f.viewerHook.fn = async () => {
        if (!online) throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
      };
    },
  });
  await h.account.ready;
  assert.equal(h.account.state().kind, "unverified");
  // Settings name the user, but no identity entry is stored for it yet.
  assert.equal(h.account.storedUserId(), null);
  online = true;
  h.advance(5_001);
  await h.account.lease();
  assert.equal(h.account.state().kind, "signed-in");
  assert.equal(h.account.storedUserId(), "U_octocat");
});

void test("storedUserId follows an activation to another identity", async () => {
  const a = createFakeGitHubEngine().fakeAccount({
    others: [{ login: "hubot", userId: "U_hubot" }],
  });
  await a.ready;
  assert.equal(a.storedUserId(), "U_octocat");
  await a.activateIdentity("U_hubot");
  assert.equal(a.storedUserId(), "U_hubot");
});

void test("a pinned account's storedUserId is its own user", async () => {
  const a = createFakeGitHubEngine().fakeAccount({
    others: [{ login: "hubot", userId: "U_hubot" }],
  });
  await a.ready;
  const b = a.pinned("U_hubot");
  await b.ready;
  assert.equal(b.storedUserId(), "U_hubot");
  assert.equal(a.storedUserId(), "U_octocat", "the default still names the active user");
  await a.removeIdentity("U_hubot");
  await b.lease().catch(() => {}); // the pinned account reads its removal
  assert.equal(b.storedUserId(), null, "named only while stored");
});
