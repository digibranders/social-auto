/** One domain's part of the allow-list of POST /api/v1/whatsapp. */
export interface DomainActions {
  /** What each action may carry; anything else is dropped. */
  readonly fields: Readonly<Record<string, readonly string[]>>;
  /** Actions that start a message to a customer's customer. */
  readonly sends?: readonly string[];
  /** Actions that start messages only when they switch something on (`enabled: true`). */
  readonly sendsWhenEnabled?: readonly string[];
}
