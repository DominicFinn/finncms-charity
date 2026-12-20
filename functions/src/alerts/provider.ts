/**
 * What the system needs from a company that sends texts and makes phone
 * calls. Deciding who to alert and when happens elsewhere, so a provider only
 * sends, calls and translates callbacks. See docs/visit-check-ins.md for how
 * to add one.
 */

export interface SmsMessage {
  /** International format, such as +447700900000. */
  to: string;
  body: string;
  /** Where the provider should post delivery updates. Unique to this message. */
  statusUrl: string;
}

export interface VoiceCall {
  to: string;
  /** Read out to whoever answers. It asks them to press 1. */
  script: string;
  /** Where the provider should post keypresses and how the call ended. Unique to this call. */
  callbackUrl: string;
}

export interface ProviderRequest {
  /** The exact statusUrl or callbackUrl the provider was given. */
  url: string;
  headers: Record<string, string | string[] | undefined>;
  /** Form or JSON body fields. */
  params: Record<string, string>;
  rawBody?: Buffer;
}

/**
 * - `delivered` / `failed`: what happened to a text, or a call that couldn't be placed
 * - `confirmed`: the person pressed 1
 * - `unanswered`: the call ended without being picked up
 * - `ignored`: genuine, but nothing to act on
 */
export type ProviderEvent = "delivered" | "failed" | "confirmed" | "unanswered" | "ignored";

export interface ProviderCallback {
  event: ProviderEvent;
  /** What to send back, if the provider expects instructions in the response. */
  reply?: { contentType: string; body: string };
}

export interface AlertProvider {
  id: string;
  /** Pretends to send. Only allowed in the emulator. */
  simulated?: boolean;
  /** Settings still needed, in words an administrator can act on. Empty when ready. */
  missingConfig(): string[];
  /** Throws if the provider refuses the message. Errors must not contain the phone number. */
  sendSms(message: SmsMessage): Promise<{ ref: string }>;
  placeCall(call: VoiceCall): Promise<{ ref: string }>;
  /** Returns null unless the request is proved to come from the provider, normally by its signature. */
  parseCallback(req: ProviderRequest): ProviderCallback | null;
}
