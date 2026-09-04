/**
 * Escapes markup-significant characters. Quotes are included because escaped
 * text ends up inside generated attribute values (link hrefs): a raw `"` in
 * `[x](https://a"onclick=…)` would otherwise close the href attribute and
 * turn the rest into live attributes.
 */
export const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

/**
 * Just enough markdown for PR bodies and comments. Input is escaped first, so
 * the replacements below can never introduce live markup.
 */
export const markdown = (text: string | null | undefined): string => {
  const blocks: string[] = [];
  const stashed = escapeHtml(text ?? "").replace(/```([\s\S]*?)```/g, (_match, code) => {
    blocks.push(code.replace(/^\w*\n/, ""));
    // NUL cannot survive escapeHtml on real input, so it is a safe placeholder.
    return `\u0000${blocks.length - 1}\u0000`;
  });
  const inline = stashed
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/^###### (.*)$/gm, "<h6>$1</h6>")
    .replace(/^##### (.*)$/gm, "<h5>$1</h5>")
    .replace(/^#### (.*)$/gm, "<h4>$1</h4>")
    .replace(/^### (.*)$/gm, "<h3>$1</h3>")
    .replace(/^## (.*)$/gm, "<h2>$1</h2>")
    .replace(/^# (.*)$/gm, "<h1>$1</h1>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, "$1<em>$2</em>")
    .replace(/^\s*[-*] (.*)$/gm, "<li>$1</li>")
    .replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, "<ul>$1</ul>")
    .replace(
      /\[([^\]]+)\]\((https?:[^)\s]+)\)/g,
      '<a href="$2" target="_blank" rel="noreferrer">$1</a>',
    )
    .replace(
      /(^|[\s(])(https?:\/\/[^\s)<]+)/g,
      '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>',
    );
  return (
    inline
      .replace(
        // oxlint-disable-next-line no-control-regex -- NUL is the intentional placeholder stashed above.
        /\u0000(\d+)\u0000/g,
        (_match, index) => `<pre><code>${blocks[Number(index)]}</code></pre>`,
      )
      .replace(/\n{2,}/g, "<br><br>")
      .replace(/\n/g, "<br>")
      // Block tags bring their own spacing; a <br> hugging one just adds a gap.
      .replace(/(<br>\s*)+(?=<(?:h[1-6]|ul|li|pre)\b)/g, "")
      .replace(/(?<=<\/(?:h[1-6]|ul|li|pre)>)(\s*<br>)+/g, "")
  );
};
