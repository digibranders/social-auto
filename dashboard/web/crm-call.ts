/** Posts one action about a client's WhatsApp book to the dashboard's server and hands back the plain answer, so a window can show its own error sentence. */
export interface CrmAnswer {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

export async function callCrm(brand: string, action: string, payload: Record<string, unknown>): Promise<CrmAnswer> {
  try {
    const response = await fetch('/api/whatsapp-crm', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, brand, action }) });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 401) return { ok: false, status: 401, body: { error: 'You were signed out. Reload the page and sign in again.' } };
    return { ok: response.ok, status: response.status, body };
  } catch {
    return { ok: false, status: 0, body: { error: 'The dashboard could not be reached. Try again.' } };
  }
}

export const reasonOf = (answer: CrmAnswer): string => (typeof answer.body['error'] === 'string' ? answer.body['error'] : 'That could not be done.');
