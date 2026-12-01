import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import type { JsonFileSystem } from "../src/jsonFileStore.ts";
import {
  CHECKED_OWNER_TTL_MS,
  createInMemoryIdentityReach,
  fileIdentityReach,
  IDENTITY_REACH_FILE,
  INFERRED_REACH_MAX_AGE_MS,
  MAX_CACHED_OWNER_ENTRIES,
  MAX_CACHED_REPO_ENTRIES,
  NOT_VISIBLE_TTL_MS,
  REPO_INVOLVEMENT_NONE_TTL_MS,
  REPO_INVOLVEMENT_TTL_MS,
  TEAMS_MAX_AGE_MS,
  type IdentityReachStore,
  type ReachSnapshot,
} from "../src/reach.ts";

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;

const iso = (ms: number): string => new Date(ms).toISOString();

const reachPath = (t: Parameters<typeof tmpDir>[0]): string =>
  join(tmpDir(t, "purr-identity-reach-"), IDENTITY_REACH_FILE);

const snapshot = (
  over: Partial<Omit<ReachSnapshot, "refreshedAt">> & { refreshedAt?: string } = {},
): Omit<ReachSnapshot, "refreshedAt"> & { refreshedAt: string } => ({
  refreshedAt: over.refreshedAt ?? iso(T0),
  credentialAt: "credentialAt" in over ? (over.credentialAt ?? null) : "2026-10-01T00:00:00.000Z",
  complete: over.complete ?? { orgs: true, repos: true, teams: true },
  orgs: over.orgs ?? [],
  repos: over.repos ?? [],
  privateRepos: over.privateRepos ?? [],
  teams: over.teams ?? [],
  needsAuthorising: over.needsAuthorising ?? [],
});

const countingFs = (): { fs: JsonFileSystem; writes: { count: number } } => {
  const writes = { count: 0 };
  const fs: JsonFileSystem = {
    statSync,
    readFileSync,
    mkdirSync,
    writeFileSync: (path, data, options) => {
      writes.count++;
      writeFileSync(path, data, options);
    },
    renameSync,
    rmSync,
  };
  return { fs, writes };
};

const bothStores = (
  t: Parameters<typeof tmpDir>[0],
): readonly [IdentityReachStore, IdentityReachStore] => [
  fileIdentityReach(reachPath(t)),
  createInMemoryIdentityReach(),
];

void test("a public or internal repo absent from complete repos never enters inferredNotVisible", (t) => {
  const cred = "2026-10-01T00:00:00.000Z";
  for (const reach of bothStores(t)) {
    reach.setRefreshed(
      "U_work",
      snapshot({
        credentialAt: cred,
        orgs: ["Acme"],
        repos: ["Acme/Internal-App", "Acme/Public-App"],
        privateRepos: [],
      }),
      T0,
    );
    reach.setRefreshed(
      "U_personal",
      snapshot({
        credentialAt: cred,
        complete: { orgs: true, repos: true, teams: true },
        orgs: [],
        repos: [],
        privateRepos: [],
      }),
      T0,
    );
    const candidates = [
      { userId: "U_work", credentialAt: cred },
      { userId: "U_personal", credentialAt: cred },
    ];

    for (const visibility of ["public", "internal", "unknown", undefined] as const) {
      const internalLookup = reach.repoReach(
        candidates,
        "acme/internal-app",
        T0 + HOUR,
        visibility,
      );
      assert.deepEqual([...internalLookup.visible], ["U_work"]);
      assert.deepEqual([...internalLookup.inferredNotVisible], []);
      assert.deepEqual([...internalLookup.orgMembers], ["U_work"]);

      const publicLookup = reach.repoReach(candidates, "acme/public-app", T0 + HOUR, visibility);
      assert.deepEqual([...publicLookup.visible], ["U_work"]);
      assert.deepEqual([...publicLookup.inferredNotVisible], []);
    }
  }
});

void test("a private repo in a fresh matching snapshot puts another fresh complete-repos snapshot into inferredNotVisible", (t) => {
  const credA = "2026-10-01T00:00:00.000Z";
  const credB = "2026-10-02T00:00:00.000Z";
  const credC = "2026-10-03T00:00:00.000Z";
  for (const reach of bothStores(t)) {
    reach.setRefreshed(
      "U_work",
      snapshot({
        credentialAt: credA,
        orgs: ["Acme"],
        repos: ["Acme/Secret"],
        privateRepos: ["Acme/Secret"],
      }),
      T0,
    );
    reach.setRefreshed(
      "U_personal",
      snapshot({
        credentialAt: credB,
        complete: { orgs: true, repos: true, teams: true },
        repos: ["octocat/hello"],
      }),
      T0,
    );
    reach.setRefreshed(
      "U_capped",
      snapshot({
        credentialAt: credC,
        complete: { orgs: true, repos: false, teams: true },
        repos: [],
      }),
      T0,
    );

    const candidates = [
      { userId: "U_work", credentialAt: credA },
      { userId: "U_personal", credentialAt: credB },
      { userId: "U_capped", credentialAt: credC },
    ];

    // Inferred from U_work's privateRepos even when knownVisibility is omitted; incomplete U_capped is not excluded.
    const fromSnapshot = reach.repoReach(candidates, "ACME/Secret", T0 + 12 * HOUR);
    assert.deepEqual([...fromSnapshot.visible], ["U_work"]);
    assert.deepEqual([...fromSnapshot.inferredNotVisible], ["U_personal"]);
    assert.deepEqual([...fromSnapshot.orgMembers], ["U_work"]);

    // `repo` is strictly `owner/repo` (never a bare name fallback).
    const bareName = reach.repoReach(candidates, "Secret", T0 + 12 * HOUR);
    assert.deepEqual([...bareName.visible], []);
    assert.deepEqual([...bareName.inferredNotVisible], []);

    // Also inferred when knownVisibility === "private" (e.g. from routingRead) even if nobody listed it in privateRepos.
    const fromKnownPrivate = reach.repoReach(
      candidates,
      "acme/brand-new-private",
      T0 + 12 * HOUR,
      "private",
    );
    assert.deepEqual([...fromKnownPrivate.visible], []);
    assert.deepEqual([...fromKnownPrivate.inferredNotVisible], ["U_work", "U_personal"]);

    // An explicit public/internal observation overrides stale privateRepos.
    const flippedPublic = reach.repoReach(candidates, "acme/secret", T0 + 12 * HOUR, "public");
    assert.deepEqual([...flippedPublic.inferredNotVisible], []);
  }
});

void test("persisted notVisibleRepos (<24h) enters inferredNotVisible, expires after 24h, and is ignored if credentialAt changed", (t) => {
  const cred1 = "2026-10-01T00:00:00.000Z";
  const cred2 = "2026-10-05T00:00:00.000Z";
  for (const reach of bothStores(t)) {
    assert.equal(reach.noteRepoNotVisible("U_1", "Acme/Secret", iso(T0), cred1), true);
    assert.equal(reach.noteRepoNotVisible("U_legacy", "Acme/Secret", iso(T0)), true);

    // Within 24h and matching credentialAt (or absent on legacy): enters inferredNotVisible.
    const beforeExpiry = T0 + NOT_VISIBLE_TTL_MS - 1;
    assert.equal(reach.hasFreshNotVisibleRepo("U_1", "acme/secret", beforeExpiry, cred1), true);
    assert.equal(reach.hasFreshNotVisibleRepo("U_legacy", "acme/secret", beforeExpiry), true);

    const lookupFresh = reach.repoReach(
      [{ userId: "U_1", credentialAt: cred1 }, { userId: "U_legacy" }],
      "acme/secret",
      beforeExpiry,
    );
    assert.deepEqual([...lookupFresh.inferredNotVisible], ["U_1", "U_legacy"]);
    assert.deepEqual([...lookupFresh.visible], []);

    // Ignored when credentialAt changed (including legacy -> new credentialAt).
    assert.equal(reach.hasFreshNotVisibleRepo("U_1", "acme/secret", beforeExpiry, cred2), false);
    assert.equal(
      reach.hasFreshNotVisibleRepo("U_legacy", "acme/secret", beforeExpiry, cred2),
      false,
    );
    const lookupRotated = reach.repoReach(
      [
        { userId: "U_1", credentialAt: cred2 },
        { userId: "U_legacy", credentialAt: cred2 },
      ],
      "acme/secret",
      beforeExpiry,
    );
    assert.deepEqual([...lookupRotated.inferredNotVisible], []);

    // Expires strictly at 24h.
    const atExpiry = T0 + NOT_VISIBLE_TTL_MS;
    assert.equal(reach.hasFreshNotVisibleRepo("U_1", "acme/secret", atExpiry, cred1), false);
    const lookupExpired = reach.repoReach(
      [{ userId: "U_1", credentialAt: cred1 }],
      "acme/secret",
      atExpiry,
    );
    assert.deepEqual([...lookupExpired.inferredNotVisible], []);
  }
});

void test("a snapshot older than 48 hours or with a replaced or absent credentialAt is ignored for snapshot inference", (t) => {
  const cred = "2026-10-01T00:00:00.000Z";
  for (const reach of bothStores(t)) {
    reach.setRefreshed(
      "U_fresh",
      snapshot({
        refreshedAt: iso(T0),
        credentialAt: cred,
        orgs: ["acme"],
        repos: ["acme/secret"],
        privateRepos: ["acme/secret"],
        needsAuthorising: [{ id: "10", login: "sso-org" }],
      }),
      T0,
    );
    reach.setRefreshed(
      "U_null_cred",
      snapshot({
        refreshedAt: iso(T0),
        credentialAt: null,
        orgs: ["acme"],
        repos: [],
        needsAuthorising: [{ id: "10", login: "sso-org" }],
      }),
      T0,
    );

    // At exactly 48h, U_fresh is still eligible for snapshot inference; U_null_cred is not.
    const atBoundary = T0 + INFERRED_REACH_MAX_AGE_MS;
    const exact48h = reach.repoReach(
      [
        { userId: "U_fresh", credentialAt: cred },
        { userId: "U_null_cred", credentialAt: cred },
        { userId: "U_fresh" }, // absent candidate credentialAt -> never eligible
      ],
      "sso-org/app",
      atBoundary,
    );
    assert.deepEqual([...exact48h.inferredNotVisible], ["U_fresh"]);

    // Candidate with absent credentialAt is never inferred not-visible from snapshot.
    const absentCandidateCred = reach.repoReach(
      [{ userId: "U_fresh" }, { userId: "U_null_cred" }],
      "acme/other-private",
      T0 + HOUR,
      "private",
    );
    assert.deepEqual([...absentCandidateCred.visible], []);
    assert.deepEqual([...absentCandidateCred.inferredNotVisible], []);
    assert.deepEqual([...absentCandidateCred.orgMembers], []);

    // Replaced credentialAt is ignored for snapshot inference, visible, and orgMembers.
    const replacedCred = reach.repoReach(
      [{ userId: "U_fresh", credentialAt: "2026-10-09T00:00:00.000Z" }],
      "acme/secret",
      T0 + HOUR,
      "private",
    );
    assert.deepEqual([...replacedCred.visible], []);
    assert.deepEqual([...replacedCred.inferredNotVisible], []);
    assert.deepEqual([...replacedCred.orgMembers], []);

    // Older than 48h (48h + 1ms) is ignored for snapshot inference, visible, and orgMembers,
    // while get() still returns needsAuthorising without a freshness gate.
    const past48h = reach.repoReach(
      [{ userId: "U_fresh", credentialAt: cred }],
      "acme/other-private",
      atBoundary + 1,
      "private",
    );
    assert.deepEqual([...past48h.visible], []);
    assert.deepEqual([...past48h.inferredNotVisible], []);
    assert.deepEqual([...past48h.orgMembers], []);
    assert.deepEqual(reach.get("U_fresh")?.needsAuthorising, [{ id: "10", login: "sso-org" }]);
  }
});

void test("teamsOf returns teams up to 7 days and drops teams older than 7 days or with mismatched credentialAt", (t) => {
  const cred = "2026-10-01T00:00:00.000Z";
  for (const reach of bothStores(t)) {
    assert.deepEqual([...reach.teamsOf("U_missing", T0, cred)], []);

    // Unrefreshed identity (created via noteNeedsAuthorising) has refreshedAt: null -> empty teams.
    reach.noteNeedsAuthorising("U_unrefreshed", { login: "acme" }, cred);
    assert.deepEqual([...reach.teamsOf("U_unrefreshed", T0, cred)], []);

    reach.setRefreshed(
      "U_work",
      snapshot({
        refreshedAt: iso(T0),
        credentialAt: cred,
        teams: ["Acme/Core", "acme/core", "Acme/Platform"],
      }),
      T0,
    );
    reach.setRefreshed(
      "U_legacy",
      snapshot({
        refreshedAt: iso(T0),
        credentialAt: null,
        teams: ["Acme/Legacy"],
      }),
      T0,
    );

    // Up to and including 7 days (well past 48h): teams are returned.
    assert.deepEqual(
      [...reach.teamsOf("U_work", T0 + TEAMS_MAX_AGE_MS, cred)],
      ["acme/core", "acme/platform"],
    );
    assert.deepEqual(
      [...reach.teamsOf("U_legacy", T0 + TEAMS_MAX_AGE_MS, undefined)],
      ["acme/legacy"],
    );

    // Older than 7 days (7d + 1ms): dropped.
    assert.deepEqual([...reach.teamsOf("U_work", T0 + TEAMS_MAX_AGE_MS + 1, cred)], []);

    // Mismatched credentialAt: dropped.
    assert.deepEqual([...reach.teamsOf("U_work", T0 + DAY, "2026-10-02T00:00:00.000Z")], []);
    assert.deepEqual([...reach.teamsOf("U_legacy", T0 + DAY, "2026-10-02T00:00:00.000Z")], []);
  }
});

void test("pastInvolvementOf keeps true/none for 21 days when any candidate is involved, re-asks all-none after 24h, and expires unsearchable after 24h regardless of other candidates", (t) => {
  for (const reach of bothStores(t)) {
    const pool = [{ userId: "U_1" }, { userId: "U_2" }, { userId: "U_3" }];

    // Case 1: U_1 involved, U_2 none, U_3 unsearchable (422).
    assert.equal(reach.setRepoInvolvement("U_1", "Acme/App", "involved", iso(T0)), true);
    assert.equal(reach.setRepoInvolvement("U_2", "acme/app", "none", iso(T0)), true);
    assert.equal(reach.setRepoInvolvement("U_3", "ACME/APP", "unsearchable", iso(T0)), true);

    // Within 24h: all three present (U_1 -> true, U_2 -> false, U_3 -> false).
    assert.deepEqual(
      Object.fromEntries(
        reach.pastInvolvementOf(pool, "acme/app", T0 + REPO_INVOLVEMENT_NONE_TTL_MS - 1),
      ),
      { U_1: true, U_2: false, U_3: false },
    );

    // At 24h: unsearchable expires even though U_1 is involved; U_1 and U_2 stay up to 21 days!
    assert.deepEqual(
      Object.fromEntries(
        reach.pastInvolvementOf(pool, "acme/app", T0 + REPO_INVOLVEMENT_NONE_TTL_MS),
      ),
      { U_1: true, U_2: false },
    );
    assert.deepEqual(
      Object.fromEntries(reach.pastInvolvementOf(pool, "acme/app", T0 + REPO_INVOLVEMENT_TTL_MS)),
      { U_1: true, U_2: false },
    );

    // Past 21 days: all expire.
    assert.deepEqual(
      Object.fromEntries(
        reach.pastInvolvementOf(pool, "acme/app", T0 + REPO_INVOLVEMENT_TTL_MS + 1),
      ),
      {},
    );

    // Case 2: all cached candidates are "none" -> kept <24h, re-asked at 24h.
    reach.setRepoInvolvement("U_1", "octo/lib", "none", iso(T0));
    reach.setRepoInvolvement("U_2", "octo/lib", "none", iso(T0));
    assert.deepEqual(
      Object.fromEntries(
        reach.pastInvolvementOf(pool, "octo/lib", T0 + REPO_INVOLVEMENT_NONE_TTL_MS - 1),
      ),
      { U_1: false, U_2: false },
    );
    assert.deepEqual(
      Object.fromEntries(
        reach.pastInvolvementOf(pool, "octo/lib", T0 + REPO_INVOLVEMENT_NONE_TTL_MS),
      ),
      {},
    );
  }
});

void test("noteRepoVisible clears matching owner needsAuthorising and writes nothing when repeated unchanged", (t) => {
  const path = reachPath(t);
  const { fs, writes } = countingFs();
  const reach = fileIdentityReach(path, { fs });
  const cred = "2026-10-01T00:00:00.000Z";

  reach.setRefreshed(
    "U_work",
    snapshot({
      credentialAt: cred,
      needsAuthorising: [
        { id: "1", login: "Acme" },
        { id: "2", login: "other-org" },
        { id: "3", login: null },
      ],
    }),
    T0,
  );
  reach.noteRepoNotVisible("U_work", "acme/secret", iso(T0), cred);
  const writesBefore = writes.count;

  // First observation: clears acme from needsAuthorising, clears notVisibleRepos, adds private repo.
  const first = reach.noteRepoVisible("U_work", "ACME/Secret", {
    visibility: "private",
    credentialAt: cred,
  });
  assert.deepEqual(first, { wrote: true, clearedSso: true });
  assert.equal(writes.count, writesBefore + 1);
  assert.deepEqual(reach.get("U_work")?.needsAuthorising, [
    { id: "2", login: "other-org" },
    { id: "3", login: null },
  ]);
  assert.deepEqual(reach.get("U_work")?.repos, ["acme/secret"]);
  assert.deepEqual(reach.get("U_work")?.privateRepos, ["acme/secret"]);
  assert.equal(reach.hasFreshNotVisibleRepo("U_work", "acme/secret", T0 + HOUR, cred), false);

  // Repeated unchanged observation: writes nothing.
  const second = reach.noteRepoVisible("U_work", "acme/secret", {
    visibility: "private",
    credentialAt: cred,
  });
  assert.deepEqual(second, { wrote: false, clearedSso: false });
  assert.equal(writes.count, writesBefore + 1);
});

void test("setRefreshed preserves unexpired checkedOwners, repo involvement, and fresh same-credential notVisibleRepos even when REST lists the repo", (t) => {
  const cred = "2026-10-01T00:00:00.000Z";
  const now = T0 + 10 * HOUR;
  for (const reach of bothStores(t)) {
    // Fresh and expired checkedOwners.
    reach.noteOwnerChecked("U_work", "fresh-org", iso(now - 2 * HOUR));
    reach.noteOwnerChecked("U_work", "stale-org", iso(now - CHECKED_OWNER_TTL_MS));

    // Fresh involvement and expired unsearchable.
    reach.setRepoInvolvement("U_work", "oss/kept", "involved", iso(now - 5 * DAY));
    reach.setRepoInvolvement("U_work", "oss/none-kept", "none", iso(now - 5 * DAY));
    reach.setRepoInvolvement(
      "U_work",
      "oss/stale-422",
      "unsearchable",
      iso(now - REPO_INVOLVEMENT_NONE_TTL_MS),
    );

    // Fresh notVisibleRepos: one still absent, one REST lists again, one expired, one from an
    // earlier credential.
    reach.noteRepoNotVisible("U_work", "acme/still-lost", iso(now - HOUR), cred);
    reach.noteRepoNotVisible("U_work", "acme/now-granted", iso(now - HOUR), cred);
    reach.noteRepoNotVisible("U_work", "acme/expired-lost", iso(now - NOT_VISIBLE_TTL_MS), cred);
    reach.noteRepoNotVisible(
      "U_work",
      "acme/old-cred",
      iso(now - HOUR),
      "2026-09-01T00:00:00.000Z",
    );

    assert.equal(
      reach.setRefreshed(
        "U_work",
        snapshot({
          refreshedAt: iso(now),
          credentialAt: cred,
          orgs: ["my-org"],
          repos: ["acme/now-granted"],
          privateRepos: ["acme/now-granted"],
        }),
        now,
      ),
      true,
    );

    // Unexpired checkedOwners preserved; expired pruned; snapshot orgs count as seen.
    assert.equal(reach.hasSeenOwner("U_work", "fresh-org", now + HOUR), true);
    assert.equal(reach.hasSeenOwner("U_work", "stale-org", now + HOUR), false);
    assert.equal(reach.hasSeenOwner("U_work", "my-org", now + HOUR), true);

    // Involvement preserved across refresh.
    assert.deepEqual(
      Object.fromEntries(reach.pastInvolvementOf([{ userId: "U_work" }], "oss/kept", now + HOUR)),
      { U_work: true },
    );

    // Fresh same-credential notVisibleRepos are kept, listed or not: a read under this
    // credential failed, and REST listing the repo does not undo that (no refresh ping-pong).
    // Expired and earlier-credential entries are dropped.
    assert.equal(reach.hasFreshNotVisibleRepo("U_work", "acme/still-lost", now + HOUR, cred), true);
    assert.equal(
      reach.hasFreshNotVisibleRepo("U_work", "acme/now-granted", now + HOUR, cred),
      true,
    );
    assert.equal(
      reach.hasFreshNotVisibleRepo("U_work", "acme/expired-lost", now + HOUR, cred),
      false,
    );
    assert.equal(reach.hasFreshNotVisibleRepo("U_work", "acme/old-cred", now + HOUR), false);
    const listedLookup = reach.repoReach(
      [{ userId: "U_work", credentialAt: cred }],
      "acme/now-granted",
      now + HOUR,
    );
    assert.deepEqual([...listedLookup.visible], []);
    assert.deepEqual([...listedLookup.inferredNotVisible], ["U_work"]);

    // Only a successful read clears it.
    reach.noteRepoVisible("U_work", "acme/now-granted", { credentialAt: cred });
    const grantedLookup = reach.repoReach(
      [{ userId: "U_work", credentialAt: cred }],
      "acme/now-granted",
      now + HOUR,
    );
    assert.deepEqual([...grantedLookup.visible], ["U_work"]);
    assert.deepEqual([...grantedLookup.inferredNotVisible], []);
  }
});

void test("setRefreshed carries SAML orgs noted from refusals (id-less, named) until a successful read or an explicit Check again", (t) => {
  const cred = "2026-10-01T00:00:00.000Z";
  const now = T0 + 10 * HOUR;
  for (const reach of bothStores(t)) {
    reach.setRefreshed(
      "U_work",
      snapshot({ refreshedAt: iso(now - 2 * HOUR), credentialAt: cred }),
      now - 2 * HOUR,
    );
    reach.noteNeedsAuthorising("U_work", { login: "acme" }, cred);
    reach.noteNeedsAuthorising("U_work", { login: "globex" }, cred);

    // REST withheld one org by id only and named neither noted org: both noted orgs stay.
    reach.setRefreshed(
      "U_work",
      snapshot({
        refreshedAt: iso(now),
        credentialAt: cred,
        needsAuthorising: [{ id: "7", login: null }],
      }),
      now,
    );
    assert.deepEqual(reach.get("U_work")?.needsAuthorising, [
      { id: "7", login: null },
      { login: "acme" },
      { login: "globex" },
    ]);

    // REST names acme with its id: merged, not duplicated.
    reach.setRefreshed(
      "U_work",
      snapshot({
        refreshedAt: iso(now),
        credentialAt: cred,
        needsAuthorising: [{ id: "9", login: "acme" }],
      }),
      now,
    );
    assert.deepEqual(reach.get("U_work")?.needsAuthorising, [
      { id: "9", login: "acme" },
      { login: "globex" },
    ]);

    // A successful private read under globex clears it (public reads never clear SAML).
    reach.noteRepoVisible("U_work", "globex/public", { visibility: "public", credentialAt: cred });
    assert.deepEqual(reach.get("U_work")?.needsAuthorising, [
      { id: "9", login: "acme" },
      { login: "globex" },
    ]);
    reach.noteRepoVisible("U_work", "globex/app", { visibility: "private", credentialAt: cred });
    assert.deepEqual(reach.get("U_work")?.needsAuthorising, [{ id: "9", login: "acme" }]);

    // A replaced credential carries nothing noted under the old one.
    reach.noteNeedsAuthorising("U_work", { login: "initech" }, cred);
    reach.setRefreshed(
      "U_work",
      snapshot({ refreshedAt: iso(now), credentialAt: "2026-11-01T00:00:00.000Z" }),
      now,
    );
    assert.deepEqual(reach.get("U_work")?.needsAuthorising, []);

    // An explicit Check again replaces the noted orgs with what REST withheld.
    reach.noteNeedsAuthorising("U_work", { login: "umbrella" }, "2026-11-01T00:00:00.000Z");
    reach.setRefreshed(
      "U_work",
      snapshot({ refreshedAt: iso(now), credentialAt: "2026-11-01T00:00:00.000Z" }),
      now,
      { replaceNotedSso: true },
    );
    assert.deepEqual(reach.get("U_work")?.needsAuthorising, []);
  }
});

void test("an observation under a rotated credential resets the snapshot but keeps checkedOwners and involvement; no credentialAt resets nothing", (t) => {
  const oldCred = "2026-10-01T00:00:00.000Z";
  const newCred = "2026-11-01T00:00:00.000Z";
  const now = T0 + 10 * HOUR;
  for (const reach of bothStores(t)) {
    const seed = (): void => {
      reach.setRefreshed(
        "U_work",
        snapshot({
          refreshedAt: iso(now - HOUR),
          credentialAt: oldCred,
          orgs: ["acme"],
          repos: ["acme/app"],
          privateRepos: ["acme/app"],
          teams: ["acme/core"],
          needsAuthorising: [{ id: "7", login: "globex" }],
        }),
        now - HOUR,
      );
      reach.noteRepoNotVisible("U_work", "acme/secret", iso(now - HOUR), oldCred);
      reach.noteOwnerChecked("U_work", "initech", iso(now - HOUR));
      reach.setRepoInvolvement("U_work", "acme/app", "involved", iso(now - HOUR));
    };
    const kept = (): void => {
      assert.ok(reach.hasSeenOwner("U_work", "initech", now), "checkedOwners kept");
      assert.deepEqual(
        [...reach.pastInvolvementOf([{ userId: "U_work" }], "acme/app", now)],
        [["U_work", true]],
        "involvement kept",
      );
      assert.equal(reach.hasFreshNotVisibleRepo("U_work", "acme/secret", now), false);
    };

    // A read under the new credential (a late write from before the rotation is the caller's
    // to refuse: it checks isLive + generation): the old credential's reach is gone.
    seed();
    reach.noteRepoVisible("U_work", "octo/smoke", { credentialAt: newCred });
    assert.deepEqual(reach.get("U_work"), {
      refreshedAt: null,
      credentialAt: newCred,
      complete: { orgs: false, repos: false, teams: false },
      orgs: [],
      repos: ["octo/smoke"],
      privateRepos: [],
      teams: [],
      needsAuthorising: [],
    });
    kept();

    // A SAML refusal under the new credential likewise.
    seed();
    reach.noteNeedsAuthorising("U_work", { login: "octo" }, newCred);
    assert.equal(reach.get("U_work")?.credentialAt, newCred);
    assert.deepEqual(reach.get("U_work")?.repos, []);
    assert.deepEqual(reach.get("U_work")?.needsAuthorising, [{ login: "octo" }]);
    kept();

    // No credentialAt (a legacy entry) is no rotation: the snapshot stays.
    seed();
    reach.noteRepoVisible("U_work", "globex/app", { visibility: "private" });
    assert.equal(reach.get("U_work")?.credentialAt, oldCred);
    assert.deepEqual(reach.get("U_work")?.orgs, ["acme"]);
    assert.deepEqual(reach.get("U_work")?.needsAuthorising, []);
  }
});

void test("noteOwnerChecked writes nothing when the owner was already checked recently", (t) => {
  const path = reachPath(t);
  const { fs, writes } = countingFs();
  const reach = fileIdentityReach(path, { fs });

  assert.equal(reach.noteOwnerChecked("U_work", "Ext-Org", iso(T0)), true);
  assert.equal(writes.count, 1);
  assert.equal(reach.hasSeenOwner("U_work", "ext-org", T0 + HOUR), true);

  // Within 24h: writes nothing.
  assert.equal(reach.noteOwnerChecked("U_work", "ext-org", iso(T0 + 2 * HOUR)), false);
  assert.equal(writes.count, 1);

  // At/after 24h expiry: writes fresh timestamp.
  assert.equal(reach.noteOwnerChecked("U_work", "ext-org", iso(T0 + CHECKED_OWNER_TTL_MS)), true);
  assert.equal(writes.count, 2);
});

const isRoot = process.getuid?.() === 0;

void test("a newer or unreadable file reads as empty and refuses every write", (t) => {
  // 1. Newer version (version: 2): reads as empty and refuses every write.
  const newerPath = reachPath(t);
  const newerText = JSON.stringify({
    version: 2,
    identities: { U_1: { refreshedAt: iso(T0), orgs: ["acme"] } },
  });
  writeFileSync(newerPath, newerText);
  const newer = fileIdentityReach(newerPath);
  assert.equal(newer.get("U_1"), null);
  assert.deepEqual([...newer.teamsOf("U_1", T0)], []);
  assert.equal(newer.setRefreshed("U_1", snapshot(), T0), false);
  assert.deepEqual(newer.noteRepoVisible("U_1", "acme/app"), { wrote: false, clearedSso: false });
  assert.equal(newer.noteRepoNotVisible("U_1", "acme/app", iso(T0)), false);
  assert.equal(newer.noteNeedsAuthorising("U_1", { login: "acme" }), false);
  assert.equal(newer.noteOwnerChecked("U_1", "acme", iso(T0)), false);
  assert.equal(newer.setRepoInvolvement("U_1", "acme/app", "involved", iso(T0)), false);
  assert.equal(newer.removeIdentity("U_1"), false);
  assert.equal(readFileSync(newerPath, "utf8"), newerText);

  // 2. Unreadable file (injected EIO via parse, then directory EISDIR): refuses writes and does not memoize.
  const ioPath = reachPath(t);
  fileIdentityReach(ioPath).setRefreshed("U_1", snapshot({ orgs: ["acme"] }), T0);
  const savedText = readFileSync(ioPath, "utf8");
  let failing = true;
  let parses = 0;
  const flaky = fileIdentityReach(ioPath, {
    parse: (raw) => {
      parses++;
      if (failing) throw new Error("EIO: i/o error, read");
      return JSON.parse(raw) as unknown;
    },
  });
  assert.equal(flaky.get("U_1"), null);
  assert.equal(flaky.setRefreshed("U_2", snapshot(), T0), false);
  assert.equal(flaky.noteOwnerChecked("U_1", "ext", iso(T0)), false);
  assert.equal(readFileSync(ioPath, "utf8"), savedText);
  failing = false;
  assert.deepEqual(flaky.get("U_1")?.orgs, ["acme"]);
  assert.equal(parses, 4, "every failed read re-reads the file");

  const dirPath = reachPath(t);
  mkdirSync(dirPath);
  const atDir = fileIdentityReach(dirPath);
  assert.equal(atDir.get("U_1"), null);
  assert.equal(atDir.setRefreshed("U_1", snapshot(), T0), false);
  assert.equal(statSync(dirPath).isDirectory(), true);

  // 3. Unparsable / corrupt file (SyntaxError): reads as empty and the next write replaces it.
  const corruptPath = reachPath(t);
  writeFileSync(corruptPath, "{ broken json");
  const overCorrupt = fileIdentityReach(corruptPath);
  assert.equal(overCorrupt.get("U_1"), null);
  assert.equal(overCorrupt.noteOwnerChecked("U_1", "acme", iso(T0)), true);
  assert.equal(overCorrupt.hasSeenOwner("U_1", "acme", T0 + HOUR), true);

  // 4. Failed stat (when not root) refuses writes without serving stale memo.
  if (!isRoot) {
    const lockedPath = reachPath(t);
    fileIdentityReach(lockedPath).setRefreshed("U_1", snapshot({ orgs: ["acme"] }), T0);
    const lockedText = readFileSync(lockedPath, "utf8");
    const locked = fileIdentityReach(lockedPath);
    assert.deepEqual(locked.get("U_1")?.orgs, ["acme"]);
    const lockedDir = join(lockedPath, "..");
    chmodSync(lockedDir, 0o600);
    assert.equal(locked.get("U_1"), null);
    assert.equal(locked.noteOwnerChecked("U_2", "octo", iso(T0)), false);
    chmodSync(lockedDir, 0o700);
    assert.equal(readFileSync(lockedPath, "utf8"), lockedText);
    assert.deepEqual(locked.get("U_1")?.orgs, ["acme"]);
  }
});

void test("removeIdentity, entry caps, prototype keys, memoization and 0600 permissions", (t) => {
  const origUmask = process.umask(0o022);
  t.after(() => void process.umask(origUmask));

  const path = join(tmpDir(t, "purr-identity-reach-"), "state", "github.com", IDENTITY_REACH_FILE);
  let parses = 0;
  const reach = fileIdentityReach(path, {
    parse: (text) => {
      parses++;
      return JSON.parse(text) as unknown;
    },
  });

  // Missing file writes nothing on removeIdentity.
  assert.equal(reach.removeIdentity("U_missing"), false);
  assert.equal(existsSync(path), false);

  // Object.prototype names never match absent entries.
  assert.equal(reach.get("constructor"), null);
  assert.equal(reach.hasSeenOwner("constructor", "toString", T0), false);
  assert.equal(reach.hasFreshNotVisibleRepo("constructor", "valueOf/toString", T0), false);

  reach.setRefreshed("U_1", snapshot({ orgs: ["acme"] }), T0);
  reach.setRefreshed("U_2", snapshot({ orgs: ["octo"] }), T0);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);

  // Self-writes memoize without re-parsing; external touch parses once.
  assert.equal(parses, 0);
  const snap1 = reach.get("U_1");
  assert.ok(snap1 !== null);
  assert.deepEqual(snap1.orgs, ["acme"]);
  assert.equal(parses, 0);
  // Returned snapshots are defensive copies.
  snap1.complete.orgs = false;
  assert.equal(reach.get("U_1")?.complete.orgs, true);
  utimesSync(path, new Date(2_000_000_000_000), new Date(2_000_000_000_000));
  assert.deepEqual(reach.get("U_1")?.orgs, ["acme"]);
  assert.deepEqual(reach.get("U_2")?.orgs, ["octo"]);
  assert.equal(parses, 1);

  // removeIdentity drops U_1 and keeps U_2; repeating writes nothing.
  assert.equal(reach.removeIdentity("U_1"), true);
  assert.equal(reach.get("U_1"), null);
  assert.deepEqual(reach.get("U_2")?.orgs, ["octo"]);
  assert.equal(reach.removeIdentity("U_1"), false);

  // Caps evict oldest entries beyond MAX_CACHED_OWNER_ENTRIES / MAX_CACHED_REPO_ENTRIES.
  const mem = createInMemoryIdentityReach();
  for (let i = 0; i < MAX_CACHED_OWNER_ENTRIES + 5; i++) {
    mem.noteOwnerChecked("U_cap", `org-${i}`, iso(T0 + i * 1_000));
  }
  assert.equal(mem.hasSeenOwner("U_cap", "org-0", T0 + HOUR), false);
  assert.equal(mem.hasSeenOwner("U_cap", "org-4", T0 + HOUR), false);
  assert.equal(mem.hasSeenOwner("U_cap", "org-5", T0 + HOUR), true);
  assert.equal(mem.hasSeenOwner("U_cap", `org-${MAX_CACHED_OWNER_ENTRIES + 4}`, T0 + HOUR), true);

  for (let i = 0; i < MAX_CACHED_REPO_ENTRIES + 3; i++) {
    mem.noteRepoNotVisible("U_cap", `acme/repo-${i}`, iso(T0 + i * 1_000), "cred");
  }
  assert.equal(mem.hasFreshNotVisibleRepo("U_cap", "acme/repo-0", T0 + HOUR, "cred"), false);
  assert.equal(mem.hasFreshNotVisibleRepo("U_cap", "acme/repo-2", T0 + HOUR, "cred"), false);
  assert.equal(mem.hasFreshNotVisibleRepo("U_cap", "acme/repo-3", T0 + HOUR, "cred"), true);
  assert.equal(
    mem.hasFreshNotVisibleRepo(
      "U_cap",
      `acme/repo-${MAX_CACHED_REPO_ENTRIES + 2}`,
      T0 + HOUR,
      "cred",
    ),
    true,
  );
});

void test("a legacy candidate (no credentialAt) matches only not-visible entries recorded without one", () => {
  const reach = createInMemoryIdentityReach();
  reach.noteRepoNotVisible("U_cred", "acme/app", iso(T0), "2026-10-01T00:00:00.000Z");
  reach.noteRepoNotVisible("U_legacy", "acme/app", iso(T0));
  assert.equal(reach.hasFreshNotVisibleRepo("U_cred", "acme/app", T0 + HOUR), false);
  assert.equal(
    reach.hasFreshNotVisibleRepo("U_cred", "acme/app", T0 + HOUR, "2026-10-01T00:00:00.000Z"),
    true,
  );
  assert.equal(reach.hasFreshNotVisibleRepo("U_legacy", "acme/app", T0 + HOUR), true);
  const lookup = reach.repoReach(
    [{ userId: "U_cred" }, { userId: "U_legacy" }],
    "acme/app",
    T0 + HOUR,
  );
  assert.deepEqual([...lookup.inferredNotVisible], ["U_legacy"]);
});

void test("the owner of a recorded repo counts as seen", () => {
  const reach = createInMemoryIdentityReach();
  reach.setRefreshed("U_work", snapshot({ orgs: ["acme"], repos: ["alice/tool"] }), T0);
  assert.equal(reach.hasSeenOwner("U_work", "alice", T0 + HOUR), true);
  assert.equal(reach.hasSeenOwner("U_work", "Alice", T0 + HOUR), true);
  // A prefix of an owner's login is another owner.
  assert.equal(reach.hasSeenOwner("U_work", "ali", T0 + HOUR), false);
  // A repo noted visible by a successful read counts too.
  reach.noteRepoVisible("U_work", "bob/lib", { credentialAt: "2026-10-01T00:00:00.000Z" });
  assert.equal(reach.hasSeenOwner("U_work", "bob", T0 + HOUR), true);
});

void test("repos noted between refreshes are capped, and a capped list infers no absence", () => {
  const cred = "2026-10-01T00:00:00.000Z";
  const reach = createInMemoryIdentityReach();
  reach.setRefreshed(
    "U_work",
    snapshot({ credentialAt: cred, repos: ["acme/listed"], privateRepos: ["acme/listed"] }),
    T0,
  );
  for (let i = 0; i < MAX_CACHED_REPO_ENTRIES; i++) {
    reach.noteRepoVisible("U_work", `acme/noted-${i}`, {
      visibility: "private",
      credentialAt: cred,
    });
  }
  const snap = reach.get("U_work");
  assert.ok(snap !== null);
  assert.equal(snap.repos.length, MAX_CACHED_REPO_ENTRIES);
  assert.equal(snap.privateRepos.length, MAX_CACHED_REPO_ENTRIES);
  assert.equal(snap.repos.includes("acme/listed"), false, "the oldest went first");
  assert.equal(snap.repos.at(-1), `acme/noted-${MAX_CACHED_REPO_ENTRIES - 1}`);
  assert.equal(snap.complete.repos, false);
  // The dropped repo is not inferred unseen, though it is known private.
  const lookup = reach.repoReach(
    [{ userId: "U_work", credentialAt: cred }],
    "acme/listed",
    T0 + HOUR,
    "private",
  );
  assert.deepEqual([...lookup.inferredNotVisible], []);
});
