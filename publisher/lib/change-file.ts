/** Reading, changing and saving one JSON document, waiting for its turn and trying again against a save made at the same moment. */
import { inTurn } from './in-turn.js';
import { EditError } from './overrides.js';

const TRIES = 4;

/** `change` returns the new file and whatever the caller wants back; the same file means nothing to save. It may throw to refuse. */
export function changeFile<F, T>(turn: string, load: () => Promise<{ file: F; etag: string | null }>, save: (file: F, etag: string | null) => Promise<void>, change: (file: F) => { file: F; extra: T }): Promise<T> {
  return inTurn(turn, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await load();
      const changed = change(file);
      if (changed.file === file) return changed.extra;
      try {
        await save(changed.file, etag);
        return changed.extra;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < TRIES) continue;
        throw error;
      }
    }
  });
}
