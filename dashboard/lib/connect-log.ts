import type { Outcome, Platform } from './connect-result.js';

/** Why a connect attempt did not finish, in words short enough for one log line. */
export type ConnectReason =
  | 'not-configured'
  | 'no-cookie'
  | 'no-code'
  | 'state-mismatch'
  | 'meta-error'
  | 'publisher-refused'
  | 'publisher-failed'
  | 'exception';

/**
 * The only things a connect log line can carry. A one-time code, the state, a token or a secret has no field here,
 * so none of them can slip into the log by accident.
 */
export interface ConnectLogFields {
  platform: Platform;
  step: 'start' | 'callback';
  /** Instagram: which login the link used. */
  mode?: 'instagram' | 'facebook';
  /** Start: made by a product's invite link, or by a signed-in team member. */
  via?: 'invite' | 'team';
  brand?: string;
  result?: Outcome;
  reason?: ConnectReason;
  /** What the publisher answered. */
  status?: number;
  /** The error Meta or LinkedIn put on the way back (its `error` and `error_reason`, nothing else). */
  providerError?: string;
}

const ORDER: readonly (keyof ConnectLogFields)[] = ['platform', 'step', 'mode', 'via', 'brand', 'result', 'reason', 'status', 'providerError'];
const MAX_VALUE = 80;

/** One word per value: no spaces, quotes or line breaks, so a line stays one line and cannot be forged. */
const tidy = (value: string | number): string => String(value).replace(/[^\w.@:/-]+/g, '_').slice(0, MAX_VALUE);

/** The log line for one step of a connect attempt, `connect platform=instagram step=callback result=failed ...`. */
export const connectLine = (fields: ConnectLogFields): string =>
  ['connect', ...ORDER.flatMap((key) => (fields[key] === undefined ? [] : [`${key}=${tidy(fields[key])}`]))].join(' ');

/**
 * Writes one line per step of a connect attempt to the server log. It exists so a failure can be traced afterwards:
 * a `start` with no `callback` after it means the person never came back from the provider, which is a failure on
 * the provider's side, not ours.
 */
export function connectLog(fields: ConnectLogFields, write: (line: string) => void = console.log): void {
  write(connectLine(fields));
}
