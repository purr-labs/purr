import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";

import { renderWithData, resetUi } from "../test/fixtures.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";

/** Five candidates — at the local-match threshold, so no debounced remote search ever fires. */
const CANDIDATES = {
  users: [
    { login: "alice" },
    { login: "bob" },
    { login: "octocat", name: "Mona Octocat" },
    { login: "carol" },
    { login: "dave" },
  ],
};

/** A minimal composer harness: one textarea wired to the hook, plus a plain
 * Enter handler — standing in for the app's global keymap and each real
 * composer's own key handling, so the tests can prove the popup takes over
 * when open and gets fully out of the way when closed. */
const Harness = ({ onEnter }: { onEnter: (value: string) => void }): ReactNode => {
  const mention = useMentionAutocomplete();
  return (
    <div>
      <textarea
        ref={mention.ref}
        onKeyDown={(event) => {
          if (event.key === "Enter") onEnter(mention.textareaRef.current?.value ?? "");
        }}
      />
      {mention.popup}
    </div>
  );
};

/**
 * Mirrors the review bar's shape: the hook is called unconditionally on
 * every render (mounted from the start), but the textarea it attaches to
 * only exists once `open` is true — reproducing the always-mounted-but-
 * initially-gateway-closed pattern that exposed the mount-timing bug (F1).
 */
const GatedHarness = ({ open }: { open: boolean }): ReactNode => {
  const mention = useMentionAutocomplete();
  if (!open) return null;
  return (
    <div>
      <textarea ref={mention.ref} />
      {mention.popup}
    </div>
  );
};

const getTextarea = (): HTMLTextAreaElement =>
  document.querySelector<HTMLTextAreaElement>("textarea")!;

/** Sets the textarea's value and caret, then fires the native `input` event the hook listens for. */
const typeAt = (textarea: HTMLTextAreaElement, value: string, caret: number): void => {
  textarea.value = value;
  textarea.selectionStart = caret;
  textarea.selectionEnd = caret;
  fireEvent.input(textarea);
};

const loginOf = (option: HTMLElement): string =>
  option.querySelector("[data-mention-login]")?.textContent?.replace(/^@/, "") ?? "";

const optionLogins = (): string[] => screen.getAllByRole("option").map(loginOf);

const activeLogin = (): string => loginOf(screen.getByRole("option", { selected: true }));

describe("useMentionAutocomplete", () => {
  it("does nothing until @ is typed", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("opens on a bare @ and lists every candidate", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    typeAt(getTextarea(), "hi @", 4);
    expect(optionLogins()).toEqual(["alice", "bob", "octocat", "carol", "dave"]);
  });

  it('renders a bot badge for a kind: "bot" candidate, and none for an ordinary user', () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, {
      mentionable: {
        users: [{ login: "copilot", name: "Copilot", kind: "bot" }, { login: "alice" }],
      },
    });
    typeAt(getTextarea(), "hi @", 4);
    const options = screen.getAllByRole("option");
    const copilotOption = options.find((option) => loginOf(option) === "copilot")!;
    const aliceOption = options.find((option) => loginOf(option) === "alice")!;
    expect(copilotOption.querySelector("[data-mention-badge]")?.textContent).toBe("bot");
    expect(aliceOption.querySelector("[data-mention-badge]")).toBeNull();
  });

  it('shows a "bot?" hint with a title for an unconfirmed well-known bot, plain "bot" for a confirmed participant', () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, {
      mentionable: {
        users: [
          { login: "codecov", name: "Codecov", kind: "bot", unconfirmed: true },
          { login: "copilot-pull-request-reviewer", kind: "bot" },
        ],
      },
    });
    typeAt(getTextarea(), "hi @", 4);
    const options = screen.getAllByRole("option");
    const codecovBadge = options
      .find((option) => loginOf(option) === "codecov")!
      .querySelector("[data-mention-badge]")!;
    const copilotBadge = options
      .find((option) => loginOf(option) === "copilot-pull-request-reviewer")!
      .querySelector("[data-mention-badge]")!;
    expect(codecovBadge.textContent).toBe("bot?");
    expect(codecovBadge.getAttribute("title")).toMatch(/may not be installed/i);
    expect(copilotBadge.textContent).toBe("bot");
    expect(copilotBadge.hasAttribute("title")).toBe(false);
  });

  it("completes a bot candidate on Enter exactly like a human one", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, {
      mentionable: { users: [{ login: "copilot", name: "Copilot", kind: "bot" }] },
    });
    const textarea = getTextarea();
    typeAt(textarea, "hi @cop", 7);
    expect(optionLogins()).toEqual(["copilot"]);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("hi @copilot ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("renders the popup on the document body, outside a transformed comment card", () => {
    resetUi();
    renderWithData(
      <div data-transformed-card="" style={{ transform: "translate(0)" }}>
        <Harness onEnter={vi.fn()} />
      </div>,
      { mentionable: CANDIDATES },
    );
    typeAt(getTextarea(), "hi @", 4);
    const listbox = screen.getByRole("listbox");
    expect(listbox.parentElement).toBe(document.body);
    expect(listbox.closest("[data-transformed-card]")).toBeNull();
  });

  it("filters candidates as the fragment narrows", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    typeAt(getTextarea(), "hi @oc", 6);
    expect(optionLogins()).toEqual(["octocat"]);
  });

  it("closes when the fragment stops matching anything", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    typeAt(getTextarea(), "hi @zzz", 7);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("ArrowDown/ArrowUp move the active row, wrapping at the ends", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hi @", 4);

    expect(activeLogin()).toBe("alice");
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(activeLogin()).toBe("bob");
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(activeLogin()).toBe("alice");
    fireEvent.keyDown(textarea, { key: "ArrowUp" }); // wraps to the last row
    expect(activeLogin()).toBe("dave");
  });

  it("Enter accepts the active candidate, replacing the fragment and closing the popup", () => {
    resetUi();
    const onEnter = vi.fn();
    renderWithData(<Harness onEnter={onEnter} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hi @oc there", 6);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("hi @octocat  there");
    expect(textarea.selectionStart).toBe(12);
    expect(screen.queryByRole("listbox")).toBeNull();
    // The popup owned this Enter — the harness's own Enter handler never saw it.
    expect(onEnter).not.toHaveBeenCalled();
  });

  it("Tab accepts the active candidate the same way Enter does", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "@oc", 3);
    fireEvent.keyDown(textarea, { key: "Tab" });
    expect(textarea.value).toBe("@octocat ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("a read-only editor opens no popup on a click or Tab, and its text stays as it is", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    textarea.readOnly = true;
    textarea.value = "Please ask @oc";
    textarea.selectionStart = textarea.value.length;
    textarea.selectionEnd = textarea.value.length;
    fireEvent.click(textarea);
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(textarea, { key: "Tab" });
    expect(textarea.value).toBe("Please ask @oc");
  });

  it("an editor locked while its popup is open takes no candidate", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hi @", 4);
    textarea.readOnly = true;
    fireEvent.mouseDown(screen.getByRole("option", { name: /bob/ }));
    expect(textarea.value).toBe("hi @");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("Escape dismisses the popup without touching the text", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hi @oc", 6);
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(textarea.value).toBe("hi @oc");
  });

  it("a mouse pick accepts the clicked candidate", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hi @", 4);
    fireEvent.mouseDown(screen.getByRole("option", { name: /bob/ }));
    expect(textarea.value).toBe("hi @bob ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("does not interfere with a plain Enter when no mention is active", () => {
    resetUi();
    const onEnter = vi.fn();
    renderWithData(<Harness onEnter={onEnter} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hello", 5);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onEnter).toHaveBeenCalledWith("hello");
  });

  it("does not interfere with ⌘Enter submit while the popup is open", () => {
    resetUi();
    const onEnter = vi.fn();
    renderWithData(<Harness onEnter={onEnter} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hi @om", 6);
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    // The popup stays open (⌘↵ is a submit shortcut, not an accept) — this
    // harness's own handler still gets the event either way.
    expect(onEnter).toHaveBeenCalledWith("hi @om");
  });

  // F2: a trigger that matches nobody must not swallow ANY key — the popup
  // renders nothing, so there is nothing to navigate, accept, or dismiss.
  it("a zero-candidate trigger leaves Escape untouched (does not eat the global keymap's Escape)", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hi @zzz", 7); // matches nobody
    expect(screen.queryByRole("listbox")).toBeNull();
    // fireEvent's return value is `dispatchEvent`'s: true means the event was
    // NOT cancelled, i.e. nothing called preventDefault — so a real global
    // Escape handler downstream would still see and act on it.
    expect(fireEvent.keyDown(textarea, { key: "Escape" })).toBe(true);
  });

  it("a zero-candidate trigger leaves ArrowUp/ArrowDown untouched (the caret keeps moving)", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hi @zzz", 7); // matches nobody
    expect(fireEvent.keyDown(textarea, { key: "ArrowDown" })).toBe(true);
    expect(fireEvent.keyDown(textarea, { key: "ArrowUp" })).toBe(true);
  });

  // F1: a component that's mounted (and calls the hook) before its own
  // open/visible gate first flips true — e.g. the always-mounted review bar,
  // whose textarea only exists once the drawer opens.
  it("attaches correctly even when the textarea mounts after the hook's first render", () => {
    resetUi();
    const { rerender } = renderWithData(<GatedHarness open={false} />, {
      mentionable: CANDIDATES,
    });
    expect(document.querySelector("textarea")).toBeNull();
    rerender(<GatedHarness open={true} />);
    const textarea = getTextarea();
    typeAt(textarea, "hi @oc", 6);
    expect(optionLogins()).toEqual(["octocat"]);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("hi @octocat ");
  });

  it("dismisses on scroll instead of floating over content that scrolled away", () => {
    resetUi();
    renderWithData(<Harness onEnter={vi.fn()} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    typeAt(textarea, "hi @", 4);
    expect(screen.queryByRole("listbox")).not.toBeNull();
    fireEvent.scroll(window);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
