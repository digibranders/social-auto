/** Helpers for tests of a customer's WhatsApp through the product API: a connected workspace, a fake Meta, and templates. */
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { changeCrm } from '../api/_crm/change-crm.ts';
import { resetPublicLimits } from '../api/_public/api-call.ts';
import { GET as whatsappGet, POST as whatsappPost } from '../api/_v1/whatsapp.ts';
import { POST as workspacesPost } from '../api/_v1/workspaces.ts';
import { encrypt } from '../lib/crypto.ts';
import { loadWhatsAppNumbers, saveWhatsAppNumbers } from '../lib/store.ts';
import { createTemplate, setTemplateStatus } from '../lib/whatsapp-crm.ts';
import { call, CHANNEL_KEY, withProducts, type Answer } from './product-test-kit.ts';

const ENV = ['EDIT_SECRET', 'SOCIAL_PUBLISHING_ENABLED', 'WHATSAPP_DAILY_CAP', 'WHATSAPP_GRAPH_URL', 'PUBLIC_ORIGIN', 'WHATSAPP_AUTOMATION'] as const;

export async function withWhatsApp(run: () => Promise<void>): Promise<void> {
  await withProducts(async () => {
    const before = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
    for (const name of ENV) delete process.env[name];
    process.env['EDIT_SECRET'] = 'edit-secret';
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
    resetPublicLimits();
    try {
      await run();
    } finally {
      mock.restoreAll();
      for (const name of ENV) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
  });
}

export interface SentToMeta {
  to: string;
  template: string;
  /** The values of the message's text, in order. */
  values: string[];
  body: Record<string, unknown>;
}

/** Answers every call to Meta and remembers the messages. `refuse` makes it turn one down. */
export function fakeMeta(refuse: (to: string) => boolean = () => false): SentToMeta[] {
  const sent: SentToMeta[] = [];
  mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { to?: string; template?: { name: string; components?: { type: string; parameters?: { text?: string }[] }[] } };
    if (refuse(body.to ?? '')) return Response.json({ error: { message: 'No', code: 131026 } }, { status: 400 });
    const values = (body.template?.components ?? []).filter((c) => c.type === 'body').flatMap((c) => (c.parameters ?? []).map((p) => p.text ?? ''));
    sent.push({ to: body.to ?? '', template: body.template?.name ?? '', values, body: body as Record<string, unknown> });
    return Response.json({ messages: [{ id: `wamid.out-${sent.length}` }] });
  });
  return sent;
}

export async function workspace(externalId = 'shop-1', phoneNumberId = '111222333'): Promise<string> {
  const made = await call(workspacesPost, '/api/v1/workspaces', { json: { externalId, name: externalId } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const brand = String((made.body['workspace'] as { id: string }).id);
  const { file, etag } = await loadWhatsAppNumbers();
  await saveWhatsAppNumbers({ numbers: [...file.numbers, { brand, phoneNumberId, wabaId: '999000111', token: encrypt(`TOKEN-${brand}`, Buffer.from(CHANNEL_KEY, 'hex')) }] }, etag);
  return brand;
}

/** Adds one approved template and answers its id. */
export const approvedTemplate = (brand: string, input: Record<string, unknown>): Promise<string> =>
  changeCrm(brand, (crm) => {
    const made = createTemplate(crm, { language: 'en', category: 'UTILITY', ...input } as Parameters<typeof createTemplate>[1], Date.now());
    return { crm: setTemplateStatus(made.crm, made.template.id, 'approved'), extra: made.template.id };
  });

export const manage = (body: Record<string, unknown>, externalId = 'shop-1'): Promise<Answer> => call(whatsappPost, '/api/v1/whatsapp', { json: { externalId, ...body }, headers: { 'x-social-actor': 'user_42' } });
export const view = async (name: string, externalId = 'shop-1'): Promise<Record<string, any>> => {
  const answer = await call(whatsappGet, `/api/v1/whatsapp?externalId=${externalId}&view=${name}`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
};
