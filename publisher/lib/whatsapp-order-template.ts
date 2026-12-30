/** Which templates the server may send by itself for an order or to staff: approved, utility, and complete with only words filled in. */
import { CrmError, templateById, type CrmFile, type Template } from './whatsapp-crm.js';
import { mediaNeeded, slotsOf } from './whatsapp-template-shape.js';

const MAX_VALUE = 300;

/** The chosen template and a value for each of its variables. Throws CrmError, in plain words, when it cannot be used. */
export function cleanUtilityChoice(crm: CrmFile, templateId: unknown, values: unknown): { template: Template; params: string[] } {
  const template = templateById(crm, templateId);
  if (template.status !== 'approved') throw new CrmError('Choose a template WhatsApp has approved.');
  if (template.category !== 'UTILITY') throw new CrmError('Choose a utility template. WhatsApp does not allow marketing in these messages.');
  if (template.unsendable || mediaNeeded(template).length > 0 || template.offer) throw new CrmError('Choose a template with words only, without a picture, video or file.');
  const slots = slotsOf(template);
  const given = Array.isArray(values) ? values.map((v) => (typeof v === 'string' ? v.replace(/[\p{Cc}\s]+/gu, ' ').trim() : '')) : [];
  if (given.length !== slots.length || given.some((v) => !v)) throw new CrmError('Fill in every variable of the template.');
  if (given.some((v) => v.length > MAX_VALUE)) throw new CrmError(`Each value can be at most ${MAX_VALUE} characters.`);
  return { template, params: given };
}
