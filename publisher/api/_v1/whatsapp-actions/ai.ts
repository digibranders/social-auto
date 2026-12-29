/** What each AI action of /api/v1/whatsapp may carry. They are done in lib/whatsapp-ai-run.ts, for the workspace of the call. */
import { AiError } from '../../../lib/whatsapp-ai.js';
import { discardAiDraft, saveAiSettings, sendAiDraft, tryAi } from '../../../lib/whatsapp-ai-run.js';
import type { DomainActions } from './types.js';

export const AI: DomainActions = {
  fields: {
    setAi: ['mode', 'knowledge', 'rules', 'bookingLink'],
    tryAi: ['conversation'],
    sendAiDraft: ['contact', 'id', 'text'],
    discardAiDraft: ['contact', 'id'],
  },
  sends: ['sendAiDraft'],
};

export const isAiAction = (action: string): boolean => Object.hasOwn(AI.fields, action);

/** Does one of them and answers what the caller may read. */
export async function runAiAction(action: string, brand: string, body: Record<string, unknown>, now: number): Promise<Record<string, unknown>> {
  switch (action) {
    case 'setAi':
      return { settings: await saveAiSettings(brand, body) };
    case 'tryAi':
      return { answer: await tryAi(brand, body['conversation'], now) };
    case 'sendAiDraft':
      await sendAiDraft(brand, body, now);
      return {};
    case 'discardAiDraft':
      await discardAiDraft(brand, body);
      return {};
    default:
      throw new AiError('action is not known');
  }
}
