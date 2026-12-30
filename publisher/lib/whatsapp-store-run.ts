/** The online store at work: set up from the customer's app, called by the store, and a message sent for each order step that is switched on. */
import { changeCrm } from '../api/_crm/change-crm.js';
import { sendOne } from '../api/_crm/send-one.js';
import { whyStopped } from './account-stopped.js';
import { changeFile } from './change-file.js';
import { decrypt, encrypt, parseKey } from './crypto.js';
import { describeError } from './http.js';
import { loadWhatsAppCrm, loadWhatsAppStore, saveWhatsAppStore } from './store.js';
import { maskPhone } from './whatsapp-api-log.js';
import { CrmError } from './whatsapp-crm.js';
import { noteEntry, personOf, releaseStep, rememberPerson, removeStore, renewSecret, sendsOrders, setStep, setStore, takeStep, type StepSetting, type StoreFile, type StoreResult } from './whatsapp-store-file.js';
import { fillOrderValue, type OrderUpdate } from './whatsapp-store-orders.js';

const changeStore = <T>(brand: string, change: (file: StoreFile) => { file: StoreFile; extra: T }): Promise<T> =>
  changeFile(`whatsapp:store:${brand}`, () => loadWhatsAppStore(brand), (file, etag) => saveWhatsAppStore(brand, file, etag), change);

function serverKey(): Buffer {
  try {
    return parseKey(process.env['CHANNEL_KEY']);
  } catch {
    throw new CrmError('The server cannot keep a secret safely yet (its encryption key is not set).', 503);
  }
}

/** Room in the day's limit is kept only while order updates are on. */
async function keepRoom(brand: string): Promise<void> {
  const on = sendsOrders((await loadWhatsAppStore(brand)).file);
  await changeCrm(brand, (crm) => {
    const { sendsOrders: _was, ...rest } = crm;
    return { crm: on ? { ...rest, sendsOrders: true } : rest, extra: null };
  });
}

export async function storeAction(brand: string, action: string, body: Record<string, unknown>, now: number): Promise<Record<string, unknown>> {
  const lock = (secret: string): string => encrypt(secret, serverKey());
  switch (action) {
    case 'setStore': {
      const made = await changeStore(brand, (file) => {
        const next = setStore(file, body, lock, now);
        return { file: next.file, extra: next.made };
      });
      await keepRoom(brand);
      return made === null ? {} : { secret: made };
    }
    case 'newStoreSecret':
      return {
        secret: await changeStore(brand, (file) => {
          const next = renewSecret(file, lock);
          return { file: next.file, extra: next.made };
        }),
      };
    case 'setStoreEvent': {
      const { file: crm } = await loadWhatsAppCrm(brand);
      await changeStore(brand, (file) => ({ file: setStep(file, crm, body), extra: null }));
      await keepRoom(brand);
      return {};
    }
    case 'removeStore':
      await changeStore(brand, (file) => ({ file: removeStore(file), extra: null }));
      await keepRoom(brand);
      return {};
    default:
      throw new CrmError('action is not known');
  }
}

/** What the customer's app shows: never the code, and only the end of a phone number. */
export async function storeView(brand: string, origin: string): Promise<Record<string, unknown>> {
  const { file } = await loadWhatsAppStore(brand);
  if (!file.store) return { store: null, steps: file.steps };
  const { secret: _secret, id, ...store } = file.store;
  return { store: { ...store, address: `${origin}/api/public/v1/store/hook?brand=${encodeURIComponent(brand)}&store=${id}`, recent: file.recent }, steps: file.steps };
}

/** The connected store with its code in the clear, or null when this address belongs to no store. */
export async function storeFor(brand: string, id: string): Promise<{ file: StoreFile; store: NonNullable<StoreFile['store']>; code: string } | null> {
  const { file } = await loadWhatsAppStore(brand);
  return file.store && file.store.id === id ? { file, store: file.store, code: decrypt(file.store.secret, serverKey()) } : null;
}

const MINUTE_MS = 60_000;
/** Notes when the store last called well, or with a wrong code, at most once a minute. */
export async function noteCall(brand: string, which: 'calledAt' | 'refusedAt', now: number): Promise<void> {
  await changeStore(brand, (file) => {
    const last = file.store?.[which];
    if (!file.store || (last && now - Date.parse(last) < MINUTE_MS)) return { file, extra: null };
    return { file: { ...file, store: { ...file.store, [which]: new Date(now).toISOString() } }, extra: null };
  }).catch((error: unknown) => console.error(`whatsapp store: ${brand}: could not note a call: ${describeError(error)}`));
}

export type OrderOutcome = StoreResult | 'already' | 'off';

/** What to do about one order step, decided while its place is taken. */
type Plan = { result: 'test' | 'off' | 'already' } | { result: 'send'; order: OrderUpdate; step: StepSetting; storeName: string };

/**
 * Sends the message of one order step, once. The step is taken before the message goes, so the same news arriving twice (stores repeat
 * themselves) can never send it twice. When it certainly did not go out it is given back, for the next time the store says it.
 */
export async function orderUpdate(brand: string, update: OrderUpdate, isTest: boolean, now: number): Promise<{ result: OrderOutcome; note?: string }> {
  const at = new Date(now).toISOString();
  const plan = await changeStore<Plan>(brand, (file) => {
    const known = personOf(file, update.orderId);
    const order: OrderUpdate = { ...update, phone: update.phone ?? known?.phone ?? null, name: update.name || (known?.name ?? '') };
    if (isTest) return { file: noteEntry(file, { at, event: order.event, number: order.number, to: '', result: 'test' }), extra: { result: 'test' } };
    const remembered = order.phone && known?.phone !== order.phone ? rememberPerson(file, { orderId: order.orderId, phone: order.phone, name: order.name, at }, now) : file;
    const step = remembered.steps[order.event];
    if (!step?.enabled) return { file: remembered, extra: { result: 'off' } };
    const taken = takeStep(remembered, order.key, now);
    if (!taken) return { file: remembered, extra: { result: 'already' } };
    return { file: taken, extra: { result: 'send', order, step, storeName: file.store?.name ?? '' } };
  });
  if (plan.result !== 'send') return { result: plan.result };

  const { order, step, storeName } = plan;
  let note: string | undefined;
  let unsure = false;
  if (!order.phone) note = 'The store sent no phone number we can use.';
  else {
    note = (await whyStopped(brand)) ?? undefined;
    if (note === undefined) {
      const done = await sendOne(brand, { to: order.phone, templateId: step.templateId, params: step.params.map((value) => fillOrderValue(value, order, storeName)), ...(order.name ? { contactName: order.name } : {}) });
      if (!done.ok) {
        note = done.error;
        // WhatsApp may have taken it before the line broke, so it is not tried again.
        unsure = done.status === 502;
      }
    }
  }
  const result: StoreResult = note === undefined ? 'sent' : 'failed';
  await changeStore(brand, (file) => {
    const noted = noteEntry(file, { at, event: order.event, number: order.number, to: order.phone ? maskPhone(order.phone) : '', result, ...(note === undefined ? {} : { note }) });
    return { file: result === 'failed' && !unsure ? releaseStep(noted, order.key) : noted, extra: null };
  });
  return { result, ...(note === undefined ? {} : { note }) };
}
