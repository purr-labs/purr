/** The name of the file at `path`, without its folders. */
export const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * `name` in two: what gives way when there is no room, and the end, that tells a file from its
 * test and from its neighbours.
 */
export const splitName = (name: string): readonly [start: string, end: string] => {
  const end = /.{0,3}(?:\.(?:test|spec))?\.[^.]+$/.exec(name)?.[0].length ?? 0;
  return end === 0 ? [name, ""] : [name.slice(0, -end), name.slice(-end)];
};
