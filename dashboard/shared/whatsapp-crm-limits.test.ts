import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { MAX_SEQUENCE_STEPS } from './whatsapp-crm.ts';

const source = (path: string): Promise<string> => readFile(new URL(path, import.meta.url), 'utf8');

test('the staff page offers as many sequence steps as the service takes', async () => {
  const service = /MAX_SEQUENCE_STEPS = (\d+);/.exec(await source('../../publisher/lib/whatsapp-sequences.ts'))?.[1];
  assert.equal(MAX_SEQUENCE_STEPS, Number(service));
  assert.match(await source('../web/whatsapp-crm-page.ts'), /stepDrafts\.length < MAX_SEQUENCE_STEPS/);
});
