/** Making, following and counting the codes of tracked website buttons (see whatsapp-clicks.ts). */
import { randomBytes } from 'node:crypto';
import { describeError } from './http.js';
import { inTurn } from './in-turn.js';
import { EditError } from './overrides.js';
import { loadWhatsAppClickIndex, loadWhatsAppClicks, loadWhatsAppNumbers, saveWhatsAppClickIndex, saveWhatsAppClicks } from './store.js';
import { CrmError } from './whatsapp-crm-base.js';
import { addClickSends, CLICK_CODE, clickTarget, keepUrls, type ClickFile, type ClickSend } from './whatsapp-clicks.js';
import { brandOfNumber } from './whatsapp-numbers.js';
import { trackedButtons, type TemplateShape } from './whatsapp-template-shape.js';

const token = (bytes: number): string => randomBytes(bytes).toString('base64url');

/** One read-change-save, waiting its turn and trying again when another save won. Returning the same file saves nothing. */
async function retried<F>(key: string, load: () => Promise<{ file: F; etag: string | null }>, save: (file: F, etag: string | null) => Promise<void>, change: (file: F) => F): Promise<F> {
  return inTurn(key, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await load();
      const next = change(file);
      if (next === file) return file;
      try {
        await save(next, etag);
        return next;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
        throw error;
      }
    }
  });
}

const changeClicks = (brand: string, change: (file: ClickFile) => ClickFile): Promise<ClickFile> =>
  retried(`whatsapp:clicks:${brand}`, () => loadWhatsAppClicks(brand), (file, etag) => saveWhatsAppClicks(brand, file, etag), change);

/** The business's tag, made on its first tracked send. */
async function tagOf(brand: string): Promise<string> {
  const { file } = await loadWhatsAppClicks(brand);
  if (file.tag) return file.tag;
  const fresh = token(6);
  const index = await retried('whatsapp:click-index', loadWhatsAppClickIndex, saveWhatsAppClickIndex, (current) =>
    Object.values(current.tags).includes(brand) ? current : { tags: { ...current.tags, [fresh]: brand } },
  );
  const tag = Object.keys(index.tags).find((t) => index.tags[t] === brand) ?? fresh;
  await changeClicks(brand, (current) => (current.tag ? current : { ...current, tag }));
  return tag;
}

/** One new code for each address, saved before the message leaves so the link works the moment it arrives. */
async function mintCodes(brand: string, targets: readonly string[], now: number): Promise<string[]> {
  const tag = await tagOf(brand);
  let codes: string[] = [];
  await changeClicks(brand, (file) => {
    let urls = file.urls;
    const sends: ClickSend[] = [];
    codes = targets.map((target) => {
      let saved = urls.find((e) => e.u === target);
      if (!saved) {
        saved = { r: token(6).slice(0, 6), u: target };
        urls = keepUrls([...urls, saved]);
      }
      const send = { k: token(12), u: saved.r, at: now };
      sends.push(send);
      return `${tag}${saved.r}${send.k}`;
    });
    return addClickSends({ ...file, urls }, sends, now);
  });
  return codes;
}

export interface PreparedClicks {
  /** The button parts of the send, one for each tracked button. */
  components: Record<string, unknown>[];
  /** Notes which message the codes went out in. A failure is logged only: the message has gone. */
  sent: (messageId: string) => Promise<void>;
}

/** The codes for one send of a template with tracked buttons. The addresses come from the saved template only. */
export async function prepareClicks(phoneNumberId: string, shape: TemplateShape, now: number): Promise<PreparedClicks> {
  const brand = brandOfNumber((await loadWhatsAppNumbers()).file, phoneNumberId);
  const buttons = trackedButtons(shape).map((b) => ({ index: b.index, target: clickTarget(b.url) }));
  if (brand === null || buttons.some((b) => b.target === null)) throw new CrmError('This template counts clicks but its website address cannot be used. Save the template again.', 409);
  const codes = await mintCodes(brand, buttons.map((b) => b.target as string), now);
  const minted = new Set(codes.map((code) => CLICK_CODE.exec(code)?.[3]));
  return {
    components: buttons.map((b, i) => ({ type: 'button', sub_type: 'url', index: String(b.index), parameters: [{ type: 'text', text: codes[i] }] })),
    sent: async (messageId) => {
      await changeClicks(brand, (file) => ({ ...file, sends: file.sends.map((s) => (minted.has(s.k) ? { ...s, m: messageId } : s)) })).catch((error: unknown) =>
        console.error(`whatsapp: could not note a tracked send of ${brand}: ${describeError(error)}`),
      );
    },
  };
}

/**
 * Where a code leads, or null when we never gave it. `count` says a person opened it; only their first click is written. A code whose send
 * is no longer kept still opens the saved address.
 */
export async function followClick(code: string, count: boolean, now: number): Promise<string | null> {
  const [, tag, ref, key] = CLICK_CODE.exec(code) ?? [];
  if (!tag || !ref || !key) return null;
  const { tags } = (await loadWhatsAppClickIndex()).file;
  const brand = Object.hasOwn(tags, tag) ? tags[tag] : undefined;
  if (brand === undefined) return null;
  const { file } = await loadWhatsAppClicks(brand);
  const saved = file.urls.find((e) => e.r === ref);
  const target = saved ? clickTarget(saved.u) : null;
  if (target === null) return null;
  const waiting = (s: ClickSend): boolean => s.k === key && s.u === ref && s.c === undefined;
  if (count && file.sends.some(waiting)) {
    // Someone who clicked is sent on even when the count cannot be saved.
    await changeClicks(brand, (current) => (current.sends.some(waiting) ? { ...current, sends: current.sends.map((s) => (waiting(s) ? { ...s, c: now } : s)) } : current)).catch(
      (error: unknown) => console.error(`whatsapp: could not count a click of ${brand}: ${describeError(error)}`),
    );
  }
  return target;
}

/** The messages whose tracked link a person opened, with when. */
export async function linkClicks(brand: string): Promise<Map<string, string>> {
  const { file } = await loadWhatsAppClicks(brand);
  const clicks = new Map<string, string>();
  for (const send of file.sends) if (send.m !== undefined && send.c !== undefined && !clicks.has(send.m)) clicks.set(send.m, new Date(send.c).toISOString());
  return clicks;
}
