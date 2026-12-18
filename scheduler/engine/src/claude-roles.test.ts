import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { aiConfigFromEnv, AiConfigError } from './ai.ts';
import { readerFor, reviewCreative, type CreativeReview } from './ai-creative.ts';
import { chatJson } from './llm.ts';
import { defaultBudgetLimits, PaidLedger } from './paid-ledger.ts';

const OPENAI = { OPENAI_API_KEY: 'sk-test-key-1234', AI_PROVIDER: 'openai' };
const WITH_CLAUDE = { ...OPENAI, ANTHROPIC_API_KEY: 'sk-ant-testkeytestkey', ANTHROPIC_WORKSPACE_ID: 'wrkspc_1' };

const clean = { graphicalLogoOrIcon: false, badgeSealAwardOrCertification: false, inventedNumberPriceOrStatistic: false, interfaceOrScreenshotWithText: false, personPresentedAsCustomerOrEndorser: false, flagOrReligiousSymbol: false };
const reading = { regions: [{ text: 'Hi', readable: true }], marks: clean, relevance: 2, composition: 1, readableSmall: true, textOverImportantArt: false, people: { present: false, estimatedCount: 0, prominent: false, description: '' }, notes: 'none' };

test('Claude is off unless it is asked for, and asking without a key is an error', () => {
  const plain = aiConfigFromEnv(OPENAI);
  assert.deepEqual(plain.claudeRoles, { review: 'off', director: false });
  assert.equal(plain.claude, null);
  assert.throws(() => aiConfigFromEnv({ ...OPENAI, CLAUDE_REVIEW: 'second' }), AiConfigError);
  assert.throws(() => aiConfigFromEnv({ ...OPENAI, CLAUDE_DIRECTOR: 'on' }), /ANTHROPIC_API_KEY/);
  assert.throws(() => aiConfigFromEnv({ ...WITH_CLAUDE, CLAUDE_REVIEW: 'sometimes' }), /"off", "second" or "all"/);
  assert.throws(() => aiConfigFromEnv({ ...WITH_CLAUDE, CLAUDE_DIRECTOR: 'maybe' }), /"on" or "off"/);
  assert.throws(() => aiConfigFromEnv({ ...WITH_CLAUDE, ANTHROPIC_MODEL: 'unpriced-model' }), AiConfigError);
  const on = aiConfigFromEnv({ ...WITH_CLAUDE, CLAUDE_REVIEW: 'second', CLAUDE_DIRECTOR: 'on' });
  assert.deepEqual(on.claudeRoles, { review: 'second', director: true });
  // A key alone changes nothing: the jobs stay with OpenAI until a role is switched on.
  assert.deepEqual(aiConfigFromEnv(WITH_CLAUDE).claudeRoles, { review: 'off', director: false });
});

test('which model makes which reading', () => {
  const none = aiConfigFromEnv(WITH_CLAUDE);
  const second = aiConfigFromEnv({ ...WITH_CLAUDE, CLAUDE_REVIEW: 'second' });
  const all = aiConfigFromEnv({ ...WITH_CLAUDE, CLAUDE_REVIEW: 'all' });
  assert.deepEqual([1, 2, 3].map((n) => readerFor(none, n)), ['openai', 'openai', 'openai']);
  assert.deepEqual([1, 2, 3].map((n) => readerFor(second, n)), ['openai', 'claude', 'claude']);
  assert.deepEqual([1, 2, 3].map((n) => readerFor(all, n)), ['claude', 'claude', 'claude']);
});

test('the second reading goes to Claude with the picture, the workspace and the same instructions, and is recorded and priced', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-roles-'));
  try {
    const image = join(dir, 'a.jpg');
    writeFileSync(image, 'x');
    const ai = aiConfigFromEnv({ ...WITH_CLAUDE, CLAUDE_REVIEW: 'second' });
    const ledgerFile = join(dir, 'ledger.jsonl');
    ai.ledger = new PaidLedger(ledgerFile, { ...defaultBudgetLimits }, { jobId: 'job', tenantId: 'owner', brandId: 'oyechats' });
    const seen: Array<{ url: string; headers: Record<string, string>; body: { system?: string; messages: Array<{ role: string; content: Array<{ type: string }> }>; model: string } }> = [];
    const fetchFn: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body));
      seen.push({ url: String(url), headers: init?.headers as Record<string, string>, body });
      return String(url).includes('anthropic')
        ? new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(reading) }], usage: { input_tokens: 2000, output_tokens: 300 } }), { status: 200 })
        : new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reading) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
    };
    await reviewCreative(ai, image, 'a fact', fetchFn, 1);
    await reviewCreative(ai, image, 'a fact', fetchFn, 2);
    assert.match(seen[0]!.url, /openai/);
    assert.match(seen[1]!.url, /api\.anthropic\.com\/v1\/messages$/);
    assert.equal(seen[1]!.headers['anthropic-workspace-id'], 'wrkspc_1');
    assert.equal(seen[1]!.body.model, 'claude-sonnet-5-5');
    // The reviewer's instructions and the untrusted-data rule are the same ones OpenAI gets; the picture is a base64 block.
    assert.match(seen[1]!.body.system ?? '', /Inspect|poster/i);
    assert.deepEqual(seen[1]!.body.messages[0]!.content.map((p) => p.type), ['text', 'image']);
    // 2,000 in and 300 out at claude-sonnet-5-5 ($2 and $10 per million) is $0.007, shown in the run's usage and on the ledger.
    const claudeLine = ai.usage.summary().lines.find((line) => line.model === 'claude-sonnet-5-5');
    assert.equal(claudeLine?.calls, 1);
    assert.equal(claudeLine?.costUsd, 0.007);
    assert.match(readFileSync(ledgerFile, 'utf8'), /claude-sonnet-5-5/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a Claude failure is an error: OpenAI never stands in, and no key can leak into it', async () => {
  const ai = aiConfigFromEnv({ ...WITH_CLAUDE, CLAUDE_DIRECTOR: 'on', AI_FALLBACK: 'off' });
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (url) => {
    urls.push(String(url));
    return new Response('credit balance too low sk-ant-abcdef123456', { status: 400 });
  };
  await assert.rejects(chatJson({ ai, system: 's', user: 'u', provider: 'claude', fetchFn, parse: (v) => v }), (error: unknown) => {
    assert.match((error as Error).message, /No valid response.*Claude claude-sonnet-5-5 returned 400/);
    assert.doesNotMatch((error as Error).message, /abcdef123456/);
    return true;
  });
  assert.ok(urls.length > 0 && urls.every((url) => url.includes('anthropic')));
  const noClaude = aiConfigFromEnv(OPENAI);
  await assert.rejects(chatJson({ ai: noClaude, system: 's', user: 'u', provider: 'claude', fetchFn, parse: (v) => v }), /Claude is not configured/);
});

test('a wrong answer is corrected once with the earlier answer shown, as with OpenAI', async () => {
  const ai = aiConfigFromEnv({ ...WITH_CLAUDE, CLAUDE_DIRECTOR: 'on' });
  const turns: number[] = [];
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: unknown[] };
    turns.push(body.messages.length);
    const text = body.messages.length === 1 ? '{"n":"bad"}' : '{"n":3}';
    return new Response(JSON.stringify({ content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 });
  };
  const result = await chatJson({ ai, system: 's', user: 'u', provider: 'claude', fetchFn, parse: (v) => { if (typeof (v as { n: unknown }).n !== 'number') throw new Error('n must be a number'); return (v as { n: number }).n; } });
  assert.equal(result, 3);
  assert.deepEqual(turns, [1, 3]);
});

// Keeps the type used above in the file's public surface.
void (null as unknown as CreativeReview);
