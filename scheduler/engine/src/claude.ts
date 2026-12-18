/**
 * A small Claude (Anthropic Messages API) client for the engine: text and pictures in, text out. It only exists to give the engine a second pair of eyes
 * (an art director that looks at a photo, and a checker that looks at a finished picture). Settings come from the environment; the model must have a listed
 * price (usage.ts), so what it costs is always known and a mistake cannot run up an unpriced bill.
 */
import { redact } from './ai.ts';
import { costOf } from './usage.ts';

export class ClaudeError extends Error {
  /** The HTTP status, when Claude answered with one (absent for a connection fault). */
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ClaudeError';
    this.status = status;
  }
}

export interface ClaudeConfig {
  apiKey: string;
  /** Needed when the key is not tied to one workspace. */
  workspaceId: string | null;
  model: string;
  base: string;
}

type Env = Record<string, string | undefined>;

/** The settings, or null when no key is set (the feature is then simply off). */
export function claudeConfigFromEnv(env: Env): ClaudeConfig | null {
  const apiKey = env['ANTHROPIC_API_KEY'];
  if (!apiKey) return null;
  const model = env['ANTHROPIC_MODEL'] || 'claude-sonnet-5-5';
  if (costOf({ kind: 'text', model, inputTokens: 1, outputTokens: 1 }) === null) throw new ClaudeError(`ANTHROPIC_MODEL ${model} has no listed price in usage.ts, so its cost could not be limited`);
  return { apiKey, workspaceId: env['ANTHROPIC_WORKSPACE_ID'] || null, model, base: (env['ANTHROPIC_BASE_URL'] || 'https://api.anthropic.com').replace(/\/+$/, '') };
}

export type ClaudeBlock = { type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

export interface ClaudeTurn {
  role: 'user' | 'assistant';
  content: ClaudeBlock[];
}

export interface ClaudeRequest {
  system: string;
  /** One user message. Ignored when `turns` is given. */
  content: ClaudeBlock[];
  /** A conversation of several turns (a corrected retry carries the earlier answer). */
  turns?: ClaudeTurn[];
  maxTokens: number;
}

export interface ClaudeAnswer {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** Dollars, from the listed price. */
  costUsd: number;
}

export const imageBlock = (bytes: Buffer, type: string): ClaudeBlock => ({ type: 'image', source: { type: 'base64', media_type: type, data: bytes.toString('base64') } });

export async function askClaude(config: ClaudeConfig, request: ClaudeRequest, fetchFn: typeof fetch = fetch): Promise<ClaudeAnswer> {
  const response = await fetchFn(`${config.base}/v1/messages`, {
    method: 'POST',
    headers: {
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      ...(config.workspaceId ? { 'anthropic-workspace-id': config.workspaceId } : {}),
    },
    body: JSON.stringify({ model: config.model, max_tokens: request.maxTokens, system: request.system, messages: request.turns ?? [{ role: 'user', content: request.content }] }),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  if (!response.ok) throw new ClaudeError(`Claude answered ${response.status}: ${redact(text).slice(0, 300)}`, response.status);
  let body: { content?: Array<{ type?: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number }; stop_reason?: string };
  try {
    body = JSON.parse(text);
  } catch {
    throw new ClaudeError('Claude answered with something that is not JSON');
  }
  const answer = (body.content ?? []).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('');
  const inputTokens = body.usage?.input_tokens ?? 0;
  const outputTokens = body.usage?.output_tokens ?? 0;
  return { text: answer, inputTokens, outputTokens, costUsd: costOf({ kind: 'text', model: config.model, inputTokens, outputTokens }) ?? 0 };
}
