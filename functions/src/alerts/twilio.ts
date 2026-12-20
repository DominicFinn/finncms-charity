/**
 * Twilio, over its REST API. Needs:
 *   TWILIO_ACCOUNT_SID     in functions/.env.<project>
 *   TWILIO_FROM_NUMBER     in functions/.env.<project>, a number that can text and call
 *   ALERT_PROVIDER_SECRET  the account's auth token, in Secret Manager
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { AlertProvider, ProviderRequest } from "./provider.js";

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  from: string;
}

const xml = (s: string) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Reads the message, waits for a key, and says it all once more if nothing is pressed. */
export function callTwiml(script: string, callbackUrl: string): string {
  const gather = `<Gather numDigits="1" timeout="8" action="${xml(callbackUrl)}" method="POST"><Say language="en-GB">${xml(script)}</Say></Gather>`;
  return `<Response>${gather}${gather}<Say language="en-GB">No key was pressed. Goodbye.</Say></Response>`;
}

/** Twilio signs the URL followed by the POST fields sorted by name, each name directly followed by its value. */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

function validSignature(config: TwilioConfig, req: ProviderRequest): boolean {
  const given = req.headers["x-twilio-signature"];
  if (typeof given !== "string" || !config.authToken) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(twilioSignature(config.authToken, req.url, req.params));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function twilioProvider(config: () => TwilioConfig, send: typeof fetch = fetch): AlertProvider {
  async function post(resource: "Messages" | "Calls", fields: Record<string, string>) {
    const { accountSid, authToken } = config();
    const res = await send(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/${resource}.json`, {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}` },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { sid?: string; code?: number };
    // Twilio's error text can include the phone number, so only its code is kept.
    if (!res.ok) throw new Error(`Twilio refused the request (HTTP ${res.status}, code ${body.code ?? "unknown"})`);
    return { ref: body.sid ?? "" };
  }

  return {
    id: "twilio",
    missingConfig() {
      const c = config();
      const missing: string[] = [];
      if (!c.accountSid) missing.push("TWILIO_ACCOUNT_SID isn't set.");
      if (!c.from) missing.push("TWILIO_FROM_NUMBER isn't set.");
      if (!c.authToken) missing.push("ALERT_PROVIDER_SECRET isn't set to the Twilio auth token.");
      return missing;
    },
    sendSms: (m) => post("Messages", { To: m.to, From: config().from, Body: m.body, StatusCallback: m.statusUrl }),
    placeCall: (c) =>
      post("Calls", { To: c.to, From: config().from, Twiml: callTwiml(c.script, c.callbackUrl), StatusCallback: c.callbackUrl, Timeout: "30" }),
    parseCallback(req) {
      if (!validSignature(config(), req)) return null;
      const { Digits, MessageStatus, CallStatus } = req.params;
      if (Digits !== undefined) {
        const confirmed = Digits === "1";
        const said = confirmed ? "Thank you. Nobody else will be alerted. Goodbye." : "That wasn't 1, so this has not been confirmed. Goodbye.";
        return {
          event: confirmed ? "confirmed" : "ignored",
          reply: { contentType: "text/xml", body: `<Response><Say language="en-GB">${xml(said)}</Say></Response>` },
        };
      }
      if (MessageStatus === "delivered") return { event: "delivered" };
      if (MessageStatus === "failed" || MessageStatus === "undelivered") return { event: "failed" };
      if (CallStatus === "failed") return { event: "failed" };
      if (CallStatus === "busy" || CallStatus === "no-answer" || CallStatus === "canceled") return { event: "unanswered" };
      return { event: "ignored" };
    },
  };
}
