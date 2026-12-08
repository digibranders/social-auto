/**
 * Reading, changing and saving a client's connections and usage counters, waiting for its turn and trying again against a save made
 * at the same moment (the same way changeCrm does it for the customer book).
 */
import { inTurn } from './in-turn.js';
import { EditError } from './overrides.js';
import { loadConnectorUsage, loadConnectors, saveConnectorUsage, saveConnectors } from './store.js';
import type { ConnectorsFile } from './whatsapp-connectors.js';
import type { UsageFile } from './whatsapp-connector-usage.js';

const retry = async <T>(attempt: () => Promise<T>): Promise<T> => {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof EditError && error.code === 'CONFLICT' && tries < 4) continue;
      throw error;
    }
  }
};

/** `change` returns the new file and whatever the caller wants back. It may throw to refuse; nothing is saved then. */
export function changeConnectors<T>(brand: string, change: (file: ConnectorsFile) => { file: ConnectorsFile; extra: T }): Promise<T> {
  return inTurn(`whatsapp:connectors:${brand}`, () =>
    retry(async () => {
      const { file, etag } = await loadConnectors(brand);
      const changed = change(file);
      if (changed.file !== file) await saveConnectors(brand, changed.file, etag);
      return changed.extra;
    }),
  );
}

/** Counts something against the client's limits; says whether it was allowed. A refused one saves nothing. */
export function changeUsage(brand: string, take: (file: UsageFile) => { file: UsageFile; allowed: boolean }): Promise<boolean> {
  return inTurn(`whatsapp:connector-usage:${brand}`, () =>
    retry(async () => {
      const { file, etag } = await loadConnectorUsage(brand);
      const taken = take(file);
      if (taken.allowed) await saveConnectorUsage(brand, taken.file, etag);
      return taken.allowed;
    }),
  );
}
