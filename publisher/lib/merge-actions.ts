/** Joins the tables each domain keeps. A name listed twice would silently replace the other, so it stops the server instead. */
export function mergeActions<T>(...tables: ReadonlyArray<Readonly<Record<string, T>>>): Record<string, T> {
  const all: Record<string, T> = {};
  for (const table of tables) {
    for (const [name, entry] of Object.entries(table)) {
      if (Object.hasOwn(all, name)) throw new Error(`the action "${name}" is listed twice`);
      all[name] = entry;
    }
  }
  return all;
}
