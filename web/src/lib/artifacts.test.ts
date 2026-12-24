import { describe, expect, it } from "vitest";
import type { ArtifactRelation } from "@purr/api-types";
import type { CommentLinkContext } from "./commentLinkTarget.ts";

import {
  makeArtifact,
  makeArtifactVersion,
  makeArtifactsPayload,
  makeSession,
} from "../test/fixtures.tsx";
import {
  ARTIFACT_GROUP_LABELS,
  ARTIFACT_MARKDOWN_PREVIEW_CHARS,
  FRAME_ALLOW,
  artifactAuthors,
  filterArtifacts,
  frameLinkAction,
  groupArtifacts,
  markdownPrefix,
  missingEvidence,
  openArtifactOf,
  parseFrameMessage,
  answeredForOtherHead,
  relationPill,
  selectionOf,
  headRelation,
  hasText,
  newerPushSentence,
  shortOid,
  shownVersion,
} from "./artifacts.ts";

const C = "c1f7f3f0000000000000000000000000000000000".slice(0, 40);
const HEAD = "aaaaaaa0000000000000000000000000000000000".slice(0, 40);
const OLD = "0ef5e5f0000000000000000000000000000000000".slice(0, 40);

const at = (
  relation: ArtifactRelation,
  overrides: { revision?: string | null; commitsBehind?: number | null } = {},
) =>
  makeArtifactVersion({
    relation,
    revision: overrides.revision === undefined ? OLD : overrides.revision,
    ...(overrides.commitsBehind === undefined ? {} : { commitsBehind: overrides.commitsBehind }),
  });

describe("groupArtifacts", () => {
  it("groups follow relations; selected-null rows go to 'No version for this commit'", () => {
    const list = [
      makeArtifact({ key: "m", number: 9, selected: null, newest: at("other-commit") }),
      makeArtifact({ key: "u", number: 5, selected: at("unknown-commit") }),
      makeArtifact({ key: "n", number: 6, selected: at("newer-upstream") }),
      makeArtifact({ key: "o", number: 4, selected: at("other-commit") }),
      makeArtifact({ key: "w", number: 3, selected: at("pr-wide", { revision: null }) }),
      makeArtifact({ key: "t2", number: 2, selected: at("this-commit") }),
      makeArtifact({ key: "t1", number: 1, selected: at("this-commit") }),
    ];
    const groups = groupArtifacts(list);
    expect(groups.map((g) => [g.id, g.label, g.items.map((a) => a.key)])).toEqual([
      ["this-commit", "This commit", ["t1", "t2"]],
      ["pr-wide", "PR-wide", ["w"]],
      ["other-commit", "Other commits", ["o", "u"]],
      ["newer-upstream", "Newer push", ["n"]],
      ["missing", "No version for this commit", ["m"]],
    ]);
  });

  it("a row whose commit list was cut short without it is never 'No version for this commit'", () => {
    const list = [
      makeArtifact({ key: "c", number: 2, selected: null, selectedKnown: false }),
      makeArtifact({ key: "m", number: 1, selected: null }),
    ];
    expect(groupArtifacts(list).map((g) => [g.id, g.label, g.items.map((a) => a.key)])).toEqual([
      ["missing", "No version for this commit", ["m"]],
      ["unloaded", "Couldn't load this commit's version", ["c"]],
    ]);
  });

  it("omits empty groups and keeps number order, unnumbered last", () => {
    const list = [
      makeArtifact({ key: "b", number: null, selected: at("pr-wide") }),
      makeArtifact({ key: "a", number: 2, selected: at("pr-wide") }),
    ];
    expect(groupArtifacts(list)).toEqual([
      { id: "pr-wide", label: ARTIFACT_GROUP_LABELS["pr-wide"], items: [list[1], list[0]] },
    ]);
  });
});

describe("filterArtifacts", () => {
  const list = [
    makeArtifact({
      key: "a",
      selected: makeArtifactVersion({
        title: "Coverage Report",
        createdBy: { login: "alice", isBot: false },
      }),
    }),
    makeArtifact({
      key: "b",
      format: "html",
      selected: null,
      newest: makeArtifactVersion({
        title: "Bundle size",
        createdBy: { login: "report-bot", isBot: true },
      }),
    }),
  ];

  it("filter matches titles case-insensitively, not authors", () => {
    expect(filterArtifacts(list, "coverage").map((a) => a.key)).toEqual(["a"]);
    expect(filterArtifacts(list, "BUNDLE").map((a) => a.key)).toEqual(["b"]);
    expect(filterArtifacts(list, "alice")).toEqual([]);
    expect(filterArtifacts(list, "  ").map((a) => a.key)).toEqual(["a", "b"]);
  });

  it("narrows by author and format", () => {
    expect(filterArtifacts(list, "", { author: "report-bot" }).map((a) => a.key)).toEqual(["b"]);
    expect(filterArtifacts(list, "", { format: "markdown" }).map((a) => a.key)).toEqual(["a"]);
    expect(filterArtifacts(list, "coverage", { format: "html" })).toEqual([]);
  });

  it("lists the authors present, once each, in name order", () => {
    expect(artifactAuthors([...list, list[0]!])).toEqual(["alice", "report-bot"]);
  });
});

describe("relationPill", () => {
  it("relationPill wording for every relation", () => {
    const atHead = makeArtifactsPayload([], { commit: HEAD, displayedHead: HEAD });
    const older = makeArtifactsPayload([], { commit: C, displayedHead: HEAD });
    expect(relationPill(at("this-commit"), atHead)).toBe("Current commit");
    // The commit's own version off the head: how far behind the head that commit is.
    expect(relationPill(at("this-commit", { revision: C, commitsBehind: 3 }), older)).toBe(
      "3 commits behind",
    );
    expect(relationPill(at("this-commit", { revision: C, commitsBehind: 1 }), older)).toBe(
      "1 commit behind",
    );
    expect(relationPill(at("this-commit", { revision: C, commitsBehind: null }), older)).toBe(
      "Outdated",
    );
    expect(relationPill(at("pr-wide", { revision: null }), atHead)).toBe("No associated commit");
    expect(relationPill(at("other-commit"), atHead)).toBe("Outdated");
    expect(relationPill(at("other-commit"), older)).toBe("From 0ef5e5f");
    expect(relationPill(at("newer-upstream"), atHead)).toBe("Newer push");
    expect(relationPill(at("unknown-commit"), atHead)).toBe("Unknown commit");
  });
});

describe("missingEvidence", () => {
  const payload = makeArtifactsPayload([], { commit: C, displayedHead: HEAD });
  it("names the commit and where the newest version was published", () => {
    const a = makeArtifact({ selected: null, newest: at("other-commit") });
    expect(missingEvidence(a, payload)).toBe("No version for c1f7f3f · last published for 0ef5e5f");
  });
  it("names a newest version with no commit", () => {
    const a = makeArtifact({ selected: null, newest: at("pr-wide", { revision: null }) });
    expect(missingEvidence(a, payload)).toBe(
      "No version for c1f7f3f · last published with no associated commit",
    );
  });
  it("says nothing for a row that has a version", () => {
    expect(missingEvidence(makeArtifact({ selected: at("this-commit") }), payload)).toBeNull();
  });
  it("a commit list cut short without the artifact claims no missing version", () => {
    const a = makeArtifact({ selected: null, selectedKnown: false, newest: at("other-commit") });
    expect(missingEvidence(a, payload)).toBe(
      "Couldn't load this commit's version · last published for 0ef5e5f",
    );
  });
});

describe("shortOid", () => {
  it("is seven characters", () => {
    expect(shortOid(OLD)).toBe("0ef5e5f");
  });
});

describe("newerPushSentence", () => {
  it("names the push and says to refresh", () => {
    expect(newerPushSentence(OLD)).toBe("For a newer push (0ef5e5f) · Refresh to review it");
  });
});

describe("hasText", () => {
  it("is false for nothing, an empty body and a blank one", () => {
    for (const text of [null, undefined, "", "  \n\t "]) expect(hasText(text)).toBe(false);
    expect(hasText(" <p>x</p> ")).toBe(true);
  });
});

describe("shownVersion", () => {
  it("the commit's own, else the newest; the newest when asked for", () => {
    const own = at("this-commit");
    const newest = at("other-commit");
    expect(shownVersion(makeArtifact({ selected: own, newest }))).toBe(own);
    expect(shownVersion(makeArtifact({ selected: own, newest }), "newest")).toBe(newest);
    expect(shownVersion(makeArtifact({ selected: null, newest }))).toBe(newest);
    expect(shownVersion(makeArtifact({ selected: null, selectedKnown: false, newest }))).toBe(
      newest,
    );
  });
});

describe("headRelation (the reader card's head, F10)", () => {
  const atHead = makeArtifactsPayload([], { commit: HEAD, displayedHead: HEAD });
  const older = makeArtifactsPayload([], { commit: C, displayedHead: HEAD });
  const none = { label: null, commit: null, reviewable: false, behind: null };

  it("the commit's own version: 'Current commit' at the head, a plain chip and count off it", () => {
    expect(headRelation(at("this-commit", { revision: HEAD }), atHead, true)).toEqual({
      ...none,
      label: "Current commit",
    });
    // Already the commit under review: a chip selecting it would do nothing, so it is no button.
    expect(headRelation(at("this-commit", { revision: C, commitsBehind: 3 }), older, true)).toEqual(
      {
        ...none,
        commit: C,
        reviewable: false,
        behind: "(3 commits behind)",
      },
    );
    expect(headRelation(at("this-commit", { revision: C, commitsBehind: 1 }), older, true)).toEqual(
      {
        ...none,
        commit: C,
        reviewable: false,
        behind: "(1 commit behind)",
      },
    );
    expect(
      headRelation(at("this-commit", { revision: C, commitsBehind: null }), older, true),
    ).toEqual({
      ...none,
      commit: C,
      reviewable: false,
    });
  });

  it("another commit's: its chip, with the count only where the sentence gives one", () => {
    const other = (n: number | null) => at("other-commit", { revision: OLD, commitsBehind: n });
    expect(headRelation(other(3), atHead, true)).toEqual({
      ...none,
      commit: OLD,
      reviewable: true,
      behind: "(3 commits behind)",
    });
    expect(headRelation(other(null), atHead, true)).toEqual({
      ...none,
      commit: OLD,
      reviewable: true,
    });
    // "From 0ef5e5f" for an older commit: no count.
    expect(headRelation(other(3), older, true)).toEqual({ ...none, commit: OLD, reviewable: true });
  });

  it("a commit the session's loaded list doesn't hold yet gets a plain chip, whatever its relation", () => {
    // Paging incomplete: the displayed head is `other-commit` from an older C, but not selectable.
    const head = makeArtifactVersion({
      relation: "other-commit",
      revision: HEAD,
      selectable: false,
    });
    expect(headRelation(head, older, true)).toEqual({ ...none, commit: HEAD, reviewable: false });
  });

  it("a commit the server can select but this tab's session doesn't hold gets a plain chip", () => {
    // Commit paging: the server's list is ahead of the tab's session.
    const other = at("other-commit", { revision: OLD, commitsBehind: null });
    expect(headRelation(other, atHead, false)).toEqual({ ...none, commit: OLD, reviewable: false });
  });

  it("'PR-wide', 'Newer push' with a plain chip, and an unknown commit's chip alone", () => {
    expect(headRelation(at("pr-wide", { revision: null }), atHead, true)).toEqual({
      ...none,
      label: "PR-wide",
    });
    expect(headRelation(at("newer-upstream"), atHead, true)).toEqual({
      ...none,
      label: "Newer push",
      commit: OLD,
    });
    expect(headRelation(at("unknown-commit"), atHead, true)).toEqual({ ...none, commit: OLD });
  });
});

describe("markdownPrefix", () => {
  it("markdownPrefix returns short text whole", () => {
    expect(markdownPrefix("# Title\n\nbody\n", 64)).toEqual({
      prefix: "# Title\n\nbody\n",
      truncated: false,
    });
    const exact = "x".repeat(10);
    expect(markdownPrefix(exact, 10)).toEqual({ prefix: exact, truncated: false });
  });

  it("markdownPrefix cuts at a line and closes an open fence", () => {
    const text = ["intro", "````ts", "const a = 1;", "```", "const b = 2;", "````", "after"].join(
      "\n",
    );
    // The limit falls inside "const b = 2;": the cut is at the line before it, inside the
    // four-backtick fence (the inner ``` does not close it).
    const limit = text.indexOf("const b") + 3;
    expect(markdownPrefix(text, limit)).toEqual({
      prefix: ["intro", "````ts", "const a = 1;", "```", "````"].join("\n"),
      truncated: true,
    });
  });

  it("a tilde fence is closed with tildes; a closed fence gets nothing", () => {
    const tilde = ["~~~", "one", "two", "three"].join("\n");
    expect(markdownPrefix(tilde, tilde.indexOf("three") + 1).prefix).toBe(
      ["~~~", "one", "two", "~~~"].join("\n"),
    );
    const closed = ["```", "a", "```", "tail line"].join("\n");
    expect(markdownPrefix(closed, closed.indexOf("tail") + 2).prefix).toBe(
      ["```", "a", "```"].join("\n"),
    );
  });

  it("a CRLF body's open fence is closed, and the prefix is the original text", () => {
    const text = ["intro", "```ts", "const a = 1;", "const b = 2;", "```", "after"].join("\r\n");
    const limit = text.indexOf("const b") + 3;
    const { prefix, truncated } = markdownPrefix(text, limit);
    expect(truncated).toBe(true);
    const cut = text.lastIndexOf("\n", limit);
    expect(prefix).toBe(`${text.slice(0, cut)}\n\`\`\``);
  });

  it("a single line longer than the limit is cut at the limit", () => {
    expect(markdownPrefix("y".repeat(20), 8)).toEqual({ prefix: "y".repeat(8), truncated: true });
  });

  it("the default limit is 64 KiB of characters", () => {
    expect(ARTIFACT_MARKDOWN_PREVIEW_CHARS).toBe(64 * 1024);
    const line = `${"z".repeat(1023)}\n`;
    const { prefix, truncated } = markdownPrefix(line.repeat(100));
    expect(truncated).toBe(true);
    expect(prefix.length).toBeLessThanOrEqual(ARTIFACT_MARKDOWN_PREVIEW_CHARS);
    expect(prefix).toBe(line.repeat(64).slice(0, -1));
  });
});

describe("answeredForOtherHead", () => {
  it("compares the answer's displayed head with the session's, by identity", () => {
    const session = makeSession({ head: "head-sha" });
    expect(answeredForOtherHead(makeArtifactsPayload([]), session)).toBe(false);
    expect(
      answeredForOtherHead(makeArtifactsPayload([], { displayedHead: "old-head" }), session),
    ).toBe(true);
  });
});

describe("parseFrameMessage", () => {
  // The frame's window, and any other source.
  const frame = window;
  const other = new MessageChannel().port1;
  const from = (source: MessageEventSource | null, data: unknown): MessageEvent =>
    new MessageEvent("message", { data, source });

  it("accepts an http(s) link and Escape from the frame", () => {
    expect(
      parseFrameMessage(
        from(frame, { type: "purr-artifact-link", href: "https://x.test/a" }),
        frame,
      ),
    ).toEqual({ type: "link", href: "https://x.test/a" });
    expect(
      parseFrameMessage(from(frame, { type: "purr-artifact-link", href: "http://x.test/" }), frame),
    ).toEqual({ type: "link", href: "http://x.test/" });
    expect(parseFrameMessage(from(frame, { type: "purr-artifact-escape" }), frame)).toEqual({
      type: "escape",
    });
  });

  it("accepts the expired page's report from the frame only", () => {
    const data = { type: "purr-artifact-expired" };
    expect(parseFrameMessage(from(frame, data), frame)).toEqual({ type: "expired" });
    expect(parseFrameMessage(from(other, data), frame)).toBeNull();
  });

  it("accepts the helper's hello and pong from the frame only, with string fields", () => {
    const hello = { type: "purr-artifact-hello", nonce: "a1b2" };
    const pong = { type: "purr-artifact-pong", n: "p-1", nonce: "a1b2" };
    expect(parseFrameMessage(from(frame, hello), frame)).toEqual({ type: "hello", nonce: "a1b2" });
    expect(parseFrameMessage(from(frame, pong), frame)).toEqual({
      type: "pong",
      n: "p-1",
      nonce: "a1b2",
    });
    expect(parseFrameMessage(from(other, hello), frame)).toBeNull();
    expect(parseFrameMessage(from(other, pong), frame)).toBeNull();
    for (const data of [
      { type: "purr-artifact-hello" },
      { type: "purr-artifact-hello", nonce: 7 },
      { type: "purr-artifact-hello", nonce: "" },
      { type: "purr-artifact-pong", n: "p-1" },
      { type: "purr-artifact-pong", nonce: "a1b2" },
      { type: "purr-artifact-pong", n: 1, nonce: "a1b2" },
    ]) {
      expect(parseFrameMessage(from(frame, data), frame)).toBeNull();
    }
  });

  it("ignores another source, and anything when there is no frame", () => {
    const data = { type: "purr-artifact-escape" };
    expect(parseFrameMessage(from(other, data), frame)).toBeNull();
    expect(parseFrameMessage(from(null, data), null)).toBeNull();
    expect(parseFrameMessage(from(frame, data), null)).toBeNull();
  });

  it("ignores other schemes, unparseable hrefs and malformed data", () => {
    for (const data of [
      { type: "purr-artifact-link", href: "javascript:alert(1)" },
      { type: "purr-artifact-link", href: "data:text/html,<b>x</b>" },
      { type: "purr-artifact-link", href: "file:///etc/passwd" },
      { type: "purr-artifact-link", href: "/relative" },
      { type: "purr-artifact-link", href: { baseVal: "https://x.test/" } },
      { type: "purr-artifact-link" },
      { type: "other" },
      "purr-artifact-escape",
      null,
    ]) {
      expect(parseFrameMessage(from(frame, data), frame)).toBeNull();
    }
  });

  const scheme = (value: unknown, prefersDark: unknown = false, metas?: unknown) => ({
    type: "purr-artifact-scheme",
    scheme: value,
    prefersDark,
    ...(metas === undefined ? {} : { metas }),
  });
  const used = (value: unknown, prefersDark = false, metas?: unknown) =>
    parseFrameMessage(from(frame, scheme(value, prefersDark, metas)), frame);
  const LIGHT = { type: "scheme", scheme: "light" };
  const DARK = { type: "scheme", scheme: "dark" };

  it("reads a scheme report as the document's used scheme", () => {
    // Declared only dark: dark whatever the frame prefers. `only` may lead or trail.
    for (const value of ["dark", "dark only", "only dark"]) {
      expect(used(value)).toEqual(DARK);
      expect(used(value, true)).toEqual(DARK);
    }
    // Dark-capable: the frame's own preference picks (WebKitGTK's follows the OS, not purr).
    for (const value of ["light dark", "dark light", "light dark only", "only light dark"]) {
      expect(used(value)).toEqual(LIGHT);
      expect(used(value, true)).toEqual(DARK);
    }
    // Light, or nothing declared: light even when the frame prefers dark.
    for (const value of ["normal", "light", "light only", "only light"]) {
      expect(used(value, true)).toEqual(LIGHT);
    }
    // Case and whitespace as an author may write a meta's content.
    expect(used("  Light\t\nDARK ", true)).toEqual(DARK);
    expect(used("ONLY   dark")).toEqual(DARK);
    expect(used("\fdark\r")).toEqual(DARK);
  });

  it("ignores custom identifiers, as browsers do", () => {
    for (const value of ["dark foo", "foo dark", "foo dark only", "--x dark"]) {
      expect(used(value)).toEqual(DARK);
    }
    expect(used("foo light dark", true)).toEqual(DARK);
    // Nothing but custom identifiers declares no scheme.
    expect(used("foo bar", true)).toEqual(LIGHT);
  });

  it("counts any invalid scheme value as light", () => {
    for (const value of [
      "",
      "   ",
      "normal dark",
      "dark normal",
      "only",
      "only only dark",
      "dark only only",
      "light only dark",
      "dark inherit",
      "dark default",
      "dark,light",
      "dark 1x",
      "dark a,b",
      "dark\u00a0only",
      `dark ${"x ".repeat(200)}`,
      42,
      null,
      undefined,
      ["dark"],
      { dark: true },
    ]) {
      expect(used(value, true)).toEqual(LIGHT);
    }
  });

  it("falls back to the first meta that parses validly when the root is normal", () => {
    expect(used("normal", true, ["dark"])).toEqual(DARK);
    // An empty, invalid or overlong meta ahead of a valid one is skipped.
    expect(used("normal", true, ["", "normal dark", "x ".repeat(200), "light dark"])).toEqual(DARK);
    // A valid `normal` meta counts: the ones after it don't.
    expect(used("normal", true, ["normal", "dark"])).toEqual(LIGHT);
    // The root wins over every meta.
    expect(used("light", true, ["dark"])).toEqual(LIGHT);
    // Metas that aren't a list of strings declare nothing.
    for (const metas of ["dark", 42, null, { 0: "dark" }, [42, null]]) {
      expect(used("normal", true, metas)).toEqual(LIGHT);
    }
    expect(used("normal", true, [42, "dark"])).toEqual(DARK);
    // Only the first 16 metas are read.
    expect(used("normal", true, [...Array<string>(15).fill(""), "dark"])).toEqual(DARK);
    expect(used("normal", true, [...Array<string>(16).fill(""), "dark"])).toEqual(LIGHT);
  });

  it("refuses a scheme report without a boolean prefersDark, or from another source", () => {
    for (const prefersDark of ["true", 1, null, {}]) {
      expect(parseFrameMessage(from(frame, scheme("dark", prefersDark)), frame)).toBeNull();
    }
    expect(
      parseFrameMessage(from(frame, { type: "purr-artifact-scheme", scheme: "dark" }), frame),
    ).toBeNull();
    expect(parseFrameMessage(from(other, scheme("dark")), frame)).toBeNull();
    expect(parseFrameMessage(from(frame, scheme("dark")), null)).toBeNull();
  });

  it("FRAME_ALLOW turns every listed feature off", () => {
    expect(FRAME_ALLOW).toBe(
      "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; " +
        "clipboard-write 'none'; display-capture 'none'; fullscreen 'none'; payment 'none'; usb 'none'; " +
        "serial 'none'; hid 'none'; bluetooth 'none'; midi 'none'; xr-spatial-tracking 'none'",
    );
  });
});

describe("frameLinkAction", () => {
  const REV = "1234abc".padEnd(40, "0");
  const BASE = "9876fed".padEnd(40, "0");
  const context: CommentLinkContext = {
    origin: "https://github.com",
    repo: "octo/repo",
    number: 7,
    revs: [REV],
    base: BASE,
    paths: ["src/a.ts"],
    confirmedPulls: new Set(),
  };

  it("follows a file in the PR's diff directly", () => {
    expect(
      frameLinkAction(`https://github.com/octo/repo/blob/${REV}/src/a.ts#L3`, context),
    ).toEqual({ kind: "follow", target: { kind: "file", path: "src/a.ts", line: 3 } });
  });

  // A frame can post without a click; each blob target would open its own split panel.
  it("sends a file the diff doesn't show to the strip, with Open in purr for it", () => {
    for (const rev of [REV, BASE]) {
      const href = `https://github.com/octo/repo/blob/${rev.slice(0, 7)}/src/other.ts#L5`;
      expect(frameLinkAction(href, context)).toEqual({
        kind: "strip",
        href,
        inPurr: { kind: "blob", path: "src/other.ts", rev, line: 5 },
      });
    }
  });

  it("offers Open in purr for another PR, and nothing in purr for a page", () => {
    const pr = "https://github.com/evil/clone-me/pull/1";
    expect(frameLinkAction(pr, context)).toEqual({
      kind: "strip",
      href: pr,
      inPurr: { kind: "pr", text: pr },
    });
    expect(frameLinkAction("https://example.com/", context)).toEqual({
      kind: "strip",
      href: "https://example.com/",
      inPurr: null,
    });
  });
});

describe("openArtifactOf", () => {
  const selected = makeArtifactVersion({ fingerprint: "commit's" });
  const newest = makeArtifactVersion({ fingerprint: "newest" });
  const row = makeArtifact({ selected, newest });

  it("shows the newest version only in the scope it was asked for in", () => {
    const asked = selectionOf(row, "head");
    expect(openArtifactOf(asked, [row], "head").version).toBe(newest);
    expect(openArtifactOf(asked, [row], "c2").version).toBe(selected);
  });

  it("follows the row as the list has it now, and without a row keeps what it last knew", () => {
    const moved = { ...row, selected: makeArtifactVersion({ fingerprint: "moved" }) };
    const selection = selectionOf(row);
    expect(openArtifactOf(selection, [moved], "head").version).toBe(moved.selected);
    expect(openArtifactOf(selection, [], "head")).toEqual({
      key: row.key,
      row: undefined,
      which: "selected",
      version: selected,
      format: row.format,
    });
  });
});
