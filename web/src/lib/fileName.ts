/** The name of the file at `path`, without its folders. */
export const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * What to call each of `paths`: its name, and as many of its folders as tell it from the others
 * that are called the same.
 */
export const namesApart = (paths: Iterable<string>): ReadonlyMap<string, string> => {
  const byName = Map.groupBy(new Set(paths), baseName);
  const names = new Map<string, string>();
  for (const [name, alike] of byName) {
    if (alike.length === 1) {
      names.set(alike[0]!, name);
      continue;
    }
    const endsOf = (path: string): string[] => {
      const parts = path.split("/");
      return parts.map((_, at) => parts.slice(-1 - at).join("/"));
    };
    const uses = new Map<string, number>();
    for (const end of alike.flatMap(endsOf)) uses.set(end, (uses.get(end) ?? 0) + 1);
    for (const path of alike) {
      names.set(path, endsOf(path).find((end) => uses.get(end) === 1) ?? path);
    }
  }
  return names;
};

/**
 * `name` in two: what gives way when there is no room, and the end, that tells a file from its
 * test and from its neighbours.
 */
export const splitName = (name: string): readonly [start: string, end: string] => {
  const end = /.{0,3}(?:\.(?:test|spec))?\.[^.]+$/.exec(name)?.[0].length ?? 0;
  return end === 0 ? [name, ""] : [name.slice(0, -end), name.slice(-end)];
};
