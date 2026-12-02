/**
 * Opens an external page in the browser: a new tab that gets neither a handle back to purr
 * (`noopener`) nor purr's address (`noreferrer`). The one way purr opens such a page.
 */
export const openInBrowser = (url: string): void => {
  window.open(url, "_blank", "noopener,noreferrer");
};
