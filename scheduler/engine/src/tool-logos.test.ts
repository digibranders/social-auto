// What a personal post names that people know by a logo, and how it is shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aiConfigFromEnv } from './ai.ts';
import { logoRow, MAX_LOGOS, toolsIn, type NamedTool } from './tool-logos.ts';

const ai = aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234', AI_PROVIDER: 'openai' });
const read = (caption: string, tools: unknown): Promise<NamedTool[]> => toolsIn(ai, caption, (async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ tools }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch);
const names = (tools: NamedTool[]): string[] => tools.map((t) => `${t.name}${t.logo ? '' : ' (name only)'}`);
const as = (written: string, brand = written): { written: string; brand: string } => ({ written, brand });

test('any line of work: what the post names gets its real logo, in the order of the post, under the name the post gives it', async () => {
  assert.deepEqual(names(await read('I build with Python, PyTorch and LangChain.', [as('LangChain'), as('Python'), as('PyTorch')])), ['Python', 'PyTorch', 'LangChain']);
  assert.deepEqual(names(await read('I close the month in QuickBooks and Zoho Books.', [as('QuickBooks'), as('Zoho Books', 'Zoho')])), ['QuickBooks', 'Zoho Books']);
  assert.deepEqual(names(await read('We moved it to Postgres.', [as('Postgres', 'PostgreSQL')])), ['Postgres']);
  assert.equal((await read('Python, Docker, Redis, MySQL, Django', ['Python', 'Docker', 'Redis', 'MySQL', 'Django'].map((t) => as(t)))).length, MAX_LOGOS);
  assert.deepEqual(names(await read('React and React Native', [as('React'), as('React Native', 'React')])), ['React'], 'one logo is shown once');
});

test('nothing the post does not say, and no logos when no logo is known', async () => {
  assert.deepEqual(await read('I love #Docker and wrote Pythonic code.', [as('Docker'), as('Python')]), [], 'a hashtag or a part of a word is not a mention');
  assert.deepEqual(await read('I did the books by hand.', [as('QuickBooks')]), []);
  assert.deepEqual(names(await read('Python for the model, Zyxtool for the rest.', [as('Python'), as('Zyxtool')])), ['Python', 'Zyxtool (name only)']);
  assert.deepEqual(await read('Zyxtool did it.', [as('Zyxtool')]), []);
  assert.deepEqual(await read('Python', 'nonsense'), [], 'a picture is never lost over an answer that cannot be read');
});

test('each logo is shown as it is, in its own colour, what has none by its name, and nothing is loaded', async () => {
  const html = logoRow([...(await read('Python', [as('Python')])), { name: '<b>Tally' }]);
  assert.equal(html.match(/<svg /g)?.length, 1);
  assert.ok(html.includes('#3776AB') && html.includes('aria-label="Python"') && html.includes('&lt;b&gt;Tally'));
  assert.ok(!/https?:|<script|<img/.test(html));
  assert.equal(logoRow([]), '');
});
