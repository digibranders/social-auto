/** The shapes of the actions of POST /api/whatsapp-crm. */
import type { CrmFile } from '../../lib/whatsapp-crm.js';
import type { WhatsAppConfig } from '../../lib/whatsapp.js';
import type { connectionsForChecks } from '../whatsapp-connectors.js';

export type Connections = Awaited<ReturnType<typeof connectionsForChecks>>;
/** An action that only changes the document. */
export type Change = (crm: CrmFile, body: Record<string, unknown>, now: number, connections: Connections) => { crm: CrmFile; extra?: Record<string, unknown> };
/** An action that talks to WhatsApp, for a client whose number can send. */
export type MetaAction = (brand: string, config: WhatsAppConfig, body: Record<string, unknown>, now: number) => Promise<Record<string, unknown>>;
