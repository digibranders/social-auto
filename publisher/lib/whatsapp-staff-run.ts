/** The staff list and its notices at work: changed from the customer's app, and sent in batches that the server's timer carries on. */
import { sendOne } from '../api/_crm/send-one.js';
import { whyStopped } from './account-stopped.js';
import { changeFile } from './change-file.js';
import { loadWhatsApp, loadWhatsAppCrm, loadWhatsAppNumbers, loadWhatsAppStaff, saveWhatsAppStaff } from './store.js';
import { bulkLeft, CrmError, dailyCap, furthestDelivery, hasStopped, isBlocked, type CrmFile } from './whatsapp-crm.js';
import { cleanUtilityChoice } from './whatsapp-order-template.js';
import { scopeMessages } from './whatsapp-numbers.js';
import { addStaff, claimNotice, createNotice, fillStaffValue, importStaff, removeStaff, settleNotice, teamsOf, unknownStaffField, updateStaff, type Notice, type NoticeResult, type StaffFile } from './whatsapp-staff-file.js';
import { TOKEN_EXPIRED_MESSAGE } from './whatsapp.js';

const changeStaff = <T>(brand: string, change: (file: StaffFile) => { file: StaffFile; extra: T }): Promise<T> =>
  changeFile(`whatsapp:staff:${brand}`, () => loadWhatsAppStaff(brand), (file, etag) => saveWhatsAppStaff(brand, file, etag), change);

const mayGet = (crm: CrmFile) => (phone: string): boolean => !hasStopped(crm, phone) && !isBlocked(crm, phone);

export interface NoticeCount {
  id: string;
  sent: number;
  failed: number;
  waiting: number;
  problem?: string;
}

const countOf = (notice: Notice): NoticeCount => ({
  id: notice.id,
  sent: notice.results.filter((r) => r.messageId).length,
  failed: notice.results.filter((r) => !r.messageId).length,
  waiting: notice.waiting.length + (notice.claim?.people.length ?? 0),
  ...(notice.problem ? { problem: notice.problem } : {}),
});

/** Sends the next people of one notice. */
async function sendBatch(brand: string, id: string, now: number): Promise<NoticeCount | null> {
  const notice = await changeStaff(brand, (file) => {
    const taken = claimNotice(file, id, now);
    return { file: taken.file, extra: taken.notice };
  });
  if (!notice?.claim) return null;
  const results: NoticeResult[] = [];
  let problem: string | undefined;
  try {
    for (const person of notice.claim.people) {
      // Read for every person: a STOP that arrives during the run is obeyed, and orders and login codes use the same day's limit.
      const { file: crm } = await loadWhatsAppCrm(brand);
      if (bulkLeft(crm, dailyCap(process.env, crm.metaLimit), now) < 1) {
        problem = "Today's limit is reached. The rest goes out tomorrow.";
        break;
      }
      const done = await sendOne(brand, { to: person.phone, templateId: notice.templateId, params: notice.params.map((value) => fillStaffValue(value, person)) });
      if (!done.ok && (done.status === 429 || done.status === 503 || done.error === TOKEN_EXPIRED_MESSAGE)) {
        problem = done.error;
        break;
      }
      results.push({ phone: person.phone, name: person.name, ...(done.ok ? { messageId: done.id ?? 'unknown' } : { error: done.error }) });
    }
  } finally {
    await changeStaff(brand, (file) => ({ file: settleNotice(file, id, results, problem), extra: null }));
  }
  const saved = (await loadWhatsAppStaff(brand)).file.notices.find((n) => n.id === id);
  return saved ? countOf(saved) : null;
}

/** Starts a notice and sends its first batch at once; the timer sends the rest. `team` null is everyone. */
export async function sendNotice(brand: string, input: { templateId: unknown; params: unknown; team: string | null; by: string }, now: number): Promise<NoticeCount> {
  const { file: crm } = await loadWhatsAppCrm(brand);
  const { template, params } = cleanUtilityChoice(crm, input.templateId, input.params);
  const wrong = params.map(unknownStaffField).find((f) => f !== undefined);
  if (wrong !== undefined) throw new CrmError(`There is no staff detail called $${wrong}.`);
  const notice = await changeStaff(brand, (file) => {
    const made = createNotice(file, { by: input.by, templateId: template.id, templateName: template.name, params, team: input.team }, mayGet(crm), now);
    return { file: made.file, extra: made.notice };
  });
  return (await sendBatch(brand, notice.id, now)) ?? countOf(notice);
}

/** The next batch of every notice still going out, for the timer. */
export async function runDueNotices(brand: string, now: number): Promise<number> {
  const { file } = await loadWhatsAppStaff(brand);
  const going = file.notices.filter((n) => n.status === 'sending');
  if (going.length === 0 || (await whyStopped(brand)) !== null) return 0;
  let sent = 0;
  for (const notice of going) {
    const before = countOf(notice).sent;
    sent += Math.max(0, ((await sendBatch(brand, notice.id, now))?.sent ?? before) - before);
  }
  return sent;
}

export async function staffAction(brand: string, action: string, body: Record<string, unknown>, by: string, now: number): Promise<Record<string, unknown>> {
  const plain = (change: (file: StaffFile) => StaffFile): Promise<Record<string, unknown>> => changeStaff(brand, (file) => ({ file: change(file), extra: {} }));
  switch (action) {
    case 'addStaff':
      return plain((file) => addStaff(file, body, now));
    case 'importStaff':
      return changeStaff(brand, (file) => {
        const { file: next, added, skipped } = importStaff(file, body, now);
        return { file: next, extra: { added, skipped } };
      });
    case 'updateStaff':
      return plain((file) => updateStaff(file, body));
    case 'removeStaff':
      return plain((file) => removeStaff(file, body['id']));
    case 'sendNotice':
      return { ...(await sendNotice(brand, { templateId: body['templateId'], params: body['params'], team: typeof body['team'] === 'string' && body['team'] ? body['team'] : null, by }, now)) };
    default:
      throw new CrmError('action is not known');
  }
}

/** The list, the teams and the last notices with what became of each message. */
export async function staffView(brand: string): Promise<Record<string, unknown>> {
  const [{ file }, { file: crm }, { file: messages }, { file: numbers }] = await Promise.all([loadWhatsAppStaff(brand), loadWhatsAppCrm(brand), loadWhatsApp(), loadWhatsAppNumbers()]);
  const status = new Map(scopeMessages(messages, numbers, brand).messages.map((m) => [m.id, m]));
  const may = mayGet(crm);
  return {
    staff: file.staff.map((s) => ({ ...s, stopped: !may(s.phone) })),
    teams: teamsOf(file),
    notices: file.notices.map((n) => ({
      ...countOf(n),
      at: n.at,
      by: n.by,
      templateName: n.templateName,
      team: n.team,
      status: n.status,
      people: n.results.map((r) => {
        const message = r.messageId ? status.get(r.messageId) : undefined;
        const error = r.error ?? message?.error;
        return { name: r.name, phone: r.phone, status: r.messageId ? furthestDelivery(undefined, message?.status) : 'failed', ...(error ? { error } : {}) };
      }),
    })),
  };
}
