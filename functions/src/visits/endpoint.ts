/**
 * The public endpoint behind visit alerts, at /api/visit-alerts:
 *
 *   GET  confirm?t=   a page with a button, opened from the text to a contact
 *   POST confirm?t=   records that they're dealing with it
 *   POST provider?t=  delivery updates and keypresses from the alert provider
 *
 * The token is random, stored only as a hash, tied to one alert and lasts a
 * day. Opening the link does nothing by itself, because phones and message
 * scanners fetch links to preview them. No client details are shown.
 */
import { normalisePhone } from "@ccm/shared";
import { Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { ALERT_PROVIDER_SECRET, alertProvider } from "../alerts/index.js";
import type { AlertProvider, ProviderRequest } from "../alerts/provider.js";
import { sha256 } from "../core/crypto.js";
import { C, db, REGION } from "../core/firebase.js";
import { callbackUrl, clock, confirmTest } from "./escalate.js";
import { acknowledge, checkRef, withResult, type AlertLink, type CheckDoc } from "./store.js";

export interface EndpointRequest {
  method: string;
  path: string;
  token: string;
  headers: ProviderRequest["headers"];
  params: Record<string, string>;
  rawBody?: Buffer;
}

export interface EndpointResponse {
  status: number;
  contentType: string;
  body: string;
}

const esc = (s: string) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** `content` is HTML, so anything from the database must go through `esc`. */
function page(status: number, title: string, content: string): EndpointResponse {
  return {
    status,
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>body{font:18px/1.5 system-ui,sans-serif;max-width:32rem;margin:0 auto;padding:1.5rem;color:#111;background:#fff}h1{font-size:1.5rem;line-height:1.25}button{font:inherit;font-weight:600;width:100%;min-height:3.5rem;border:0;border-radius:.5rem;background:#14532d;color:#fff}a{color:#14532d}</style></head><body><h1>${esc(title)}</h1>${content}</body></html>`,
  };
}

const text = (status: number, body: string): EndpointResponse => ({ status, contentType: "text/plain; charset=utf-8", body });

async function findLink(token: string): Promise<AlertLink | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const link = (await db.collection(C.visitAlertLinks).doc(sha256(token)).get()).data() as AlertLink | undefined;
  return link && link.expireAt.toMillis() > Date.now() ? link : null;
}

async function userName(uid: string | null | undefined): Promise<string> {
  const name = uid ? ((await db.collection(C.users).doc(uid).get()).get("displayName") as string | undefined) : undefined;
  return name ?? "Someone";
}

const signInLink = (sessionId: string) => `<p><a href="/visits/${encodeURIComponent(sessionId)}">Sign in to see where the visit is</a>, and to close the alert once you know they're safe.</p>`;

async function confirmPage(method: string, link: AlertLink, provider: AlertProvider): Promise<EndpointResponse> {
  const button = (label: string) => `<form method="post"><button type="submit">${esc(label)}</button></form>`;
  if (link.testId) {
    if (method !== "POST") return page(200, "Test of visit alerts", button("I got this text"));
    await confirmTest(link.testId, "sms", provider.id);
    return page(200, "Thanks, the text works", "<p>You can close this page.</p>");
  }
  const sessionId = link.sessionId!;
  const alert = ((await checkRef(sessionId).get()).data() as CheckDoc | undefined)?.alerts?.find((a) => a.id === link.alertId);
  // Reminders and stand-down texts carry no confirm link.
  if (alert?.purpose !== "escalation") return page(404, "This link doesn't work any more", "<p>Sign in to see current visits.</p>");
  if (method === "POST") await acknowledge(sessionId, { uid: link.uid, channel: "ui" }, "Confirmed from the link in a text", link.alertId);

  const check = (await checkRef(sessionId).get()).data() as CheckDoc;
  const staff = (await db.collection(C.users).doc(check.staffUid).get()).data();
  const name = (staff?.displayName as string | undefined) ?? "A member of staff";
  if (check.status !== "open") return page(200, "Nothing more to do", `<p>${esc(name)}'s visit has been closed.</p>`);
  const mobile = normalisePhone(staff?.mobile);
  const callThem = mobile ? `<p><a href="tel:${esc(mobile)}">Call ${esc(name)} on ${esc(mobile)}</a></p>` : "";
  if (check.acknowledgedAt) {
    if (check.acknowledgedBy === link.uid) return page(200, "Thanks, you're dealing with this", `<p>Nobody else will be alerted.</p>${callThem}${signInLink(sessionId)}`);
    return page(200, "Someone is already dealing with this", `<p>${esc(await userName(check.acknowledgedBy))} has confirmed.</p>${signInLink(sessionId)}`);
  }
  const due = check.dueAt ? clock(check.dueAt) : "";
  return page(200, `${name} hasn't checked out`, `<p>Their visit was due to finish at ${esc(due)}. If you can't deal with this, leave it and the next contact will be phoned.</p>${callThem}${button("I'm dealing with this")}`);
}

async function providerCallback(req: EndpointRequest, link: AlertLink, provider: AlertProvider): Promise<EndpointResponse> {
  const parsed = provider.parseCallback({ url: callbackUrl(req.token), headers: req.headers, params: req.params, rawBody: req.rawBody });
  if (!parsed) return text(403, "Forbidden");
  const { event, reply } = parsed;
  if (link.testId) {
    if (event === "confirmed") await confirmTest(link.testId, "call", provider.id);
  } else if (event === "confirmed") {
    await acknowledge(link.sessionId!, { uid: link.uid, channel: "integration" }, "Confirmed by pressing 1 on a call", link.alertId);
  } else if (event !== "ignored") {
    const ref = checkRef(link.sessionId!);
    await db.runTransaction(async (tx) => {
      const check = (await tx.get(ref)).data() as CheckDoc | undefined;
      if (!check) return;
      const alert = check.alerts.find((a) => a.id === link.alertId);
      // A text to the first contact that never arrived goes straight to the phone call.
      const skipWait =
        event === "failed" && alert?.kind === "sms" && alert.purpose === "escalation" && check.status === "open" && !check.acknowledgedAt && !check.leaseId && check.step === 2;
      tx.update(ref, { alerts: withResult(check.alerts, link.alertId, event), ...(skipWait ? { nextActionAt: Timestamp.now() } : {}) });
    });
  }
  return reply ? { status: 200, contentType: reply.contentType, body: reply.body } : text(200, "");
}

export async function handleVisitAlerts(req: EndpointRequest, provider: AlertProvider): Promise<EndpointResponse> {
  const action = req.path.replace(/\/+$/, "").split("/").pop();
  if (action === "confirm") {
    if (req.method !== "GET" && req.method !== "POST") return text(405, "Method not allowed");
    const link = await findLink(req.token);
    if (!link) return page(404, "This link doesn't work any more", "<p>Sign in to see current visits.</p>");
    return confirmPage(req.method, link, provider);
  }
  if (action === "provider") {
    if (req.method !== "POST") return text(405, "Method not allowed");
    const link = await findLink(req.token);
    return link ? providerCallback(req, link, provider) : text(404, "Not found");
  }
  return text(404, "Not found");
}

export const visitAlerts = onRequest(
  { region: REGION, invoker: "public", maxInstances: 5, timeoutSeconds: 30, memory: "256MiB", secrets: [ALERT_PROVIDER_SECRET] },
  async (req, res) => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    try {
      const body = req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? (req.body as Record<string, unknown>) : {};
      const params = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)]));
      const out = await handleVisitAlerts(
        { method: req.method, path: req.path, token: String(req.query.t ?? ""), headers: req.headers, params, rawBody: req.rawBody },
        alertProvider(),
      );
      res.status(out.status).type(out.contentType).send(out.body);
    } catch (err) {
      logger.error("Visit alert endpoint failed", err);
      res.status(500).type("text/plain").send("Something went wrong. Please try again.");
    }
  },
);
