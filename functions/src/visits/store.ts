/** Records behind visit check-ins, shared by the operations, the alert job and the public endpoint. */
import { normalisePhone, type OrgSettings, type Permission, type Session, type VisitAlert, type VisitAlertResult, type VisitCheck, type VisitCheckStatus } from "@ccm/shared";
import { Timestamp, type DocumentSnapshot } from "firebase-admin/firestore";
import { prepareAudit, type Actor } from "../core/audit.js";
import { permissionsFor, type Ctx, type UserDoc } from "../core/context.js";
import { fail } from "../core/errors.js";
import { C, db, toIso } from "../core/firebase.js";

export interface AlertRecord extends Omit<VisitAlert, "at"> {
  at: Timestamp;
}

/** Checks a number and puts it in international format. Blank removes it. */
export function mobileFrom(value: string): string {
  if (!value) return "";
  const mobile = normalisePhone(value);
  if (!mobile) throw fail.invalid("Enter a full phone number, such as 07700 900000 or +44 7700 900000.");
  return mobile;
}

/** One per session, under the session's id. */
export interface CheckDoc {
  sessionId: string;
  clientId: string;
  staffUid: string;
  status: VisitCheckStatus;
  checkedInAt?: Timestamp;
  dueAt?: Timestamp;
  closedAt?: Timestamp;
  closedBy?: string;
  closedNote?: string;
  acknowledgedAt?: Timestamp | null;
  acknowledgedBy?: string | null;
  unanswered?: boolean;
  alerts: AlertRecord[];
  /** How many escalation steps are finished. */
  step: number;
  /** When the alert job should next look at this. Null when there's nothing to do. */
  nextActionAt: Timestamp | null;
  /** Set while one run of the job is sending, so a slow run can't overwrite a newer state. */
  leaseId: string | null;
  /** Contacts who have been alerted and not yet stood down. */
  escalatedTo: string[];
  /** Contacts waiting to be told there's nothing more to do. */
  standDown: string[];
  /** The start time a missed check-in reminder was sent for. */
  remindedFor?: Timestamp;
}

/** What a link or callback token points at. Stored under the token's hash. */
export interface AlertLink {
  uid: string;
  alertId: string;
  /** Missing for a test alert. */
  sessionId?: string;
  testId?: string;
  expireAt: Timestamp;
}

export const checkRef = (sessionId: string) => db.collection(C.visitChecks).doc(sessionId);
/** State of the alert job and the last test. */
export const alertStatusRef = () => db.collection(C.config).doc("visitAlerts");

export interface AlertStatusDoc {
  lastRunAt?: Timestamp;
  provider?: string;
  problems?: string[];
  test?: { id: string; uid: string; requestedAt: Timestamp; pending: boolean; smsConfirmed: boolean; callConfirmed: boolean; error?: string };
  passed?: { provider: string; at: Timestamp };
}

const RANK: Record<VisitAlertResult, number> = { sending: 0, sent: 1, delivered: 2, unanswered: 3, failed: 3, confirmed: 4 };

/** Updates can arrive out of order, so a result never goes backwards. */
export function withResult(alerts: AlertRecord[], alertId: string, result: VisitAlertResult): AlertRecord[] {
  return alerts.map((a) => (a.id === alertId && RANK[result] > RANK[a.result] ? { ...a, result } : a));
}

export function checkOut(ctx: Ctx, d: CheckDoc): VisitCheck {
  const full = d.staffUid === ctx.uid || ctx.can("visits.monitor");
  return {
    sessionId: d.sessionId,
    clientId: d.clientId,
    staffUid: d.staffUid,
    status: d.status,
    checkedInAt: toIso(d.checkedInAt),
    dueAt: toIso(d.dueAt),
    closedAt: toIso(d.closedAt),
    closedBy: d.closedBy,
    closedNote: full ? d.closedNote : undefined,
    acknowledgedAt: toIso(d.acknowledgedAt),
    acknowledgedBy: d.acknowledgedBy ?? undefined,
    unanswered: d.unanswered,
    alerts: full
      ? (d.alerts ?? []).map((a) => ({ id: a.id, at: a.at.toDate().toISOString(), kind: a.kind, purpose: a.purpose, toUid: a.toUid, result: a.result }))
      : undefined,
  };
}

/** Adds each session's check-in, where it has one. */
export async function withChecks<T extends Session>(ctx: Ctx, sessions: T[]): Promise<T[]> {
  if (sessions.length === 0) return sessions;
  const snaps = await db.getAll(...sessions.map((s) => checkRef(s.id)));
  const checks = new Map(snaps.filter((s) => s.exists).map((s) => [s.id, checkOut(ctx, s.data() as CheckDoc)]));
  return sessions.map((s) => (checks.has(s.id) ? { ...s, check: checks.get(s.id) } : s));
}

/** Who to alert about this person, in order. Someone can't be the contact for their own visit. */
export function contactsFor(org: OrgSettings, staffUid: string): string[] {
  return [...new Set([org.visitFirstContactUid, org.visitSecondContactUid])].filter((uid) => uid && uid !== staffUid);
}

const CONTACT_PERMISSIONS: Permission[] = ["visits.monitor", "clients.view"];

/** Why this person can't be a contact, or null if they can. */
export async function contactProblem(uid: string): Promise<string | null> {
  const snap = await db.collection(C.users).doc(uid).get();
  const user = snap.data() as UserDoc | undefined;
  if (!user || !user.active || user.invited) return "A visit contact no longer has an active account.";
  if (!normalisePhone(user.mobile)) return `${user.displayName} has no mobile number.`;
  const perms = await permissionsFor(user.roleIds ?? []);
  if (!CONTACT_PERMISSIONS.every((p) => perms.has(p))) return `${user.displayName} needs a role that can view clients and follow up visits.`;
  return null;
}

export async function contactProblems(org: OrgSettings): Promise<string[]> {
  const uids = [org.visitFirstContactUid, org.visitSecondContactUid];
  if (uids.some((u) => !u)) return ["Choose both contacts."];
  if (uids[0] === uids[1]) return ["The two contacts must be different people."];
  return (await Promise.all(uids.map(contactProblem))).filter((p): p is string => !!p);
}

/** Stops a change that would leave the organisation without a working contact. */
export function assertNotVisitContact(org: OrgSettings, uid: string) {
  if (org.visitCheckInEnabled && [org.visitFirstContactUid, org.visitSecondContactUid].includes(uid)) {
    throw fail.precondition("This person is a contact for visit check-ins. Choose someone else in Admin, Visit check-ins first.");
  }
}

/** In-app notification for everyone who follows up visits. */
export async function notifyMonitors(message: string, sessionId: string, now: Timestamp) {
  const users = await db.collection(C.users).where("active", "==", true).get();
  const batch = db.batch();
  let n = 0;
  for (const u of users.docs) {
    if (u.get("invited") === true || !(await permissionsFor(u.get("roleIds") ?? [])).has("visits.monitor")) continue;
    batch.create(db.collection(C.notifications).doc(), { userUid: u.id, kind: "visit_overdue", message, link: `/visits/${sessionId}`, createdAt: now });
    if (++n >= 100) break;
  }
  if (n) await batch.commit();
}

export async function loadCheck(sessionId: string): Promise<DocumentSnapshot> {
  const snap = await checkRef(sessionId).get();
  if (!snap.exists) throw fail.notFound("Visit check-in");
  return snap;
}

/** Records that someone is dealing with a missed check-out. The first person to confirm is kept. */
export async function acknowledge(sessionId: string, actor: Actor, detail: string, alertId?: string): Promise<CheckDoc> {
  const ref = checkRef(sessionId);
  const clientId = (await loadCheck(sessionId)).get("clientId") as string;
  const audit = await prepareAudit(actor, { action: "update", entity: "visitCheck", entityId: sessionId, clientIds: [clientId], op: "visitChecks.acknowledge", detail });
  return db.runTransaction(async (tx) => {
    const check = (await tx.get(ref)).data() as CheckDoc;
    const alerts = alertId ? withResult(check.alerts, alertId, "confirmed") : check.alerts;
    if (check.status !== "open" || check.acknowledgedAt) {
      if (alertId) tx.update(ref, { alerts });
      return { ...check, alerts };
    }
    const patch = { alerts, acknowledgedAt: Timestamp.now(), acknowledgedBy: actor.uid, nextActionAt: null, leaseId: null, unanswered: false };
    tx.update(ref, patch);
    audit(tx);
    return { ...check, ...patch };
  });
}
