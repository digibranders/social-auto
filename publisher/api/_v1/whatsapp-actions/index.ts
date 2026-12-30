/** The allow-list of POST /api/v1/whatsapp, put together from the domains. Anything that is not listed is refused. */
import { mergeActions } from '../../../lib/merge-actions.js';
import { AI } from './ai.js';
import { CHAT } from './chat.js';
import { CAMPAIGNS } from './campaigns.js';
import { CONNECTORS } from './connectors.js';
import { CONTACTS } from './contacts.js';
import { DEVELOPERS } from './developers.js';
import { EVENTS } from './events.js';
import { FLOWS } from './flows.js';
import { LINKS } from './links.js';
import { SEQUENCES } from './sequences.js';
import { STAFF } from './staff.js';
import { STORE } from './store.js';
import { TEMPLATES } from './templates.js';
import type { DomainActions } from './types.js';

export { CHAT_ACTIONS, REPLY_ACTIONS } from './chat.js';

const DOMAINS: readonly DomainActions[] = [CONTACTS, TEMPLATES, CAMPAIGNS, SEQUENCES, FLOWS, LINKS, EVENTS, CONNECTORS, DEVELOPERS, CHAT, AI, STORE, STAFF];

export const FIELDS = mergeActions<readonly string[]>(...DOMAINS.map((d) => d.fields));

const ALWAYS: ReadonlySet<string> = new Set(DOMAINS.flatMap((d) => d.sends ?? []));
const WHEN_ENABLED: ReadonlySet<string> = new Set(DOMAINS.flatMap((d) => d.sendsWhenEnabled ?? []));

/** Actions that start a message to a customer's customer, directly or by switching something on that will. They wait for the publishing switch, like the team's dashboard. */
export const sends = (action: string, body: Record<string, unknown>): boolean => ALWAYS.has(action) || (WHEN_ENABLED.has(action) && body['enabled'] === true);
