/** Picks the alert provider named in ALERT_PROVIDER. Add your own to PROVIDERS. */
import { defineSecret } from "firebase-functions/params";
import { isEmulator } from "../core/firebase.js";
import { logProvider } from "./log.js";
import type { AlertProvider } from "./provider.js";
import { twilioProvider } from "./twilio.js";

/** The provider's password or token. Named neutrally, so changing provider doesn't change the deployment. */
export const ALERT_PROVIDER_SECRET = defineSecret("ALERT_PROVIDER_SECRET");

/** Setup stores this so the functions deploy before a provider is chosen. */
const PLACEHOLDER = "not-configured";

function secret(): string {
  const v = (process.env.ALERT_PROVIDER_SECRET ?? "").trim();
  return v === PLACEHOLDER ? "" : v;
}

const env = (name: string) => (process.env[name] ?? "").trim();

const PROVIDERS: AlertProvider[] = [
  twilioProvider(() => ({ accountSid: env("TWILIO_ACCOUNT_SID"), authToken: secret(), from: env("TWILIO_FROM_NUMBER") })),
  logProvider,
];

/** Stands in when nothing usable is configured, so a failure is recorded rather than passing silently. */
function unavailable(id: string, problem: string): AlertProvider {
  const refuse = async (): Promise<never> => {
    throw new Error(problem);
  };
  return { id, missingConfig: () => [problem], sendSms: refuse, placeCall: refuse, parseCallback: () => null };
}

export function alertProvider(): AlertProvider {
  const id = env("ALERT_PROVIDER") || (isEmulator() ? "log" : "");
  if (!id) return unavailable("none", "ALERT_PROVIDER isn't set.");
  const found = PROVIDERS.find((p) => p.id === id);
  if (!found) return unavailable(id, `ALERT_PROVIDER is "${id}", which isn't a known provider.`);
  if (found.simulated && !isEmulator()) return unavailable(id, `The "${id}" provider doesn't send anything, so it only works in local development.`);
  return found;
}
