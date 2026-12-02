import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthPayload, IdentityPayload, PresenceBody } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { actingKey, type ActingAnswer } from "../queries/acting.ts";
import { authKey } from "../queries/keys.ts";
import { setTabActing, useUi } from "../store.ts";
import { presenceActingOf, resendPresence, startPresence, windowId } from "./presence.ts";

// Parsed refs are lowercase; a tab holding another spelling is named by its lowercase key.
const ref = (number: number, owner = "octo", repo = "smoke") => ({ owner, repo, number });

const answer = (userId: string): ActingAnswer => ({
  userId,
  login: "octocat",
  revision: "r1",
  notice: null,
  choices: [],
  previousRevision: null,
});

const choices = [
  { userId: "U_octocat", login: "octocat" },
  { userId: "U_hubot", login: "hubot" },
];
const withChoices = (userId: string): ActingAnswer => ({ ...answer(userId), choices });

/** The cached auth answer listing these identities. */
const auth = (identities: Pick<IdentityPayload, "userId" | "login" | "status">[]): AuthPayload => ({
  revision: "r1",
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
    useUi.setState({ tabs: [ref(1, "Octo", "Smoke")] });
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent).toEqual([{ window: windowId, seq: 1, prs: ["octo/smoke#1"] }]);
    useUi.setState({ tabs: [ref(1, "Octo", "Smoke"), ref(2)] });
    expect(sent.at(-1)).toEqual({
      window: windowId,
      seq: 2,
      prs: ["octo/smoke#1", "octo/smoke#2"],
    });
    useUi.setState({ lightboxImage: null });
    useUi.setState({ tabs: [ref(2), ref(1, "Octo", "Smoke")] });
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
      prs: ["octo/smoke#7"],
    });
    stop();
    fetchSpy.mockRestore();
  });

  // One identity (spec §12; PR 4c-2b, Task B1): the answers carry no choices, so the body is
  // exactly what it was before tab identities existed, and answers arriving send nothing.

  it("one identity, populated tabActing and cached answers without choices: the body is exactly { window, seq, prs }", () => {
    useUi.setState({ tabs: [ref(1), ref(2)], tabActing: { "octo/smoke#1": "U_octocat" } });
    queryClient.setQueryData(actingKey("octo/smoke#1"), answer("U_octocat"));
    queryClient.setQueryData(actingKey("octo/smoke#2"), answer("U_octocat"));
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]!).toSorted()).toEqual(["prs", "seq", "window"]);
    expect(sent[0]).toEqual({ window: windowId, seq: 1, prs: ["octo/smoke#1", "octo/smoke#2"] });
    // A tab's identity changing in the store changes nothing either.
    setTabActing("octo/smoke#2", "U_octocat");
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
    queryClient.setQueryData(actingKey("octo/smoke#1"), answer("U_octocat"));
    queryClient.setQueryData(actingKey("octo/smoke#1"), { ...answer("U_octocat"), revision: "r2" });
    setTabActing("octo/smoke#1", "U_octocat");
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
    const tabActing = { "octo/smoke#2": "U_hubot", "octo/smoke#3": "U_hubot" };
    useUi.setState({ tabs, tabActing });
    // No answer with choices yet: nothing is named.
    queryClient.setQueryData(actingKey("octo/smoke#3"), answer("U_octocat"));
    expect(presenceActingOf(tabs, tabActing)).toBeUndefined();
    queryClient.setQueryData(actingKey("octo/smoke#1"), withChoices("U_hubot"));
    expect(presenceActingOf(tabs, tabActing)).toEqual({
      "octo/smoke#1": "U_hubot",
      "octo/smoke#2": "U_hubot",
    });
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent).toEqual([
      {
        window: windowId,
        seq: 1,
        prs: ["octo/smoke#1", "octo/smoke#2", "octo/smoke#3", "octo/smoke#4"],
        acting: { "octo/smoke#1": "U_hubot", "octo/smoke#2": "U_hubot" },
      },
    ]);
    stop();
  });

  it("a tab whose answer carries an unanswered notice is not named", () => {
    const tabs = [ref(1), ref(2)];
    const tabActing = { "octo/smoke#2": "U_hubot" };
    queryClient.setQueryData(actingKey("octo/smoke#1"), {
      ...withChoices("U_octocat"),
      notice: { reason: "repo-involvement", from: null },
    } satisfies ActingAnswer);
    expect(presenceActingOf(tabs, tabActing)).toEqual({ "octo/smoke#2": "U_hubot" });
    queryClient.setQueryData(actingKey("octo/smoke#1"), withChoices("U_octocat"));
    expect(presenceActingOf(tabs, tabActing)).toEqual({
      "octo/smoke#1": "U_octocat",
      "octo/smoke#2": "U_hubot",
    });
  });

  it("of two tabs with one key, the later one decides the gate as it does the name", () => {
    const earlier = ref(1, "Octo", "Smoke");
    const later = ref(1);
    queryClient.setQueryData(actingKey(earlier), withChoices("U_hubot"));
    queryClient.setQueryData(actingKey(later), answer("U_octocat"));
    expect(presenceActingOf([earlier, later], {})).toBeUndefined();
    expect(presenceActingOf([later, earlier], {})).toEqual({ "octo/smoke#1": "U_hubot" });
  });

  it("a changed acting map resends at once; an unchanged one does not", () => {
    useUi.setState({ tabs: [ref(1), ref(2)], tabActing: { "octo/smoke#2": "U_hubot" } });
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent).toEqual([{ window: windowId, seq: 1, prs: ["octo/smoke#1", "octo/smoke#2"] }]);
    // The first answer with choices opens the gate: sent at once.
    queryClient.setQueryData(actingKey("octo/smoke#1"), withChoices("U_octocat"));
    expect(sent.at(-1)).toEqual({
      window: windowId,
      seq: 2,
      prs: ["octo/smoke#1", "octo/smoke#2"],
      acting: { "octo/smoke#1": "U_octocat", "octo/smoke#2": "U_hubot" },
    });
    // The same answer again, or the same identity stored again: nothing.
    queryClient.setQueryData(actingKey("octo/smoke#1"), {
      ...withChoices("U_octocat"),
      revision: "r2",
    });
    setTabActing("octo/smoke#1", "U_octocat");
    expect(sent).toHaveLength(2);
    // A remembered identity changing: sent at once.
    setTabActing("octo/smoke#2", "U_octocat");
    expect(sent.at(-1)).toMatchObject({
      seq: 3,
      acting: { "octo/smoke#1": "U_octocat", "octo/smoke#2": "U_octocat" },
    });
    // A tab's answer landing with its identity: sent at once.
    queryClient.setQueryData(actingKey("octo/smoke#2"), withChoices("U_hubot"));
    expect(sent.at(-1)).toMatchObject({
      seq: 4,
      acting: { "octo/smoke#1": "U_octocat", "octo/smoke#2": "U_hubot" },
    });
    expect(sent).toHaveLength(4);
    stop();
  });

  it("after a failed PUT, answers in the cache send nothing; the next tab change does, as before", async () => {
    useUi.setState({ tabs: [ref(1)] });
    queryClient.setQueryData(actingKey("octo/smoke#1"), answer("U_octocat"));
    let calls = 0;
    const stop = startPresence(async () => {
      calls += 1;
      throw new Error("offline");
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    await queryClient.invalidateQueries({ queryKey: actingKey("octo/smoke#1") });
    await queryClient
      .fetchQuery({
        queryKey: actingKey("octo/smoke#1"),
        queryFn: () => Promise.reject(new Error("unreachable")),
        retry: false,
      })
      .catch(() => {});
    queryClient.setQueryData(actingKey("octo/smoke#1"), { ...answer("U_octocat"), revision: "r2" });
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
    setTabActing("octo/smoke#1", "U_octocat");
    expect(calls).toBe(1);
    useUi.setState({ tabs: [ref(1), ref(2)] });
    expect(calls).toBe(2);
    stop();
  });

  it("a cached auth answer without identities counts as fewer than two: nothing is named", () => {
    queryClient.setQueryData(authKey(), { state: "signed-in" });
    expect(presenceActingOf([ref(1)], { "octo/smoke#1": "U_hubot" })).toBeUndefined();
  });

  it("a tab holding a mixed-case spelling is named by its lowercase key, from its answer and its tabActing entry stored under its own spelling", () => {
    const answered = ref(1, "Octo", "Smoke");
    const restored = ref(2, "Octo", "Smoke");
    const tabs = [answered, restored];
    // Where `adoptActing` and `setTabActing` store them: the tab's own spelling.
    const tabActing = { "Octo/Smoke#2": "U_hubot" };
    queryClient.setQueryData(actingKey(answered), withChoices("U_hubot"));
    expect(presenceActingOf(tabs, tabActing)).toEqual({
      "octo/smoke#1": "U_hubot",
      "octo/smoke#2": "U_hubot",
    });
  });

  it("the cached auth answer listing two identities opens the gate: closing the last answered tab keeps the unopened one named until the second identity is removed", () => {
    const octocat = { userId: "U_octocat", login: "octocat", status: "active" } as const;
    const hubot = { userId: "U_hubot", login: "hubot", status: "available" } as const;
    queryClient.setQueryData(authKey(), auth([octocat, hubot]));
    const tabActing = { "octo/smoke#1": "U_hubot", "octo/smoke#2": "U_hubot" };
    useUi.setState({ tabs: [ref(1), ref(2)], tabActing });
    queryClient.setQueryData(actingKey("octo/smoke#1"), withChoices("U_hubot"));
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent.at(-1)?.acting).toEqual({ "octo/smoke#1": "U_hubot", "octo/smoke#2": "U_hubot" });
    // The answered tab closes; the restored, never-opened tab is still named.
    useUi.setState({ tabs: [ref(2)] });
    expect(sent.at(-1)).toEqual({
      window: windowId,
      seq: 2,
      prs: ["octo/smoke#2"],
      acting: { "octo/smoke#2": "U_hubot" },
    });
    // The second identity is removed: the gate closes, it is not a latch.
    queryClient.setQueryData(authKey(), auth([octocat]));
    expect(sent.at(-1)).toEqual({ window: windowId, seq: 3, prs: ["octo/smoke#2"] });
    // The default needs sign-in and the restored tab's identity is the only one that can act:
    // its hint is still sent (the server decides whether it can act; the client counts no
    // statuses).
    queryClient.setQueryData(authKey(), auth([{ ...octocat, status: "needs-sign-in" }, hubot]));
    expect(sent.at(-1)?.acting).toEqual({ "octo/smoke#2": "U_hubot" });
    expect(sent).toHaveLength(4);
    // An open tab answered without choices is bound on the server: it is not named.
    queryClient.setQueryData(actingKey("octo/smoke#2"), answer("U_octocat"));
    expect(sent.at(-1)?.acting).toEqual({});
    expect(sent).toHaveLength(5);
    stop();
  });
});
