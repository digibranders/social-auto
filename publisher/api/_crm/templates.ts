/** Message templates: the actions of POST /api/whatsapp-crm that change the document, and those that talk to Meta. */
import { describeError } from '../../lib/http.js';
import { loadWhatsAppCrm } from '../../lib/store.js';
import { clickBase } from '../../lib/whatsapp-clicks.js';
import { trackedButtons } from '../../lib/whatsapp-template-shape.js';
import { applyMetaStatuses, assertUnused, changedTemplate, createTemplate, CrmError, deleteTemplate, importMetaTemplates, cleanLibraryChoice, limitOfTier, replaceTemplate, setTemplateStatus, templateById, updateTemplate, type Template, type TemplateContent, withoutMissingTemplates } from '../../lib/whatsapp-crm.js';
import { browseLibrary, createFromLibrary, deleteMetaTemplate, describeNumber, editTemplate, fetchTemplates, isTokenError, submitTemplate, TOKEN_EXPIRED_MESSAGE, type WhatsAppConfig } from '../../lib/whatsapp.js';
import { changeCrm } from './change-crm.js';
import type { Change, MetaAction } from './types.js';

const contentOf = (b: Record<string, unknown>): TemplateContent => ({
  category: b['category'], parameterFormat: b['parameterFormat'], header: b['header'], headerExample: b['headerExample'], body: b['body'], examples: b['examples'], footer: b['footer'], buttons: b['buttons'], ctas: b['ctas'], ttlSeconds: b['ttlSeconds'],
  headerFormat: b['headerFormat'], headerHandle: b['headerHandle'], headerFileId: b['headerFileId'], auth: b['auth'], offer: b['offer'], cards: b['cards'], cardFormat: b['cardFormat'],
});

export const TEMPLATES_ACTIONS: Record<string, Change> = {
  createTemplate: (crm, b, now) => {
    const made = createTemplate(crm, { ...contentOf(b), name: b['name'], language: b['language'] }, now);
    return { crm: made.crm, extra: { id: made.template.id } };
  },
  /** A draft only: one that Meta holds goes through editTemplate. */
  updateTemplate: (crm, b) => ({ crm: updateTemplate(crm, b['id'], contentOf(b)) }),
};

/** Runs a call to Meta, turning its failure into our words. */
async function atMeta<T>(what: string, refusal: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isTokenError(error)) throw new CrmError(TOKEN_EXPIRED_MESSAGE, 409);
    console.error(`whatsapp: ${what}: ${describeError(error)}`);
    throw new CrmError(refusal, 502);
  }
}

function needAccount(config: WhatsAppConfig): void {
  if (!config.wabaId) throw new CrmError('The business account id is not set for this client. Add it under Settings.', 409);
}

/** Said before Meta is asked, so it is not taken for Meta refusing the template. */
function needClickAddress(template: Template): void {
  if (trackedButtons(template).length && !clickBase()) throw new CrmError('Counting clicks is not set up on this server yet. Untick "Count clicks".', 409);
}

const submit: MetaAction = async (brand, config, body) => {
  const { file } = await loadWhatsAppCrm(brand);
  const template = templateById(file, body['id']);
  if (template.status === 'rejected') throw new CrmError('WhatsApp already holds this template. Edit it to send it for review again.', 409);
  if (template.status !== 'draft') throw new CrmError('That template was already submitted.', 409);
  needAccount(config);
  needClickAddress(template);
  const done = await atMeta(`submit template ${template.name}`, 'Meta refused the template. Check the name, the text and the examples.', () => submitTemplate(config, template));
  await changeCrm(brand, (crm) => {
    const next = setTemplateStatus(crm, template.id, done.status === 'APPROVED' ? 'approved' : 'pending');
    return { crm: done.metaId ? replaceTemplate(next, { ...templateById(next, template.id), metaId: done.metaId }) : next, extra: null };
  });
  return { status: done.status };
};

/** Meta's id for what it holds under this name and language, or null. */
async function heldByMeta(config: WhatsAppConfig, template: Template): Promise<string | null> {
  const found = await atMeta(`find template ${template.name}`, 'Meta did not answer for that template. Try again.', () => fetchTemplates(config, template.name));
  return found.find((t) => t.language === template.language)?.metaId ?? null;
}

const EDITABLE: ReadonlySet<Template['status']> = new Set(['approved', 'rejected', 'paused']);

/** Changes a template Meta holds. Meta reviews it again. */
const edit: MetaAction = async (brand, config, body) => {
  const { file } = await loadWhatsAppCrm(brand);
  const before = templateById(file, body['id']);
  if (!EDITABLE.has(before.status)) throw new CrmError('Only an approved, rejected or paused template can be changed. Wait for the review to finish.', 409);
  assertUnused(file, before.id);
  needAccount(config);
  const next = changedTemplate(before, contentOf(body));
  needClickAddress(next);
  const approved = before.status === 'approved';
  if (approved && next.category !== before.category) throw new CrmError('The category of an approved template cannot be changed.', 409);
  const metaId = before.metaId ?? (await heldByMeta(config, before));
  if (!metaId) throw new CrmError('That template is no longer on WhatsApp. Delete it here and make a new one.', 409);
  await atMeta(`edit template ${before.name}`, 'Meta refused the change. An approved template can be changed once a day and 10 times a month; check the text and the examples too.', () => editTemplate(config, metaId, next, approved));
  await changeCrm(brand, (crm) => ({ crm: replaceTemplate(crm, { ...next, metaId, status: 'pending' }), extra: null }));
  return { status: 'PENDING' };
};

/** Deletes a template here and, once Meta holds it, there first: otherwise the next sync brings it back. A draft needs no number. */
export async function removeTemplate(brand: string, config: WhatsAppConfig | null, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { file } = await loadWhatsAppCrm(brand);
  const template = templateById(file, body['id']);
  assertUnused(file, template.id);
  if (template.status !== 'draft') {
    if (!config?.wabaId) throw new CrmError('This template is on WhatsApp too. Connect the number to delete it.', 409);
    const metaId = await heldByMeta(config, template);
    // When Meta no longer has it, only our record is left to remove.
    if (metaId) await atMeta(`delete template ${template.name}`, 'Meta did not delete the template, so it is kept. Try again.', () => deleteMetaTemplate(config, template.name, metaId));
  }
  await changeCrm(brand, (crm) => ({ crm: deleteTemplate(crm, template.id), extra: null }));
  return {};
}

const sync: MetaAction = async (brand, config, _body, now) => {
  if (!config.wabaId) throw new CrmError('The business account id is not set for this client. Add it under Settings.', 409);
  let statuses;
  try {
    statuses = await fetchTemplates(config);
  } catch (error) {
    if (isTokenError(error)) throw new CrmError(TOKEN_EXPIRED_MESSAGE, 409);
    console.error(`whatsapp: read templates: ${describeError(error)}`);
    throw new CrmError('Meta did not answer for the templates. Check the business account id and the access token.', 502);
  }
  // The number's limit comes along. It is extra: without it the templates are still brought up to date.
  const limit = await describeNumber(config).then((n) => limitOfTier(n.messagingLimit), (error: unknown) => {
    console.error(`whatsapp: read the number's limit: ${describeError(error)}`);
    return null;
  });
  return changeCrm(brand, (crm) => {
    const updated = applyMetaStatuses(crm, statuses);
    const present = withoutMissingTemplates(updated.crm, statuses);
    const brought = importMetaTemplates(present.crm, statuses, now);
    return { crm: limit === null ? brought.crm : { ...brought.crm, metaLimit: limit }, extra: { changed: updated.changed, added: brought.added, missing: present.missing } };
  });
};

const library: MetaAction = async (_brand, config, body) => {
  const search = typeof body['search'] === 'string' ? body['search'].trim().slice(0, 100) : '';
  const language = typeof body['language'] === 'string' && /^[a-z]{2,3}(_[A-Z]{2})?$/.test(body['language']) ? body['language'] : '';
  const templates = await atMeta('read the template library', 'Meta did not open its library. Try again.', () => browseLibrary(config, search, language));
  return { templates };
};

const fromLibrary: MetaAction = async (brand, config, body, now) => {
  needAccount(config);
  const { file } = await loadWhatsAppCrm(brand);
  const wanted = cleanLibraryChoice(file, body);
  const done = await atMeta(`add library template ${wanted.name}`, 'Meta did not add that template. Check the website address or phone number, or try another name.', () => createFromLibrary(config, wanted));
  // The words are Meta's, so they are read back from it.
  const found = await fetchTemplates(config, wanted.name).catch((error: unknown) => {
    console.error(`whatsapp: read the new library template: ${describeError(error)}`);
    return [];
  });
  await changeCrm(brand, (crm) => ({ crm: importMetaTemplates(crm, found.filter((t) => t.language === wanted.language), now).crm, extra: null }));
  return { status: done.status };
};

export const TEMPLATES_META_ACTIONS = { submitTemplate: submit, editTemplate: edit, syncTemplates: sync, browseLibrary: library, createFromLibrary: fromLibrary } satisfies Record<string, MetaAction>;
