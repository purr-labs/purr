import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthPayload, IdentityPayload, PresenceBody, PrRefPayload } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { actingKey, type ActingAnswer } from "../queries/acting.ts";
import { authKey } from "../queries/keys.ts";
import { setTabActing, useUi } from "../store.ts";
import { presenceActingOf, resendPresence, startPresence, windowId } from "./presence.ts";
import { GITHUB_CAPABILITIES } from "../test/fixtures.tsx";

// A tab is named by the locator the server gave it; the client never spells a key itself.
const ref = (number: number): PrRefPayload => ({
  locator: `L${number}`,
  repoPath: "octo/smoke",
  repoName: "smoke",
  repoOwner: "octo",
  number,
});

const answer = (identityKey: string): ActingAnswer => ({
  identityKey,
  login: "octocat",
  revision: "r1",
  notice: null,
  choices: [],
  previousRevision: null,
  incarnation: null,
  scopes: {
    repo: { key: "octo/smoke", label: "octo/smoke" },
    owner: { key: "octo", label: "octo" },
  },
});

const choices = [
  { identityKey: "U_octocat", login: "octocat" },
  { identityKey: "U_hubot", login: "hubot" },
];
const withChoices = (identityKey: string): ActingAnswer => ({ ...answer(identityKey), choices });

/** The cached auth answer listing these identities. */
const auth = (
  identities: Pick<IdentityPayload, "identityKey" | "login" | "status">[],
): AuthPayload => ({
  revision: "r1",
  capabilities: GITHUB_CAPABILITIES,
  state: "signed-in",
  reason: null,
  source: "gh",
  host: "github.com",
  webOrigin: "https://github.com",
  login: "octocat",
  credentialStorage: "keychain",
  device: null,
  appAvailable: true,
  confirmed: true,
  identities: identities.map((i) => ({ ...i, source: "gh", confirmed: true })),
});

describe("presence", () => {
  afterEach(() => {
    vi.useRealTimers();
    useUi.setState({ tabs: [], tabActing: {} });
    queryClient.clear();
  });

  it("sends the tab strip at once, again when a tab opens, and not for other changes", () => {
    useUi.setState({ tabs: [ref(1)] });
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent).toEqual([{ window: windowId, seq: 1, prs: ["L1"] }]);
    useUi.setState({ tabs: [ref(1), ref(2)] });
    expect(sent.at(-1)).toEqual({
      window: windowId,
      seq: 2,
      prs: ["L1", "L2"],
    });
    useUi.setState({ lightboxImage: null });
    useUi.setState({ tabs: [ref(2), ref(1)] });
    expect(sent).toHaveLength(2);
    stop();
  });

  it("resends every 30 seconds and when asked, with a rising seq", () => {
    vi.useFakeTimers();
    useUi.setState({ tabs: [ref(1)] });
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    vi.advanceTimersByTime(30_000);
    resendPresence();
    expect(sent.map((b) => b.seq)).toEqual([1, 2, 3]);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(sent).toHaveLength(3);
  });

  it("sends a JSON body to PUT /api/presence by default", async () => {
    useUi.setState({ tabs: [ref(7)] });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const stop = startPresence();
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(typeof url === "string" ? url : "").toContain("/api/presence");
    expect(init?.method).toBe("PUT");
    expect(typeof init?.body === "string" ? JSON.parse(init.body) : null).toEqual({
      window: windowId,
      seq: 1,
      prs: ["L7"],
    });
    stop();
    fetchSpy.mockRestore();
  });

  // One identity (spec §12; PR 4c-2b, Task B1): the answers carry no choices, so the body is
  // exactly what it was before tab identities existed, and answers arriving send nothing.

  it("one identity, populated tabActing and cached answers without choices: the body is exactly { window, seq, prs }", () => {
    useUi.setState({ tabs: [ref(1), ref(2)], tabActing: { L1: "U_octocat" } });
    queryClient.setQueryData(actingKey("L1"), answer("U_octocat"));
    queryClient.setQueryData(actingKey("L2"), answer("U_octocat"));
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]!).toSorted()).toEqual(["prs", "seq", "window"]);
    expect(sent[0]).toEqual({ window: windowId, seq: 1, prs: ["L1", "L2"] });
    // A tab's identity changing in the store changes nothing either.
    setTabActing("L2", "U_octocat");
    expect(sent).toHaveLength(1);
    stop();
  });

  it("answers landing in the cache send no extra PUT", async () => {
    useUi.setState({ tabs: [ref(1)] });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const stop = startPresence();
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    queryClient.setQueryData(actingKey("L1"), answer("U_octocat"));
    queryClient.setQueryData(actingKey("L1"), { ...answer("U_octocat"), revision: "r2" });
    setTabActing("L1", "U_octocat");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    stop();
    fetchSpy.mockRestore();
  });

  // Several identities (PR 4c-2b, Task B4): once one of the window's cached acting answers has
  // choices, the window names its tabs' identities, so the server reads restored tabs in the
  // background as their remembered identity.

  it("once an acting answer has choices, presence names answered tabs with choices and unanswered tabs by tabActing", () => {
    const tabs = [ref(1), ref(2), ref(3), ref(4)];
    const tabActing = { L2: "U_hubot", L3: "U_hubot" };
    useUi.setState({ tabs, tabActing });
    // No answer with choices yet: nothing is named.
    queryClient.setQueryData(actingKey("L3"), answer("U_octocat"));
    expect(presenceActingOf(tabs, tabActing)).toBeUndefined();
    queryClient.setQueryData(actingKey("L1"), withChoices("U_hubot"));
    expect(presenceActingOf(tabs, tabActing)).toEqual({
      L1: "U_hubot",
      L2: "U_hubot",
    });
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent).toEqual([
      {
        window: windowId,
        seq: 1,
        prs: ["L1", "L2", "L3", "L4"],
        acting: { L1: "U_hubot", L2: "U_hubot" },
      },
    ]);
    stop();
  });

  it("a tab whose answer carries an unanswered notice is not named", () => {
    const tabs = [ref(1), ref(2)];
    const tabActing = { L2: "U_hubot" };
    queryClient.setQueryData(actingKey("L1"), {
      ...withChoices("U_octocat"),
      notice: { reason: "repo-involvement", from: null },
    } satisfies ActingAnswer);
    expect(presenceActingOf(tabs, tabActing)).toEqual({ L2: "U_hubot" });
    queryClient.setQueryData(actingKey("L1"), withChoices("U_octocat"));
    expect(presenceActingOf(tabs, tabActing)).toEqual({
      L1: "U_octocat",
      L2: "U_hubot",
    });
  });

  it("two tabs with one locator share one answer and are named once", () => {
    const earlier = ref(1);
    const later = { ...ref(1) };
    queryClient.setQueryData(actingKey(earlier), answer("U_octocat"));
    expect(presenceActingOf([earlier, later], {})).toBeUndefined();
    queryClient.setQueryData(actingKey(later), withChoices("U_hubot"));
    expect(presenceActingOf([earlier, later], {})).toEqual({ L1: "U_hubot" });
  });

  it("a changed acting map resends at once; an unchanged one does not", () => {
    useUi.setState({ tabs: [ref(1), ref(2)], tabActing: { L2: "U_hubot" } });
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent).toEqual([{ window: windowId, seq: 1, prs: ["L1", "L2"] }]);
    // The first answer with choices opens the gate: sent at once.
    queryClient.setQueryData(actingKey("L1"), withChoices("U_octocat"));
    expect(sent.at(-1)).toEqual({
      window: windowId,
      seq: 2,
      prs: ["L1", "L2"],
      acting: { L1: "U_octocat", L2: "U_hubot" },
    });
    // The same answer again, or the same identity stored again: nothing.
    queryClient.setQueryData(actingKey("L1"), {
      ...withChoices("U_octocat"),
      revision: "r2",
    });
    setTabActing("L1", "U_octocat");
    expect(sent).toHaveLength(2);
    // A remembered identity changing: sent at once.
    setTabActing("L2", "U_octocat");
    expect(sent.at(-1)).toMatchObject({
      seq: 3,
      acting: { L1: "U_octocat", L2: "U_octocat" },
    });
    // A tab's answer landing with its identity: sent at once.
    queryClient.setQueryData(actingKey("L2"), withChoices("U_hubot"));
    expect(sent.at(-1)).toMatchObject({
      seq: 4,
      acting: { L1: "U_octocat", L2: "U_hubot" },
    });
    expect(sent).toHaveLength(4);
    stop();
  });

  it("after a failed PUT, answers in the cache send nothing; the next tab change does, as before", async () => {
    useUi.setState({ tabs: [ref(1)] });
    queryClient.setQueryData(actingKey("L1"), answer("U_octocat"));
    let calls = 0;
    const stop = startPresence(async () => {
      calls += 1;
      throw new Error("offline");
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    await queryClient.invalidateQueries({ queryKey: actingKey("L1") });
    await queryClient
      .fetchQuery({
        queryKey: actingKey("L1"),
        queryFn: () => Promise.reject(new Error("unreachable")),
        retry: false,
      })
      .catch(() => {});
    queryClient.setQueryData(actingKey("L1"), { ...answer("U_octocat"), revision: "r2" });
    expect(calls).toBe(1);
    useUi.setState({ tabs: [ref(1), ref(2)] });
    expect(calls).toBe(2);
    stop();
  });

  it("after a failed PUT with one identity, a tab's identity landing in the store sends nothing; the next tab change does", async () => {
    useUi.setState({ tabs: [ref(1)] });
    let calls = 0;
    const stop = startPresence(async () => {
      calls += 1;
      throw new Error("offline");
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    // The tab's answer adopts its identity: the same body, nothing to send early.
    setTabActing("L1", "U_octocat");
    expect(calls).toBe(1);
    useUi.setState({ tabs: [ref(1), ref(2)] });
    expect(calls).toBe(2);
    stop();
  });

  it("a cached auth answer without identities counts as fewer than two: nothing is named", () => {
    queryClient.setQueryData(authKey(), { state: "signed-in" });
    expect(presenceActingOf([ref(1)], { L1: "U_hubot" })).toBeUndefined();
  });

  it("a tab is named by its locator, from its answer and its tabActing entry stored under that locator", () => {
    const answered = ref(1);
    const restored = ref(2);
    const tabs = [answered, restored];
    // Where `adoptActing` and `setTabActing` store them: the tab's locator.
    const tabActing = { L2: "U_hubot" };
    queryClient.setQueryData(actingKey(answered), withChoices("U_hubot"));
    expect(presenceActingOf(tabs, tabActing)).toEqual({
      L1: "U_hubot",
      L2: "U_hubot",
    });
  });

  it("the cached auth answer listing two identities opens the gate: closing the last answered tab keeps the unopened one named until the second identity is removed", () => {
    const octocat = { identityKey: "U_octocat", login: "octocat", status: "active" } as const;
    const hubot = { identityKey: "U_hubot", login: "hubot", status: "available" } as const;
    queryClient.setQueryData(authKey(), auth([octocat, hubot]));
    const tabActing = { L1: "U_hubot", L2: "U_hubot" };
    useUi.setState({ tabs: [ref(1), ref(2)], tabActing });
    queryClient.setQueryData(actingKey("L1"), withChoices("U_hubot"));
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent.at(-1)?.acting).toEqual({ L1: "U_hubot", L2: "U_hubot" });
    // The answered tab closes; the restored, never-opened tab is still named.
    useUi.setState({ tabs: [ref(2)] });
    expect(sent.at(-1)).toEqual({
      window: windowId,
      seq: 2,
      prs: ["L2"],
      acting: { L2: "U_hubot" },
    });
    // The second identity is removed: the gate closes, it is not a latch.
    queryClient.setQueryData(authKey(), auth([octocat]));
    expect(sent.at(-1)).toEqual({ window: windowId, seq: 3, prs: ["L2"] });
    // The default needs sign-in and the restored tab's identity is the only one that can act:
    // its hint is still sent (the server decides whether it can act; the client counts no
    // statuses).
    queryClient.setQueryData(authKey(), auth([{ ...octocat, status: "needs-sign-in" }, hubot]));
    expect(sent.at(-1)?.acting).toEqual({ L2: "U_hubot" });
    expect(sent).toHaveLength(4);
    // An open tab answered without choices is bound on the server: it is not named.
    queryClient.setQueryData(actingKey("L2"), answer("U_octocat"));
    expect(sent.at(-1)?.acting).toEqual({});
    expect(sent).toHaveLength(5);
    stop();
  });
});
