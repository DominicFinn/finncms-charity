/**
 * The visit alert job. Runs every minute and works entirely from Firestore,
 * so a restart loses nothing.
 *
 * When someone is past their finish time:
 *   1. text them a reminder
 *   2. after the grace period, text the first contact
 *   3. if they don't confirm in time, phone the second contact, up to three times
 *   4. phone both, then leave it marked as unanswered
 *
 * Each step is claimed in a transaction before anything is sent. If the job
 * dies part way through, the claim runs out and the step is done again, so a
 * crash can cause a repeated alert but not a missed one.
 */
import { normalisePhone, type OrgSettings, type VisitAlertKind, type VisitAlertPurpose } from "@ccm/shared";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import type { AlertProvider } from "../alerts/provider.js";
import { auditNow, SYSTEM_ACTOR } from "../core/audit.js";
import { getOrgSettings, type UserDoc } from "../core/context.js";
import { randomToken, sha256 } from "../core/crypto.js";
import { C, db, newId } from "../core/firebase.js";
import { alertStatusRef, checkRef, contactProblems, contactsFor, notifyMonitors, withResult, type AlertLink, type AlertRecord, type AlertStatusDoc, type CheckDoc } from "./store.js";

const MINUTE = 60_000;
/** How long one run has to finish a step before another may repeat it. */
export const LEASE_MS = 2 * MINUTE;
const CALL_INTERVAL_MIN = 5;
const FAILED_CALL_RETRY_MIN = 2;
const SECOND_CONTACT_CALLS = 3;
/** Reminder, text, calls to the second contact, then a call to both. */
export const LAST_STEP = 2 + SECOND_CONTACT_CALLS;
const CHECK_IN_REMINDER_MIN = 15;
/** Sessions that started longer ago than this get no reminder, for example after an outage. */
const CHECK_IN_REMINDER_LIMIT_MIN = 60;
const LINK_LIFE_MS = 24 * 60 * MINUTE;

export const appUrl = () => (process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");
export const confirmUrl = (token: string) => `${appUrl()}/api/visit-alerts/confirm?t=${token}`;
export const callbackUrl = (token: string) => `${appUrl()}/api/visit-alerts/provider?t=${token}`;

export const clock = (t: Timestamp) => t.toDate().toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
const plus = (t: Timestamp, minutes: number) => Timestamp.fromMillis(t.toMillis() + minutes * MINUTE);

interface Planned {
  alert: AlertRecord;
  token: string;
}

function plan(kind: VisitAlertKind, purpose: VisitAlertPurpose, toUid: string, now: Timestamp): Planned {
  return { alert: { id: newId(C.visitChecks), at: now, kind, purpose, toUid, result: "sending" }, token: randomToken(24) };
}

const linkRef = (token: string) => db.collection(C.visitAlertLinks).doc(sha256(token));

/** Who gets what at a step. */
export function alertsForStep(step: number, staffUid: string, contacts: string[]): { kind: VisitAlertKind; purpose: VisitAlertPurpose; toUid: string }[] {
  if (step === 0) return [{ kind: "sms", purpose: "check_out_reminder", toUid: staffUid }];
  const [first, second = first] = contacts;
  if (!first) return [];
  if (step === 1) return [{ kind: "sms", purpose: "escalation", toUid: first }];
  if (step < LAST_STEP) return [{ kind: "call", purpose: "escalation", toUid: second }];
  return [...new Set([first, second])].map((toUid) => ({ kind: "call", purpose: "escalation", toUid }));
}

/** Minutes from the end of a step to the next. `failed` means nothing in the step got through. */
export function minutesToNext(step: number, org: OrgSettings, failed: boolean): number {
  if (step === 0) return org.visitGraceMinutes;
  if (step === 1) return failed ? 0 : org.visitResponseMinutes;
  return failed ? FAILED_CALL_RETRY_MIN : CALL_INTERVAL_MIN;
}

async function loadUser(uid: string): Promise<UserDoc | undefined> {
  return (await db.collection(C.users).doc(uid).get()).data() as UserDoc | undefined;
}

async function send(provider: AlertProvider, p: Planned, text: string): Promise<boolean> {
  try {
    const user = await loadUser(p.alert.toUid);
    const to = user?.active ? normalisePhone(user.mobile) : undefined;
    if (!to) throw new Error("No usable mobile number");
    if (p.alert.kind === "sms") await provider.sendSms({ to, body: text, statusUrl: callbackUrl(p.token) });
    else await provider.placeCall({ to, script: text, callbackUrl: callbackUrl(p.token) });
    return true;
  } catch (err) {
    logger.error("Visit alert not sent", { alertId: p.alert.id, toUid: p.alert.toUid, kind: p.alert.kind, err: err instanceof Error ? err.message : "unknown" });
    return false;
  }
}

async function wording(check: CheckDoc, org: OrgSettings, p: Planned): Promise<string> {
  const staff = await loadUser(check.staffUid);
  const name = staff?.displayName ?? "A member of staff";
  const due = check.dueAt ? clock(check.dueAt) : "";
  const visit = `${appUrl()}/visits/${check.sessionId}`;
  // No client details in any of these: they show on lock screens and go to voicemail.
  switch (p.alert.purpose) {
    case "check_in_reminder":
      return `${org.name}: your visit has started but you haven't checked in. Check in here: ${visit}`;
    case "check_out_reminder":
      return `${org.name}: your visit was due to finish at ${due}. Check out or add more time here: ${visit} If you don't, we'll alert your contact in ${org.visitGraceMinutes} minutes.`;
    case "stand_down": {
      if (check.status === "open") return `${org.name}: ${name} has been in touch and their visit now finishes at ${due}. Nothing more to do.`;
      if (check.closedBy === check.staffUid) return `${org.name}: ${name} has checked out. Nothing more to do.`;
      const by = check.closedBy ? (await loadUser(check.closedBy))?.displayName : undefined;
      return `${org.name}: the alert about ${name} has been closed${by ? ` by ${by}` : ""}. Nothing more to do.`;
    }
    case "escalation": {
      if (p.alert.kind === "call") {
        return `This is an automated safety call from ${org.name}. ${name} has not checked out of a visit that was due to finish at ${due}. Please check that they are safe. Sign in to see where the visit is. Press 1 to confirm that you are dealing with this.`;
      }
      const mobile = normalisePhone(staff?.mobile);
      return `${org.name} safety alert: ${name} hasn't checked out of a visit due to finish at ${due}.${mobile ? ` Call them on ${mobile}.` : ""} Confirm you're dealing with it: ${confirmUrl(p.token)}`;
    }
  }
}

/** Does whatever is due for one visit. */
export async function processCheck(sessionId: string, provider: AlertProvider, org: OrgSettings, now: Timestamp): Promise<void> {
  const ref = checkRef(sessionId);
  const leaseId = newId(C.visitChecks);

  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const check = snap.data() as CheckDoc | undefined;
    if (!check?.nextActionAt || check.nextActionAt.toMillis() > now.toMillis()) return null;

    const standingDown = check.standDown.length > 0;
    if (!standingDown && (check.status !== "open" || check.acknowledgedAt)) {
      tx.update(ref, { nextActionAt: null });
      return null;
    }
    if (!standingDown && check.step > LAST_STEP) {
      tx.update(ref, { nextActionAt: null, unanswered: true });
      return { check, planned: [], gaveUp: true, standingDown };
    }
    const planned = standingDown
      ? check.standDown.map((uid) => plan("sms", "stand_down", uid, now))
      : alertsForStep(check.step, check.staffUid, contactsFor(org, check.staffUid)).map((a) => plan(a.kind, a.purpose, a.toUid, now));
    const escalated = planned.filter((p) => p.alert.purpose === "escalation").map((p) => p.alert.toUid);
    tx.update(ref, {
      alerts: [...check.alerts, ...planned.map((p) => p.alert)],
      nextActionAt: Timestamp.fromMillis(now.toMillis() + LEASE_MS),
      leaseId,
      ...(escalated.length ? { escalatedTo: FieldValue.arrayUnion(...escalated) } : {}),
    });
    for (const p of planned) {
      const link: AlertLink = { uid: p.alert.toUid, alertId: p.alert.id, sessionId, expireAt: Timestamp.fromMillis(now.toMillis() + LINK_LIFE_MS) };
      tx.create(linkRef(p.token), link);
    }
    return { check, planned, gaveUp: false, standingDown };
  });
  if (!claimed) return;
  const { check, planned, standingDown } = claimed;

  if (claimed.gaveUp) {
    await auditNow(SYSTEM_ACTOR, { action: "update", entity: "visitCheck", entityId: sessionId, clientIds: [check.clientId], op: "visitAlerts.run", detail: "No contact confirmed" });
    await notifyMonitors("Nobody has confirmed they're dealing with a missed check-out. Please follow it up now.", sessionId, now);
    return;
  }

  const results = await Promise.all(planned.map(async (p) => ({ id: p.alert.id, ok: await send(provider, p, await wording(check, org, p)) })));

  await db.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data() as CheckDoc | undefined;
    if (!current) return;
    let alerts = current.alerts;
    for (const r of results) alerts = withResult(alerts, r.id, r.ok ? "sent" : "failed");
    const patch: Partial<CheckDoc> = { alerts };
    // If the lease has gone, they checked out, added time or were picked up by a contact while this was sending.
    if (current.leaseId === leaseId) {
      patch.leaseId = null;
      if (standingDown) {
        patch.standDown = [];
        patch.nextActionAt = current.status === "open" && !current.acknowledgedAt ? (current.dueAt ?? null) : null;
      } else {
        const mine = alerts.filter((a) => results.some((r) => r.id === a.id));
        patch.step = current.step + 1;
        patch.nextActionAt = plus(now, minutesToNext(current.step, org, mine.every((a) => a.result === "failed")));
      }
    }
    tx.update(ref, patch);
  });

  await auditNow(SYSTEM_ACTOR, {
    action: "update",
    entity: "visitCheck",
    entityId: sessionId,
    clientIds: [check.clientId],
    op: "visitAlerts.run",
    detail: planned.length
      ? planned.map((p, i) => `${p.alert.kind} ${p.alert.purpose} to ${p.alert.toUid}: ${results[i].ok ? "sent" : "failed"}`).join("; ")
      : "No contact available to alert",
  });
  if (!standingDown && check.step === 1) await notifyMonitors("Someone hasn't checked out of a visit.", sessionId, now);
}

/** Reminds staff whose visit has started with no check-in. Nobody else is told. */
async function remindToCheckIn(provider: AlertProvider, org: OrgSettings, now: Timestamp): Promise<void> {
  const locations = await db.collection(C.sessionLocations).where("requiresCheckIn", "==", true).get();
  const needed = new Set(locations.docs.map((d) => d.id));
  if (needed.size === 0) return;
  const started = await db
    .collection(C.sessions)
    .where("status", "==", "scheduled")
    .where("startsAt", ">=", plus(now, -CHECK_IN_REMINDER_LIMIT_MIN))
    .where("startsAt", "<=", plus(now, -CHECK_IN_REMINDER_MIN))
    .get();
  for (const s of started.docs) {
    if (!needed.has(s.get("locationId"))) continue;
    const startsAt = s.get("startsAt") as Timestamp;
    const p = plan("sms", "check_in_reminder", s.get("staffUid"), now);
    const ref = checkRef(s.id);
    const check = await db.runTransaction(async (tx) => {
      const existing = (await tx.get(ref)).data() as CheckDoc | undefined;
      if (existing && (existing.status !== "not_started" || existing.remindedFor?.isEqual(startsAt))) return null;
      const doc: CheckDoc = {
        sessionId: s.id,
        clientId: s.get("clientId"),
        staffUid: s.get("staffUid"),
        status: "not_started",
        alerts: [...(existing?.alerts ?? []), p.alert],
        step: 0,
        nextActionAt: null,
        leaseId: null,
        escalatedTo: [],
        standDown: [],
        remindedFor: startsAt,
      };
      tx.set(ref, doc);
      tx.create(linkRef(p.token), { uid: p.alert.toUid, alertId: p.alert.id, sessionId: s.id, expireAt: Timestamp.fromMillis(now.toMillis() + LINK_LIFE_MS) } satisfies AlertLink);
      return doc;
    });
    if (!check) continue;
    const ok = await send(provider, p, await wording(check, org, p));
    await db.runTransaction(async (tx) => {
      const current = (await tx.get(ref)).data() as CheckDoc;
      tx.update(ref, { alerts: withResult(current.alerts, p.alert.id, ok ? "sent" : "failed") });
    });
    await auditNow(SYSTEM_ACTOR, {
      action: "update",
      entity: "visitCheck",
      entityId: s.id,
      clientIds: [check.clientId],
      op: "visitAlerts.run",
      detail: `sms check_in_reminder to ${check.staffUid}: ${ok ? "sent" : "failed"}`,
    });
  }
}

/** Sends a requested test. It passes once the link has been followed and 1 pressed. */
async function runTest(provider: AlertProvider, org: OrgSettings, now: Timestamp): Promise<void> {
  const ref = alertStatusRef();
  const test = await db.runTransaction(async (tx) => {
    const t = ((await tx.get(ref)).data() as AlertStatusDoc | undefined)?.test;
    if (!t?.pending) return null;
    tx.update(ref, { "test.pending": false });
    return t;
  });
  if (!test) return;
  const sms = plan("sms", "escalation", test.uid, now);
  const call = plan("call", "escalation", test.uid, now);
  await Promise.all(
    [sms, call].map((p) =>
      linkRef(p.token).create({ uid: test.uid, alertId: p.alert.kind, testId: test.id, expireAt: Timestamp.fromMillis(now.toMillis() + LINK_LIFE_MS) } satisfies AlertLink),
    ),
  );
  const [smsOk, callOk] = await Promise.all([
    send(provider, sms, `${org.name}: this is a test of visit alerts. Confirm you got it: ${confirmUrl(sms.token)}`),
    send(provider, call, `This is a test of visit alerts from ${org.name}. Press 1 to confirm that you can hear this.`),
  ]);
  if (!smsOk || !callOk) {
    const what = !smsOk && !callOk ? "The text and the call" : smsOk ? "The call" : "The text";
    await ref.update({ "test.error": `${what} couldn't be sent. The functions log says why.` });
  } else if (provider.simulated) {
    await confirmTest(test.id, "sms", provider.id);
    await confirmTest(test.id, "call", provider.id);
  }
}

export async function confirmTest(testId: string, kind: VisitAlertKind, providerId: string): Promise<void> {
  const ref = alertStatusRef();
  await db.runTransaction(async (tx) => {
    const test = ((await tx.get(ref)).data() as AlertStatusDoc | undefined)?.test;
    if (test?.id !== testId) return;
    const after = { ...test, [kind === "sms" ? "smsConfirmed" : "callConfirmed"]: true };
    tx.update(ref, { test: after, ...(after.smsConfirmed && after.callConfirmed ? { passed: { provider: providerId, at: Timestamp.now() } } : {}) });
  });
}

export async function runVisitAlerts(provider: AlertProvider, now = Timestamp.now()): Promise<void> {
  const org = await getOrgSettings();
  const due = await db.collection(C.visitChecks).where("nextActionAt", "<=", now).orderBy("nextActionAt").limit(100).get();
  const attempt = (what: string, p: Promise<void>) =>
    p.then(
      () => true,
      (err) => {
        logger.error(`Visit alerts: ${what} failed`, err);
        return false;
      },
    );
  const ok = await Promise.all([
    ...due.docs.map((d) => attempt(`visit ${d.id}`, processCheck(d.id, provider, org, now))),
    attempt("test", runTest(provider, org, now)),
    ...(org.visitCheckInEnabled ? [attempt("check-in reminders", remindToCheckIn(provider, org, now))] : []),
  ]);
  const problems = [...provider.missingConfig(), ...(org.visitCheckInEnabled ? await contactProblems(org) : [])];
  if (ok.includes(false)) problems.push("The last run hit an error. The functions log says what.");
  // Written last, so the app can tell when the job has stopped working.
  await alertStatusRef().set({ lastRunAt: now, provider: provider.id, problems }, { merge: true });
}
