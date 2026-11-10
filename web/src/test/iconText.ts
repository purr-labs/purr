/**
 * An element's content as text, with each Lucide icon written as `[name]`
 * (`<CircleCheck />` → `[circle-check]`) in its place — so a test asserts the
 * icon and the words beside it in one string, the way it once asserted a
 * text glyph and its words.
 */
export const iconText = (element: Element): string => {
  let out = "";
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? "";
      return;
    }
    if (node instanceof SVGElement && node.classList.contains("lucide")) {
      const name = [...node.classList].find((c) => c.startsWith("lucide-"));
      out += `[${name ? name.slice("lucide-".length) : "icon"}]`;
      return;
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(element);
  return out;
};
