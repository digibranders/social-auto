/**
 * Runs tasks that share a key one after another, in this process, in the order they were asked for. A task that fails does not
 * stop the ones behind it, and its failure goes only to whoever asked for it.
 *
 * Used where a file is read, changed and saved again: two of those at the same moment would both start from the same version,
 * and the second save would either be refused or erase the first.
 */
const tails = new Map<string, Promise<void>>();

export function inTurn<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (tails.get(key) ?? Promise.resolve()).then(task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  // Once nothing is waiting behind this one the key can be forgotten, so the map does not grow with every key ever used.
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}
