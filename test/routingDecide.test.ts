// The routing decision (spec §8.1): which stored identity opens a PR, from inputs the router
// gathered. `decide` is pure and total: every input gives a decision or one permission ask.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decide,
  INVOLVEMENT_ORDER,
  involvementOf,
  redecide,
  type RepoPermission,
  type RoutingCandidate,
  type RoutingFacts,
  type RoutingInput,
} from "../src/routing.ts";

const OCTOCAT = "1";
const HUBOT = "2";
const MONA = "3";

const octocat = (live = true): RoutingCandidate => ({
  userId: OCTOCAT,
  login: "octocat",
  isDefault: true,
  live,
});
const hubot = (live = true): RoutingCandidate => ({
  userId: HUBOT,
  login: "hubot",
  isDefault: false,
  live,
});
const mona = (live = true): RoutingCandidate => ({
  userId: MONA,
  login: "mona",
  isDefault: false,
  live,
});

const factsOf = (facts: Partial<RoutingFacts> = {}): RoutingFacts => ({
  author: null,
  requestedReviewers: [],
  requestedTeams: [],
  hasUnreadableReviewer: false,
  assignees: [],
  participants: [],
  texts: [],
  ...facts,
});

interface InputOptions {
  candidates: RoutingInput["candidates"];
  remembered?: string | null;
  via?: readonly string[];
  visible?: readonly string[];
  notVisible?: readonly string[];
  inferredNotVisible?: readonly string[];
  noSuchPr?: boolean;
  teams?: Readonly<Record<string, readonly string[]>>;
  facts?: RoutingFacts | null;
  pastInvolvement?: Readonly<Record<string, boolean>>;
  pastInvolvementAsked?: boolean;
  permissions?: Readonly<Record<string, RepoPermission>>;
  permissionsAsked?: boolean;
}

const inputOf = (options: InputOptions): RoutingInput => ({
  candidates: options.candidates,
  remembered: options.remembered ?? null,
  via: options.via ?? [],
  reach: {
    visible: new Set(options.visible ?? []),
    notVisible: new Set(options.notVisible ?? []),
    inferredNotVisible: new Set(options.inferredNotVisible ?? []),
    noSuchPr: options.noSuchPr ?? false,
  },
  teams: new Map(
    Object.entries(options.teams ?? {}).map(([userId, teams]) => [userId, new Set(teams)]),
  ),
  facts: options.facts === undefined ? null : options.facts,
  pastInvolvement: new Map(Object.entries(options.pastInvolvement ?? {})),
  pastInvolvementAsked: options.pastInvolvementAsked ?? false,
  permissions: new Map(Object.entries(options.permissions ?? {})),
  permissionsAsked: options.permissionsAsked ?? false,
});

const decided = (
  userId: string,
  step: number,
  guess: string | null,
  notFound = false,
): { kind: "decided"; userId: string; step: number; guess: string | null; notFound: boolean } => ({
  kind: "decided",
  userId,
  step,
  guess,
  notFound,
});

/** The default found the PR and can read the repo: the usual first trial. */
const foundByDefault = { visible: [OCTOCAT], permissions: { [OCTOCAT]: "read" as const } };

void test("involvement ranks in the spec's order", () => {
  assert.deepEqual(INVOLVEMENT_ORDER, [
    "requested-reviewer",
    "author",
    "assignee",
    "participant",
    "mentioned",
  ]);
});

void test("a remembered choice decides first", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(false), mona()],
    remembered: HUBOT,
    via: [MONA],
    ...foundByDefault,
    facts: factsOf({ requestedReviewers: ["octocat"] }),
  });
  assert.deepEqual(decide(input), decided(HUBOT, 2, null));
  // An id that is not a candidate (removed, cannot act) never decides.
  assert.deepEqual(decide({ ...input, remembered: "9" }), decided(MONA, 3, null));
});

void test("a row identity decides before involvement", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(), mona(false)],
    via: [MONA],
    ...foundByDefault,
    facts: factsOf({ requestedReviewers: ["octocat"], author: "hubot" }),
  });
  assert.deepEqual(decide(input), decided(MONA, 3, null));
  assert.deepEqual(decide({ ...input, via: ["9"] }), decided(OCTOCAT, 4, null));
  // Only entries that are candidates count: one decides, two do not.
  assert.deepEqual(decide({ ...input, via: ["9", MONA] }), decided(MONA, 3, null));
  assert.deepEqual(decide({ ...input, via: [HUBOT, MONA] }), decided(OCTOCAT, 4, null));
});

void test("requested reviewer outranks author", () => {
  const facts = factsOf({ requestedReviewers: ["hubot"], author: "octocat" });
  assert.equal(involvementOf(facts, "hubot"), "requested-reviewer");
  assert.equal(involvementOf(facts, "octocat"), "author");
  assert.equal(
    involvementOf(factsOf({ requestedReviewers: ["hubot"], author: "hubot" }), "hubot"),
    "requested-reviewer",
  );
  const input = inputOf({ candidates: [octocat(), hubot()], ...foundByDefault, facts });
  assert.deepEqual(decide(input), decided(HUBOT, 4, null));
});

void test("author outranks assignee", () => {
  const facts = factsOf({ author: "hubot", assignees: ["octocat", "hubot"] });
  assert.equal(involvementOf(facts, "hubot"), "author");
  assert.equal(involvementOf(facts, "octocat"), "assignee");
  const input = inputOf({ candidates: [octocat(), hubot(false)], ...foundByDefault, facts });
  assert.deepEqual(decide(input), decided(HUBOT, 4, null));
});

void test("assignee outranks participant", () => {
  const facts = factsOf({ assignees: ["hubot"], participants: ["octocat", "hubot"] });
  assert.equal(involvementOf(facts, "hubot"), "assignee");
  assert.equal(involvementOf(facts, "octocat"), "participant");
  const input = inputOf({ candidates: [octocat(), hubot()], ...foundByDefault, facts });
  assert.deepEqual(decide(input), decided(HUBOT, 4, null));
});

void test("a participant outranks a mention", () => {
  const facts = factsOf({ participants: ["hubot"], texts: ["thanks @octocat and @hubot"] });
  assert.equal(involvementOf(facts, "hubot"), "participant");
  assert.equal(involvementOf(facts, "octocat"), "mentioned");
  const input = inputOf({ candidates: [octocat(), hubot()], ...foundByDefault, facts });
  assert.deepEqual(decide(input), decided(HUBOT, 4, null));
});

void test("a mention counts only as @login with a word boundary", () => {
  const mentioned = (text: string): boolean =>
    involvementOf(factsOf({ texts: [text] }), "hubot") === "mentioned";
  assert.equal(mentioned("@hubot can you look?"), true);
  assert.equal(mentioned("cc @hubot."), true);
  assert.equal(mentioned("(@hubot)"), true);
  assert.equal(mentioned("line one\n@hubot, line two"), true);
  assert.equal(mentioned("hubot, without the at"), false);
  assert.equal(mentioned("@hubot2 is someone else"), false);
  assert.equal(mentioned("@hubot-bot is someone else"), false);
  assert.equal(mentioned("@hubot_x is not a login"), false);
  assert.equal(mentioned("mail me at ops@hubot.dev"), false);
  assert.equal(mentioned("ask ops@hubot, please"), false);
  // GitHub's rules: no mention inside code, a package scope or a domain.
  assert.equal(mentioned("`@hubot` in code"), false);
  assert.equal(mentioned("`cc @hubot`"), false);
  assert.equal(mentioned("before\n```ts\nconst who = '@hubot';\n```\nafter"), false);
  assert.equal(mentioned("~~~\n@hubot\n~~~"), false);
  assert.equal(mentioned("```\ncode\n```\nthanks @hubot"), true);
  assert.equal(mentioned("```\na\n```\nthen @hubot\n```\nb\n```"), true);
  assert.equal(mentioned("`code` then @hubot"), true);
  assert.equal(mentioned("bump @hubot/utils to 2.0"), false);
  assert.equal(mentioned("see @hubot.dev"), false);
  // A login with regex syntax is matched literally.
  assert.equal(involvementOf(factsOf({ texts: ["@hubot here"] }), "hub.t"), null);

  const input = inputOf({
    candidates: [octocat(), hubot()],
    ...foundByDefault,
    facts: factsOf({ texts: ["ops@hubot.dev", "@octocat please"] }),
  });
  assert.deepEqual(decide(input), decided(OCTOCAT, 4, null));
});

void test("involvement compares logins case-insensitively", () => {
  assert.equal(
    involvementOf(factsOf({ requestedReviewers: ["HuBot"] }), "hubot"),
    "requested-reviewer",
  );
  assert.equal(involvementOf(factsOf({ author: "HUBOT" }), "hubot"), "author");
  assert.equal(involvementOf(factsOf({ assignees: ["Hubot"] }), "hubot"), "assignee");
  assert.equal(involvementOf(factsOf({ participants: ["hUBOT"] }), "hubot"), "participant");
  assert.equal(involvementOf(factsOf({ texts: ["hey @HUBOT"] }), "hubot"), "mentioned");
  assert.equal(involvementOf(factsOf({ author: "hubot" }), "HuBot"), "author");
  assert.equal(involvementOf(factsOf({ author: "someone" }), "hubot"), null);
});

void test("a missing PR in a visible repo is notFound on the default and decides nothing else", () => {
  const input = inputOf({
    candidates: [hubot(), octocat(), mona()],
    visible: [OCTOCAT],
    noSuchPr: true,
    permissions: { [OCTOCAT]: "read" },
  });
  // The default, though stored second; no permission ask for the others, no guess.
  assert.deepEqual(decide(input), decided(OCTOCAT, 8, null, true));
  // With no default among the candidates, the first stored.
  assert.deepEqual(
    decide({ ...input, candidates: [hubot(), mona()] }),
    decided(HUBOT, 8, null, true),
  );
});

void test("a missing PR the default cannot see is notFound on the first stored that can", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(), mona()],
    visible: [HUBOT],
    notVisible: [OCTOCAT],
    noSuchPr: true,
    permissions: { [HUBOT]: "read" },
  });
  assert.deepEqual(decide(input), decided(HUBOT, 8, null, true));
});

void test("two requested reviewers tie and ask for permissions once", () => {
  const facts = factsOf({ requestedReviewers: ["mona", "hubot"], author: "octocat" });
  const input = inputOf({ candidates: [octocat(), hubot(), mona()], ...foundByDefault, facts });
  // The author's lower rank does not break the tie; the asked ids are in stored order.
  assert.deepEqual(decide(input), { kind: "needs-permissions", among: [HUBOT, MONA] });
  // A tie member whose permission is known, or who is not live, is not asked.
  assert.deepEqual(
    decide(
      inputOf({
        candidates: [octocat(), hubot(), mona(false)],
        visible: [OCTOCAT, HUBOT],
        permissions: { [OCTOCAT]: "read", [HUBOT]: "read" },
        facts: factsOf({ requestedReviewers: ["hubot", "mona", "octocat"] }),
      }),
    ),
    decided(OCTOCAT, 8, "tied"),
  );
  // Once asked, never again, even with answers missing.
  assert.deepEqual(decide({ ...input, permissionsAsked: true }), decided(HUBOT, 8, "tied"));
  assert.deepEqual(
    decide({
      ...input,
      permissions: new Map([
        [OCTOCAT, "read"],
        [HUBOT, "read"],
        [MONA, "read"],
      ]),
      permissionsAsked: true,
    }),
    decided(HUBOT, 8, "tied"),
  );
});

void test("the only writer wins as a write-access guess", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(), mona()],
    visible: [OCTOCAT],
    facts: factsOf({ requestedReviewers: ["hubot", "mona"] }),
    permissions: { [OCTOCAT]: "write", [HUBOT]: "read", [MONA]: "write" },
    permissionsAsked: true,
  });
  // The default writes too, but it is not in the tie.
  assert.deepEqual(decide(input), decided(MONA, 6, "write-access"));
});

void test("several writers narrow the tie to the writers", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(), mona()],
    visible: [OCTOCAT],
    facts: factsOf(),
    permissions: { [OCTOCAT]: "read", [HUBOT]: "write", [MONA]: "write" },
    pastInvolvementAsked: true,
    permissionsAsked: true,
  });
  assert.deepEqual(decide(input), decided(HUBOT, 8, "default"));
  assert.deepEqual(
    decide({ ...input, facts: factsOf({ assignees: ["hubot", "mona"] }) }),
    decided(HUBOT, 8, "tied"),
  );
});

void test("a tie with no writer is unchanged by write access", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(), mona()],
    visible: [OCTOCAT],
    facts: factsOf({ requestedReviewers: ["octocat", "mona"] }),
    permissions: { [OCTOCAT]: "read", [HUBOT]: "write", [MONA]: "unknown" },
    permissionsAsked: true,
  });
  assert.deepEqual(decide(input), decided(OCTOCAT, 8, "tied"));
});

void test("nobody involved, only the default live and reading falls to the default as a default guess", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(false)],
    ...foundByDefault,
    facts: factsOf({ author: "someone", participants: ["someone", "Copilot"] }),
    pastInvolvement: { [OCTOCAT]: false },
  });
  // The default is the only visible member and hubot is not live, but nobody was found unable
  // to see the repo: not a reach guess.
  assert.deepEqual(decide(input), decided(OCTOCAT, 8, "default"));
});

void test("no facts because every live candidate was skipped is an unchecked guess", () => {
  const input = inputOf({ candidates: [hubot(), octocat(), mona(false)] });
  assert.deepEqual(decide(input), decided(OCTOCAT, 8, "unchecked"));
});

void test("no facts with the default not-visible and two non-live left is an unchecked guess on the first stored", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(false), mona(false)],
    notVisible: [OCTOCAT],
  });
  assert.deepEqual(decide(input), decided(HUBOT, 8, "unchecked"));
});

void test("a tie without the default picks the first in stored order", () => {
  const input = inputOf({
    candidates: [octocat(), mona(), hubot()],
    visible: [OCTOCAT],
    facts: factsOf({ requestedReviewers: ["hubot", "mona"] }),
    permissions: { [OCTOCAT]: "read", [HUBOT]: "read", [MONA]: "read" },
    permissionsAsked: true,
  });
  assert.deepEqual(decide(input), decided(MONA, 8, "tied"));
  assert.deepEqual(
    decide(
      inputOf({
        candidates: [octocat(), mona(), hubot()],
        visible: [MONA, HUBOT],
        notVisible: [OCTOCAT],
        facts: factsOf(),
        permissions: { [MONA]: "read", [HUBOT]: "read" },
        pastInvolvementAsked: true,
        permissionsAsked: true,
      }),
    ),
    decided(MONA, 8, "default"),
  );
});

void test("a pool of one is not a guess", () => {
  const input = inputOf({
    candidates: [octocat(), hubot()],
    visible: [HUBOT],
    notVisible: [OCTOCAT],
    facts: factsOf(),
    permissions: { [HUBOT]: "read" },
  });
  assert.deepEqual(decide(input), decided(HUBOT, 7, null));
});

void test("the only visible identity is a reach guess only after another was found not-visible", () => {
  const base = {
    visible: [HUBOT],
    facts: factsOf(),
    permissions: { [HUBOT]: "read" as const },
    pastInvolvementAsked: true,
  };
  // mona could not see the repo, but octocat is not live (never checked): must NOT claim a
  // reach guess for hubot; falls through to step 8 default guess.
  assert.deepEqual(
    decide(inputOf({ ...base, candidates: [octocat(false), hubot(), mona()], notVisible: [MONA] })),
    decided(OCTOCAT, 8, "default"),
  );
  // Nobody was found unable to see it: the default.
  assert.deepEqual(
    decide(inputOf({ ...base, candidates: [octocat(false), hubot()] })),
    decided(OCTOCAT, 8, "default"),
  );
  // Another tie member is live (it was skipped): not reach either.
  assert.deepEqual(
    decide(
      inputOf({
        ...base,
        candidates: [octocat(false), hubot(), mona(), { ...mona(), userId: "4", login: "lena" }],
        notVisible: [MONA],
        permissionsAsked: true,
      }),
    ),
    decided(OCTOCAT, 8, "default"),
  );
});

void test("every live identity not-visible and nobody else is notFound", () => {
  const input = inputOf({ candidates: [hubot(), octocat()], notVisible: [OCTOCAT, HUBOT] });
  assert.deepEqual(decide(input), decided(OCTOCAT, 8, null, true));
});

void test("every live identity not-visible binds the remaining non-live identity", () => {
  const input = inputOf({ candidates: [octocat(), hubot(false)], notVisible: [OCTOCAT] });
  assert.deepEqual(decide(input), decided(HUBOT, 7, null));
});

void test("redecide drops the dead winner without asking for permissions", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(false), mona()],
    ...foundByDefault,
    facts: factsOf({ requestedReviewers: ["mona", "hubot"] }),
  });
  assert.deepEqual(decide(input), { kind: "needs-permissions", among: [MONA] });
  // hubot won a step 4 elsewhere; with it dead, mona is the one requested reviewer left.
  assert.deepEqual(redecide(input, HUBOT), decided(MONA, 4, null));
  // A tie left after the exclusion settles without permissions, keeping "tied" when involved.
  const lena = { ...mona(), userId: "4", login: "lena" };
  const tied = inputOf({
    candidates: [octocat(), hubot(false), mona(), lena],
    ...foundByDefault,
    facts: factsOf({ requestedReviewers: ["hubot", "mona", "lena"] }),
  });
  assert.deepEqual(redecide(tied, HUBOT), decided(MONA, 8, "tied"));
  const lowerTied = inputOf({
    candidates: [octocat(), hubot(false), mona(), lena],
    ...foundByDefault,
    facts: factsOf({ author: "hubot", assignees: ["mona", "lena"] }),
  });
  assert.deepEqual(redecide(lowerTied, HUBOT), decided(MONA, 8, "tied"));
  const noneLeftInvolved = inputOf({
    candidates: [octocat(), hubot(false), mona()],
    ...foundByDefault,
    facts: factsOf({ author: "hubot" }),
  });
  assert.deepEqual(redecide(noneLeftInvolved, HUBOT), decided(OCTOCAT, 8, "default"));
});

void test("redecide of a dead remembered or row identity is unchecked with no reads", () => {
  const remembered = inputOf({ candidates: [octocat(), hubot(false)], remembered: HUBOT });
  assert.deepEqual(decide(remembered), decided(HUBOT, 2, null));
  assert.deepEqual(redecide(remembered, HUBOT), decided(OCTOCAT, 8, "unchecked"));

  const row = inputOf({ candidates: [octocat(false), hubot(), mona()], via: [OCTOCAT] });
  assert.deepEqual(redecide(row, OCTOCAT), decided(HUBOT, 8, "unchecked"));

  // A remembered choice that is not the dead winner still decides.
  const both = inputOf({
    candidates: [octocat(), hubot(), mona()],
    remembered: MONA,
    via: [HUBOT],
  });
  assert.deepEqual(redecide(both, HUBOT), decided(MONA, 2, null));
});

void test("redecide with a field narrowed by reach binds the last visible-able identity as step 7", () => {
  const lena = { ...mona(false), userId: "4", login: "lena" };
  const input = inputOf({
    candidates: [octocat(), hubot(), mona(false), lena],
    notVisible: [OCTOCAT, HUBOT],
  });
  assert.deepEqual(decide(input), decided(MONA, 8, "unchecked"));
  // As decide would answer without mona: lena is the only one left that might see the repo.
  assert.deepEqual(redecide(input, MONA), decided("4", 7, null));
  assert.deepEqual(
    decide({ ...input, candidates: [octocat(), hubot(), lena] }),
    decided("4", 7, null),
  );
});

void test("redecide of a dead involved winner with one identity left is a guess", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(false)],
    ...foundByDefault,
    facts: factsOf({ author: "hubot" }),
  });
  assert.deepEqual(decide(input), decided(HUBOT, 4, null));
  // hubot can see the repo too, so octocat being the one left is a guess, not reach.
  assert.deepEqual(redecide(input, HUBOT), decided(OCTOCAT, 8, "default"));
});

void test("redecide keeps a missing PR notFound and with nobody left keeps the dead winner", () => {
  const missing = inputOf({
    candidates: [octocat(), hubot(false)],
    visible: [OCTOCAT],
    noSuchPr: true,
  });
  assert.deepEqual(redecide(missing, OCTOCAT), decided(HUBOT, 8, null, true));
  // Nothing else to bind: the winner is kept as is, and meets its own sign-in answer.
  assert.deepEqual(
    redecide(inputOf({ candidates: [hubot(false)] }), HUBOT),
    decided(HUBOT, 8, "unchecked"),
  );
});

void test("a team review request in reach teams makes a requested reviewer and outranks author", () => {
  const facts = factsOf({ author: "octocat", requestedTeams: ["octo/core"] });
  assert.equal(involvementOf(facts, "hubot", new Set(["octo/core"])), "requested-reviewer");
  assert.equal(involvementOf(facts, "hubot", new Set(["octo/other"])), null);
  assert.equal(involvementOf(facts, "hubot"), null);
  const input = inputOf({
    candidates: [octocat(), hubot(false)],
    ...foundByDefault,
    facts,
    teams: { [HUBOT]: ["octo/core"] },
  });
  assert.deepEqual(decide(input), decided(HUBOT, 4, null));
  // Without the team, the author wins.
  assert.deepEqual(decide({ ...input, teams: new Map() }), decided(OCTOCAT, 4, null));
});

void test("inference alone narrowing the pool to one is a reach guess; this call's not-visible is not", () => {
  const facts = factsOf({ author: "someone" });
  // hubot is inferred unable to see the repo (and not live): octocat is a reach guess.
  const inferred = inputOf({
    candidates: [octocat(), hubot(false)],
    ...foundByDefault,
    facts,
    inferredNotVisible: [HUBOT],
  });
  assert.deepEqual(decide(inferred), decided(OCTOCAT, 7, "reach"));
  // hubot was found unable to see it in this call: the last one standing, silently.
  assert.deepEqual(
    decide({
      ...inferred,
      reach: { ...inferred.reach, notVisible: new Set([HUBOT]) },
    }),
    decided(OCTOCAT, 7, null),
  );
  // Involved in the PR, hubot can see it after all: back in the pool, it wins step 4.
  assert.deepEqual(
    decide({ ...inferred, facts: factsOf({ requestedReviewers: ["hubot"] }) }),
    decided(HUBOT, 4, null),
  );
  // Every candidate inferred out excludes nobody.
  assert.deepEqual(
    decide({
      ...inferred,
      reach: { ...inferred.reach, inferredNotVisible: new Set([OCTOCAT, HUBOT]) },
      pastInvolvementAsked: true,
    }),
    decided(OCTOCAT, 8, "default"),
  );
});

void test("past repo involvement asks live unknown candidates only when nobody is involved, and outranks write access", () => {
  const input = inputOf({
    candidates: [octocat(), hubot(), mona(false)],
    ...foundByDefault,
    facts: factsOf({ author: "someone" }),
    pastInvolvement: { [MONA]: false },
  });
  assert.deepEqual(decide(input), { kind: "needs-past-involvement", among: [OCTOCAT, HUBOT] });
  const asked = {
    ...input,
    pastInvolvement: new Map([
      [OCTOCAT, false],
      [HUBOT, true],
      [MONA, false],
    ]),
    pastInvolvementAsked: true,
  };
  // The only identity that worked in the repo wins before any write-access ask.
  assert.deepEqual(decide(asked), decided(HUBOT, 5, "repo-involvement"));
  // Two that did narrow the tie; write access settles between them.
  assert.deepEqual(
    decide({ ...asked, pastInvolvement: new Map([...asked.pastInvolvement, [MONA, true]]) }),
    { kind: "needs-permissions", among: [HUBOT] },
  );
  // Someone involved in the PR: step 5 never asks.
  assert.deepEqual(decide({ ...input, facts: factsOf({ assignees: ["octocat", "hubot"] }) }), {
    kind: "needs-permissions",
    among: [HUBOT],
  });
});

void test("redecide after a dead step-5 or inferred-step-7 winner settles with no new reads", () => {
  // Step 5: hubot (not live) worked in the repo, as did mona; octocat's answer is unknown.
  const past = inputOf({
    candidates: [octocat(), hubot(false), mona()],
    ...foundByDefault,
    facts: factsOf({ author: "someone" }),
    pastInvolvement: { [HUBOT]: true, [MONA]: true },
  });
  assert.deepEqual(decide(past), { kind: "needs-past-involvement", among: [OCTOCAT] });
  assert.deepEqual(
    redecide({ ...past, pastInvolvementAsked: true }, MONA),
    decided(HUBOT, 5, "repo-involvement"),
  );
  // With hubot dead, mona is the only one left that worked in the repo; nothing is asked.
  assert.deepEqual(redecide(past, HUBOT), decided(MONA, 5, "repo-involvement"));

  // Step 7 by inference: octocat was found unable to see the repo, mona is inferred unable, so
  // hubot (not live) is a reach guess.
  const inferred = inputOf({
    candidates: [octocat(), hubot(false), mona(false)],
    notVisible: [OCTOCAT],
    inferredNotVisible: [MONA],
  });
  // Nothing was read, so it is an unchecked guess on the one inference leaves.
  assert.deepEqual(decide(inferred), decided(HUBOT, 8, "unchecked"));
  assert.deepEqual(
    decide({ ...inferred, facts: factsOf({ author: "someone" }) }),
    decided(HUBOT, 7, "reach"),
  );
  // With hubot dead, mona is the last one that might see it: inference excludes nobody then.
  assert.deepEqual(redecide(inferred, HUBOT), decided(MONA, 7, null));
});

void test("with no facts, inference alone narrowing the pool to one is an unchecked guess, not reach", () => {
  const input = inputOf({ candidates: [octocat(), hubot(false)], inferredNotVisible: [HUBOT] });
  assert.deepEqual(decide(input), decided(OCTOCAT, 8, "unchecked"));
  // This call's not-visible still binds the last one standing without facts.
  assert.deepEqual(
    decide(inputOf({ candidates: [octocat(), hubot(false)], notVisible: [OCTOCAT] })),
    decided(HUBOT, 7, null),
  );
});
