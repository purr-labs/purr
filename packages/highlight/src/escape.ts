const HTML_ESCAPE_TEST = /[&<>"']/;
const HTML_ESCAPE_REPLACE = /[&<>"']/g;

const escapeHtmlChar = (char: string): string => {
  switch (char) {
    case "&":
      return "&amp;";
    case "<":
      return "&lt;";
    case ">":
      return "&gt;";
    case '"':
      return "&quot;";
    case "'":
      return "&#39;";
    default:
      return char;
  }
};

/** Escapes markup-significant characters. */
export const escapeHtml = (text: string): string =>
  HTML_ESCAPE_TEST.test(text) ? text.replace(HTML_ESCAPE_REPLACE, escapeHtmlChar) : text;
