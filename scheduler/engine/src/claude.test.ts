import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askClaude, claudeConfigFromEnv, ClaudeError, imageBlock } from './claude.ts';

test('no key means the feature is off, a listed model is needed, and the workspace is optional', () => {
  assert.equal(claudeConfigFromEnv({}), null);
  assert.throws(() => claudeConfigFromEnv({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'some-unpriced-model' }), /no listed price/);
  const config = claudeConfigFromEnv({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_WORKSPACE_ID: 'wrkspc_1' });
  assert.equal(config?.model, 'claude-sonnet-5-5');
  assert.equal(config?.workspaceId, 'wrkspc_1');
  assert.equal(claudeConfigFromEnv({ ANTHROPIC_API_KEY: 'k' })?.workspaceId, null);
});

test('a request carries the key, the workspace and the picture, and the cost comes from the listed price', async () => {
  const seen: { url: string; headers: Record<string, string>; body: { model: string; system: string; messages: Array<{ content: Array<{ type: string }> }> } }[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: '{"ok":true}' }], usage: { input_tokens: 1000, output_tokens: 500 } }), { status: 200 });
  };
  const config = claudeConfigFromEnv({ ANTHROPIC_API_KEY: 'sk-ant-secretsecret', ANTHROPIC_WORKSPACE_ID: 'wrkspc_1' })!;
  const answer = await askClaude(config, { system: 'be strict', content: [imageBlock(Buffer.from('x'), 'image/jpeg'), { type: 'text', text: 'hi' }], maxTokens: 100 }, fetchFn);
  assert.equal(answer.text, '{"ok":true}');
  // claude-sonnet-5-5 is $2 in and $10 out per million tokens.
  assert.equal(answer.costUsd, 0.007);
  assert.equal(seen[0]!.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen[0]!.headers['x-api-key'], 'sk-ant-secretsecret');
  assert.equal(seen[0]!.headers['anthropic-workspace-id'], 'wrkspc_1');
  assert.equal(seen[0]!.body.model, 'claude-sonnet-5-5');
  assert.equal(seen[0]!.body.messages[0]!.content[0]!.type, 'image');
});

test('an error names the status and never carries a key', async () => {
  const fetchFn: typeof fetch = async () => new Response('bad key sk-ant-abcdef123456 refused', { status: 401 });
  const config = claudeConfigFromEnv({ ANTHROPIC_API_KEY: 'k' })!;
  await assert.rejects(askClaude(config, { system: 's', content: [], maxTokens: 10 }, fetchFn), (error: unknown) => {
    assert.ok(error instanceof ClaudeError);
    assert.match(error.message, /401/);
    assert.doesNotMatch(error.message, /abcdef123456/);
    return true;
  });
});
