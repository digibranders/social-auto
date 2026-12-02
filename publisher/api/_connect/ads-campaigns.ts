/**
 * Everything staff do with a client's paid-ads campaigns. Called only by the dashboard's server (EDIT_SECRET). Nothing here ever switches a
 * campaign on without a person's approval of the exact version, and nothing raises a budget.
 *
 * POST /api/ads-campaigns   {"action": "create", "brand", "name", "areaName", "radiusKm", "ageMin", "ageMax", "totalBudget", "startDate", "endDate", "brief": {"business","offer","audience","area"}}
 *                           {"action": "edit", "brand", "id", "patch": {...}}        (an approved campaign goes back to a draft)
 *                           {"action": "approve" | "send" | "pause" | "resume" | "startOver" | "delete", "brand", "id", "live"?: true}   ("send" makes it on Meta paused; with live it also switches it on)
 *                           {"action": "suggestion", "brand", "id", "suggestionId", "apply": true | false}
 *                           {"action": "autopilot", "brand", "id", "mode": "starter" | "smart"}   (also after it was sent)
 *                           {"action": "cap", "brand", "monthlyCap"}        {"action": "pauseAll", "on": true | false}
 * Answers {"campaign": {...}} where there is one, else {"ok": true}. Refusals carry {"code", "error"}.
 */
import {
  approveCampaign,
  createDraft,
  decideSuggestion,
  edit,
  pause,
  remove,
  resume,
  startOver,
  send,
  setAutopilot,
  setMonthlyCap,
  setPausedAll,
  viewOf,
  type CampaignPatch,
} from '../../lib/ads-service.js';
import { adsFor, AdsApiError } from '../../lib/ads.js';
import { AD_GOALS, CampaignError, MAX_RADIUS_KM, MIN_RADIUS_KM } from '../../lib/ads-campaign.js';
import { describeError, isAuthorized, json } from '../../lib/http.js';
import { loadAds, loadAdsCampaigns, storeConfigured } from '../../lib/store.js';

const MAX_BODY_BYTES = 16 * 1024;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const BRAND = /^[a-z0-9][a-z0-9-]{0,40}$/;
const ID = /^[A-Za-z0-9-]{3,40}$/;

const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim().length > 0 && v.length <= max ? v : null);
const num = (v: unknown, min: number, max: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);
const whole = (v: unknown, min: number, max: number): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null);
const bad = (message: string): Response => json(400, { code: 'INVALID_REQUEST', error: message });

function patchOf(raw: unknown): CampaignPatch | string {
  if (typeof raw !== 'object' || raw === null) return 'send the changes as an object';
  const p = raw as Record<string, unknown>;
  const out: CampaignPatch = {};
  if (p['name'] !== undefined) { const v = text(p['name'], 80); if (!v) return 'name must be text up to 80 characters'; out.name = v; }
  if (p['areaName'] !== undefined) { const v = text(p['areaName'], 60); if (!v) return 'areaName must be text up to 60 characters'; out.areaName = v; }
  if (p['radiusKm'] !== undefined) { const v = num(p['radiusKm'], MIN_RADIUS_KM, MAX_RADIUS_KM); if (v === null) return `radiusKm must be ${MIN_RADIUS_KM} to ${MAX_RADIUS_KM}`; out.radiusKm = v; }
  if (p['ageMin'] !== undefined) { const v = whole(p['ageMin'], 18, 65); if (v === null) return 'ageMin must be a whole number from 18 to 65'; out.ageMin = v; }
  if (p['ageMax'] !== undefined) { const v = whole(p['ageMax'], 18, 65); if (v === null) return 'ageMax must be a whole number from 18 to 65'; out.ageMax = v; }
  if (p['totalBudget'] !== undefined) { const v = num(p['totalBudget'], 1, 1_000_000); if (v === null) return 'totalBudget must be a number of rupees'; out.totalBudget = v; }
  for (const k of ['startDate', 'endDate'] as const) if (p[k] !== undefined) { if (typeof p[k] !== 'string' || !DAY.test(p[k] as string)) return `${k} must be YYYY-MM-DD`; out[k] = p[k] as string; }
  if (p['autopilot'] !== undefined) { if (p['autopilot'] !== 'starter' && p['autopilot'] !== 'smart') return 'autopilot must be "starter" or "smart"'; out.autopilot = p['autopilot']; }
  if (p['ads'] !== undefined) {
    if (!Array.isArray(p['ads']) || p['ads'].length > 12) return 'ads must be a list';
    out.ads = [];
    for (const a of p['ads'] as Array<Record<string, unknown>>) {
      if (typeof a !== 'object' || a === null || typeof a['id'] !== 'string' || !ID.test(a['id'])) return 'each ad needs an id';
      const one: NonNullable<CampaignPatch['ads']>[number] = { id: a['id'] };
      if (a['headline'] !== undefined) { if (typeof a['headline'] !== 'string' || a['headline'].length > 200) return 'headline must be text'; one.headline = a['headline']; }
      if (a['text'] !== undefined) { if (typeof a['text'] !== 'string' || a['text'].length > 2000) return 'text must be text'; one.text = a['text']; }
      if (a['enabled'] !== undefined) { if (typeof a['enabled'] !== 'boolean') return 'enabled must be true or false'; one.enabled = a['enabled']; }
      if (a['imageKey'] !== undefined) { if (a['imageKey'] !== null && !(typeof a['imageKey'] === 'string' && /^[0-9a-f]{32}$/.test(a['imageKey']))) return 'imageKey must be a picture key or null'; one.imageKey = a['imageKey'] as string | null; }
      out.ads.push(one);
    }
  }
  return out;
}

export async function POST(request: Request): Promise<Response> {
  if (!isAuthorized(request, process.env['EDIT_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'request too large' });
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body !== 'object' || body === null) return bad('send JSON');
  const action = body['action'];
  const now = Date.now();
  const brand = body['brand'];
  const id = body['id'];
  const needBrand = typeof brand === 'string' && BRAND.test(brand);
  const needId = needBrand && typeof id === 'string' && ID.test(id);

  const answer = async (campaignId: string, forBrand: string): Promise<Response> => {
    const [{ file }, { file: ads }] = await Promise.all([loadAdsCampaigns(), loadAds()]);
    const found = file.campaigns.find((c) => c.id === campaignId && c.brand === forBrand);
    return found ? json(200, { campaign: viewOf(found, file, adsFor(ads, forBrand), now) }) : json(200, { ok: true });
  };

  try {
    switch (action) {
      case 'create': {
        if (!needBrand) return bad('brand is required');
        const name = text(body['name'], 80);
        const areaName = text(body['areaName'], 60);
        const radiusKm = num(body['radiusKm'], MIN_RADIUS_KM, MAX_RADIUS_KM);
        const ageMin = whole(body['ageMin'], 18, 65);
        const ageMax = whole(body['ageMax'], 18, 65);
        const totalBudget = num(body['totalBudget'], 1, 1_000_000);
        const startDate = body['startDate'];
        const endDate = body['endDate'];
        const brief = body['brief'] as Record<string, unknown> | null;
        const goal = body['goal'] === undefined ? 'whatsapp' : AD_GOALS.find((g) => g === body['goal']);
        if (goal === undefined) return bad('goal must be "whatsapp" or "messenger"');
        if (!name || !areaName || radiusKm === null || ageMin === null || ageMax === null || totalBudget === null) return bad('name, areaName, radiusKm, ageMin, ageMax and totalBudget are required');
        if (typeof startDate !== 'string' || !DAY.test(startDate) || typeof endDate !== 'string' || !DAY.test(endDate)) return bad('startDate and endDate must be YYYY-MM-DD');
        const business = text(brief?.['business'], 80);
        const offer = text(brief?.['offer'], 300);
        if (!business || !offer) return bad('the brief needs the business name and what it offers');
        const audience = typeof brief?.['audience'] === 'string' ? brief['audience'].slice(0, 200) : '';
        const { campaign, note } = await createDraft({ brand: brand as string, name, areaName, radiusKm, ageMin, ageMax, totalBudget, startDate, endDate, goal, brief: { business, offer, audience, area: areaName } }, now);
        const view = await answer(campaign.id, campaign.brand);
        const payload = (await view.json()) as Record<string, unknown>;
        return json(200, { ...payload, ...(note ? { note } : {}) });
      }
      case 'edit': {
        if (!needId) return bad('brand and id are required');
        const patch = patchOf(body['patch']);
        if (typeof patch === 'string') return bad(patch);
        await edit(brand as string, id as string, patch, now);
        return answer(id as string, brand as string);
      }
      case 'approve':
      case 'send':
      case 'pause':
      case 'resume':
      case 'startOver':
      case 'delete': {
        if (!needId) return bad('brand and id are required');
        if (action === 'approve') await approveCampaign(brand as string, id as string, now);
        else if (action === 'send') await send(brand as string, id as string, body['live'] === true, now);
        else if (action === 'pause') await pause(brand as string, id as string, now);
        else if (action === 'resume') await resume(brand as string, id as string, now);
        else if (action === 'startOver') await startOver(brand as string, id as string, now);
        else {
          await remove(brand as string, id as string);
          return json(200, { ok: true });
        }
        return answer(id as string, brand as string);
      }
      case 'autopilot': {
        if (!needId || (body['mode'] !== 'starter' && body['mode'] !== 'smart')) return bad('brand, id and mode ("starter" or "smart") are required');
        await setAutopilot(brand as string, id as string, body['mode'], now);
        return answer(id as string, brand as string);
      }
      case 'suggestion': {
        if (!needId || typeof body['suggestionId'] !== 'string' || !ID.test(body['suggestionId']) || typeof body['apply'] !== 'boolean') return bad('brand, id, suggestionId and apply are required');
        await decideSuggestion(brand as string, id as string, body['suggestionId'], body['apply'], now);
        return answer(id as string, brand as string);
      }
      case 'cap': {
        const cap = body['monthlyCap'];
        if (!needBrand || typeof cap !== 'number') return bad('brand and monthlyCap are required');
        await setMonthlyCap(brand as string, cap);
        return json(200, { ok: true });
      }
      case 'pauseAll': {
        if (typeof body['on'] !== 'boolean') return bad('on must be true or false');
        return json(200, await setPausedAll(body['on'], now));
      }
      default:
        return bad('unknown action');
    }
  } catch (error) {
    if (error instanceof CampaignError) return json(error.status, { code: error.code, error: error.message });
    if (error instanceof AdsApiError) return json(502, { code: 'META_FAILED', error: error.message });
    console.error(describeError(error));
    return json(500, { error: 'could not do that' });
  }
}
