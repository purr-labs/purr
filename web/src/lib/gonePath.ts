// A file whose reviewed code a later push took away, and that All changes no longer has: deleted,
// or back to what the base has. It is still listed, opened and reviewed by path like any file, but
// its own path may be another file's by now, or another gone file's. So it goes by a key no git
// path can be: whatever does not know about gone files finds nothing under it, never the wrong file.

const PREFIX = "//gone/";

export const goneKey = ({ fileId, path }: { fileId: string; path: string }): string =>
  `${PREFIX}${encodeURIComponent(fileId)}/${path}`;

export const isGoneKey = (path: string): boolean => path.startsWith(PREFIX);

const idEnd = (key: string): number => key.indexOf("/", PREFIX.length);

/** The file `path` names if it is a gone one's key, else null. */
export const goneFileId = (path: string): string | null =>
  isGoneKey(path) ? decodeURIComponent(path.slice(PREFIX.length, idEnd(path))) : null;

/** `path` as the reader knows it: for a gone file, where it was. What lists sort, group, filter and label by. */
export const shownPath = (path: string): string =>
  isGoneKey(path) ? path.slice(idEnd(path) + 1) : path;
