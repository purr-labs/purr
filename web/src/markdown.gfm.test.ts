// Unit 1 of the rendering pipeline.
//
// Every construct asserted here renders as LITERAL SOURCE TEXT in the renderer
// this replaces — tables, block quotes, ordered and nested lists, task lists,
// strikethrough, `*italic*`, thematic breaks, setext headings and
// `<details>`/`<summary>` had no rule in the regex pipeline at all. These are
// the tests that must fail before the swap and pass after it.
//
// `markdown.test.ts` continues to cover the behaviors that carry across
// unchanged (mentions, images, attachment URL resolution, XSS). This file is
// only the new ground.
//
// Expected outputs were taken from GitHub's live renderer (its markdown API,
// mode=gfm), not from the GFM spec document — the published spec.txt is
// CC-BY-SA 4.0 and deliberately not vendored into this repository.

import { describe, expect, it } from "vitest";

import { markdown } from "./markdown.ts";

const parse = (source: string): HTMLElement => {
  const host = document.createElement("div");
  host.innerHTML = markdown(source).html;
  return host;
};

describe("markdown — GFM constructs", () => {
  describe("tables", () => {
    it("renders a pipe table as a real table", () => {
      const host = parse("| File | Summary |\n|---|---|\n| `a.ts` | Adds x. |");
      expect(host.querySelectorAll("table")).toHaveLength(1);
      expect(host.querySelector("thead th")?.textContent).toBe("File");
      expect(host.querySelector("tbody td code")?.textContent).toBe("a.ts");
    });

    it("carries column alignment as an align attribute, matching GFM", () => {
      const host = parse("| a | b |\n| :-: | --: |\n| 1 | 2 |");
      const [center, right] = [...host.querySelectorAll("th")];
      expect(center?.getAttribute("align")).toBe("center");
      expect(right?.getAttribute("align")).toBe("right");
    });
  });

  describe("block quotes and lists", () => {
    it("renders a block quote", () => {
      expect(parse("> quoted").querySelector("blockquote")?.textContent).toContain("quoted");
    });

    it("renders an ordered list starting at its given number", () => {
      const host = parse("3. three\n4. four");
      expect(host.querySelector("ol")?.getAttribute("start")).toBe("3");
      expect(host.querySelectorAll("ol > li")).toHaveLength(2);
    });

    it("renders a nested list as a nested <ul>", () => {
      const host = parse("- outer\n  - inner");
      expect(host.querySelector("ul > li > ul > li")?.textContent).toContain("inner");
    });

    it("renders a task list as disabled checkboxes", () => {
      const host = parse("- [ ] todo\n- [x] done");
      const inputs = [...host.querySelectorAll('input[type="checkbox"]')];
      expect(inputs).toHaveLength(2);
      expect(inputs[0]?.hasAttribute("checked")).toBe(false);
      expect(inputs[1]?.hasAttribute("checked")).toBe(true);
      expect(inputs.every((i) => i.hasAttribute("disabled"))).toBe(true);
    });

    it("tags each task checkbox with its source line, and none inside a code fence", () => {
      const host = parse("intro\n\n- [ ] a\n  - [x] b\n\n```\n- [ ] not a task\n```\n1. [ ] c");
      const lines = [...host.querySelectorAll("input[data-task-line]")].map((i) =>
        i.getAttribute("data-task-line"),
      );
      expect(lines).toEqual(["2", "3", "8"]);
      expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(3);
    });

    it("names a nested marker's task, and one whose box starts the line after its marker", () => {
      const host = parse("- - [ ] a\n\n1. - [x] b\n\n-\n  [ ] c");
      const lines = [...host.querySelectorAll("input[data-task-line]")].map((i) =>
        i.getAttribute("data-task-line"),
      );
      expect(lines).toEqual(["0", "2", "5"]);
    });

    it("keeps a source line only on the checkboxes it rendered, never on raw HTML's", () => {
      // An authored `<input data-task-line>` would otherwise name any line (one inside a fence).
      const host = parse(
        '<input type="checkbox" data-task-line="3">\n\n- [ ] real\n\n```\n- [ ] in a fence\n```',
      );
      const lines = [...host.querySelectorAll("input[data-task-line]")].map((i) =>
        i.getAttribute("data-task-line"),
      );
      expect(lines).toEqual(["2"]);
      expect(host.querySelector("[data-purr-task]")).toBeNull();
    });
  });

  describe("inline constructs the old pipeline lacked", () => {
    it("renders *single-asterisk* italics", () => {
      // The retired pipeline supported only `_italic_`.
      expect(parse("*emphasis*").querySelector("em")?.textContent).toBe("emphasis");
    });

    it("renders ~~strikethrough~~ as <del>, as GFM does", () => {
      expect(parse("~~gone~~").querySelector("del")?.textContent).toBe("gone");
    });

    it("renders a thematic break", () => {
      expect(parse("a\n\n---\n\nb").querySelector("hr")).not.toBeNull();
    });

    it("renders a setext heading", () => {
      expect(parse("Title\n=====").querySelector("h1")?.textContent).toBe("Title");
    });
  });

  describe("raw HTML that automated review bodies rely on", () => {
    it("renders <details>/<summary> rather than escaping it to literal text", () => {
      const host = parse("<details><summary>Review details</summary>\n\ninner\n\n</details>");
      expect(host.querySelector("details > summary")?.textContent).toBe("Review details");
      expect(host.textContent).not.toContain("<details>");
    });

    it("renders a table nested inside <details>, the real review-summary shape", () => {
      const host = parse(
        "<details><summary>File summaries</summary>\n\n| File | Summary |\n|---|---|\n| `a.ts` | Adds x. |\n\n</details>",
      );
      expect(host.querySelector("details table thead th")?.textContent).toBe("File");
    });
  });

  describe("GitHub-specific parser configuration", () => {
    it("renders a soft line break as <br>, as GitHub does in comments", () => {
      expect(parse("one\ntwo").querySelectorAll("br")).toHaveLength(1);
    });

    it("separates paragraphs instead of running them together", () => {
      // The regression this replaces: `paragraph_open`/`paragraph_close` were
      // suppressed to imitate the retired renderer's `<p>`-free output, but
      // nothing replaced the separation, so "one\n\ntwo" rendered as "onetwo".
      // A blank line between paragraphs is the most common construct there is.
      // GitHub emits real <p> elements here, so purr does too.
      const host = parse("one\n\ntwo");
      expect(host.querySelectorAll("p")).toHaveLength(2);
      expect(host.textContent).not.toContain("onetwo");
    });

    it("emits exactly one break element for a soft line break", () => {
      // markdown-it writes `<br>\n`, and that trailing newline is harmless ONLY
      // because `.comment-body` no longer sets `white-space: pre-wrap` — under
      // pre-wrap it rendered as a SECOND line break, double-spacing every
      // comment. The stylesheet half of that guarantee is asserted in
      // `styles/commentBody.test.ts`; what belongs here is that the parser
      // contributes exactly one break element, not two.
      const host = parse("one\ntwo");
      expect(host.querySelectorAll("br")).toHaveLength(1);
      expect(host.textContent?.replace(/\s+/g, " ")).toBe("one two");
    });

    it("returns markup with no leading or trailing whitespace", () => {
      expect(markdown("hello").html).toBe(markdown("hello").html.trim());
      expect(markdown("hello").html).not.toMatch(/\n$/);
    });

    it("links a bare www. URL — markdown-it ships this off by default", () => {
      const link = parse("see www.example.com for more").querySelector("a");
      expect(link?.getAttribute("href")).toBe("http://www.example.com");
      expect(link?.textContent).toBe("www.example.com");
    });

    it("links a bare scheme-qualified URL", () => {
      expect(parse("see https://x.test/a").querySelector("a")?.getAttribute("href")).toBe(
        "https://x.test/a",
      );
    });

    it("keeps balanced parens inside a bare URL intact", () => {
      const href = parse("www.google.com/search?q=Markup+(business)")
        .querySelector("a")
        ?.getAttribute("href");
      expect(href).toBe("http://www.google.com/search?q=Markup+(business)");
    });

    it("refuses to link a scheme GitHub itself refuses", () => {
      // markdown-it links these by default; GitHub does not, and purr's previous
      // renderer anchored to https?: only. That guarantee must not regress.
      for (const src of ["<irc://foo.test:2233/baz>", "<localhost:5001/foo>"]) {
        expect(parse(src).querySelector("a")).toBeNull();
      }
    });

    it("still refuses javascript: and data: URLs in links and images", () => {
      expect(
        parse("[click](javascript:alert(1))").querySelector("a")?.getAttribute("href") ?? "",
      ).not.toMatch(/^javascript:/i);
      expect(
        parse("![x](data:text/html,<script>alert(1)</script>)")
          .querySelector("img")
          ?.getAttribute("src") ?? "",
      ).not.toMatch(/^data:/i);
    });

    it("never opens a new tab without noreferrer", () => {
      // Restores coverage that three deleted tests in `markdown.test.ts` used to
      // provide by pinning `rel="noreferrer"` exactly. They were removed when
      // external links gained `nofollow`, which dropped `noreferrer` with them.
      //
      // This is not cosmetic. purr renders links with target="_blank", and a
      // purr URL carries owner/repo/PR number — without `noreferrer` the
      // destination site learns the name of a potentially PRIVATE repository
      // from the Referer header. GitHub itself emits only `nofollow` because it
      // does not use target="_blank" here; purr does, so it needs both.
      for (const source of ["[l](https://x.test)", "see https://x.test/a", "www.example.com"]) {
        const link = parse(source).querySelector("a");
        expect(link?.getAttribute("target")).toBe("_blank");
        const rel = link?.getAttribute("rel") ?? "";
        expect(rel).toContain("noreferrer");
        expect(rel).toContain("nofollow");
      }
    });

    it("keeps a single-quoted raw-HTML attribute that contains a double quote", () => {
      // The string-scanning decorator treated the embedded `"` as a delimiter
      // and truncated `alt='b" c'` to `alt="b"`, losing legitimate alt text.
      // Raw HTML attributes are parsed as HTML now, so the quoting is handled
      // by the parser rather than by hand.
      const img = parse("<img src='https://x.test/a.png' alt='b\" c'>").querySelector("img");
      expect(img?.getAttribute("alt")).toBe('b" c');
    });

    it("resolves the src of a RAW HTML image exactly once", () => {
      // The decorator and the markdown `image` renderer rule must not both
      // apply `resolveImageUrl` to the same element.
      const { html } = markdown(
        '<img src="https://github.com/user-attachments/assets/1" alt="a">',
        undefined,
        (url) => `/api/pr/L1/asset/${encodeURIComponent(url)}`,
      );
      const host = document.createElement("div");
      host.innerHTML = html;
      const src = host.querySelector("img")?.getAttribute("src") ?? "";
      expect(src).toBe("/api/pr/L1/asset/https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2F1");
      expect(src.match(/\/asset\//g)).toHaveLength(1);
    });

    it("applies the same rel to a RAW HTML link, not just a markdown one", () => {
      // A raw `<a>` written in a comment body never becomes a markdown link
      // token, so it bypasses the pipeline's `link_open` rule entirely and is
      // decorated separately. It was getting target="_blank" with no rel at
      // all — the identical private-repo referrer leak as markdown links, by a
      // second route. Both paths must agree.
      const link = parse('<a href="https://x.test">link</a>').querySelector("a");
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(link?.getAttribute("rel") ?? "").toContain("noreferrer");
    });

    it("does not treat an email address as a mention", () => {
      // Replaces a deleted test. GFM autolinks emails (so the `mailto:` link is
      // correct and new), but the property that actually mattered — that
      // `foo@bar.test` is not read as an @mention — still has to hold.
      const host = parse("mail me at foo@bar.test");
      expect(host.querySelector("a.mention-link")).toBeNull();
      expect(host.querySelector("a")?.getAttribute("href")).toBe("mailto:foo@bar.test");
    });

    it("keeps safe inline HTML but strips its event handlers", () => {
      // Replaces the deleted "escapes HTML before formatting" test. Its
      // expectation (escape everything) is genuinely obsolete under `html: true`
      // — GitHub renders <b> too — but the security half of it must still hold.
      const host = parse('<b onclick="alert(1)">bold</b>');
      expect(host.querySelector("b")?.textContent).toBe("bold");
      expect(host.querySelector("b")?.hasAttribute("onclick")).toBe(false);
    });

    it("strips script and event handlers end to end", () => {
      // The composed guarantee: parse -> decorate -> sanitize. Each stage is
      // unit-tested, but only `markdown()` proves they are wired in an order
      // where the sanitizer actually governs what the earlier stages emitted.
      // `html: true` means a raw <script> DOES survive parsing — it must not
      // survive this function.
      for (const source of [
        '@"><script>alert(1)</script>',
        "<script>alert(1)</script>",
        '<img src="x" onerror="alert(1)">',
        '<iframe src="https://evil.test"></iframe>',
      ]) {
        const host = parse(source);
        expect(host.querySelector("script")).toBeNull();
        expect(host.querySelector("iframe")).toBeNull();
        expect(host.querySelector("[onerror]")).toBeNull();
      }
    });

    it("leaves markdown inside a fenced block unprocessed", () => {
      const host = parse("```\n**not bold** and | not | a | table |\n```");
      expect(host.querySelector("pre")?.textContent).toContain("**not bold**");
      expect(host.querySelector("strong")).toBeNull();
      expect(host.querySelector("table")).toBeNull();
    });
  });
});
