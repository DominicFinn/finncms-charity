import { normalisePhone, type Session, type VisitDetail } from "@ccm/shared";
import { Timestamp, type DocumentSnapshot } from "firebase-admin/firestore";
import { auditNow, prepareAudit } from "../core/audit.js";
import type { Ctx, UserDoc } from "../core/context.js";
import type { HandlerGroup } from "../core/dispatch.js";
import { fail } from "../core/errors.js";
import { C, db, docOut, fromIso, isEmulator, newId, toIso } from "../core/firebase.js";
import { alertProvider } from "../alerts/index.js";
import { runVisitAlerts } from "../visits/escalate.js";
import { acknowledge, alertStatusRef, assertNotVisitContact, checkOut, checkRef, loadCheck, mobileFrom, type AlertStatusDoc, type CheckDoc } from "../visits/store.js";
import { userOut } from "./admin.js";
import { clientNames, type ClientDoc } from "./common.js";

const MINUTE = 60_000;
const MAX_VISIT_MS = 12 * 60 * MINUTE;
/** The job runs every minute. Longer than this without a run means something is wrong. */
const STALE_MS = 5 * MINUTE;

async function details(ctx: Ctx, sessions: DocumentSnapshot[], checks: Map<string, CheckDoc>): Promise<VisitDetail[]> {
  const names = await clientNames(ctx, sessions.map((s) => s.get("clientId")));
  return Promise.all(
    sessions.map(async (s) => {
      const [client, staff] = await Promise.all([
        db.collection(C.clients).doc(s.get("clientId")).get(),
        db.collection(C.users).doc(s.get("staffUid")).get(),
      ]);
      const c = client.data() as ClientDoc | undefined;
      const check = checks.get(s.id);
      const mayCall = ctx.can("visits.monitor") || s.get("staffUid") === ctx.uid;
      return {
        session: docOut<Session>(s),
        clientName: names.get(s.get("clientId")) ?? "Unknown client",
        address: [...((c?.addressLines as string[] | undefined) ?? []), c?.town, c?.postcode].filter((l): l is string => !!l),
        staffName: (staff.get("displayName") as string | undefined) ?? "Unknown user",
        staffMobile: mayCall ? normalisePhone(staff.get("mobile")) : undefined,
        check: check && checkOut(ctx, check),
      };
    }),
  );
}

/**
 * Changes the caller's own open visit. Client restrictions are deliberately
 * not checked: someone must be able to check out whatever has happened to
 * the client's record in the meantime.
 */
async function changeOwn(ctx: Ctx, sessionId: string, op: "visitChecks.extend" | "visitChecks.checkOut", change: (check: CheckDoc, now: Timestamp) => Partial<CheckDoc>) {
  const clientId = (await loadCheck(sessionId)).get("clientId") as string;
  ctx.touched.add(clientId);
  const audit = await prepareAudit(ctx, { action: "update", entity: "visitCheck", entityId: sessionId, clientIds: [clientId], op });
  return db.runTransaction(async (tx) => {
    const check = (await tx.get(checkRef(sessionId))).data() as CheckDoc;
    if (check.staffUid !== ctx.uid) throw fail.denied("This is someone else's visit.");
    if (check.status === "not_started") throw fail.precondition("You haven't checked in to this visit.");
    if (check.status === "closed") {
      // Pressing check out twice is fine.
      if (op === "visitChecks.checkOut") return check;
      throw fail.precondition("This visit has finished. Check in again if you're still there.");
    }
    const patch = change(check, Timestamp.now());
    tx.update(checkRef(sessionId), patch);
    audit(tx);
    return { ...check, ...patch };
  });
}

export const visitHandlers: HandlerGroup = {
  async "visitChecks.list"(_input, ctx) {
    if (!ctx.can("clients.view")) throw fail.denied();
    const open = await db.collection(C.visitChecks).where("status", "==", "open").orderBy("dueAt").limit(100).get();
    if (open.empty) return [];
    const checks = new Map(open.docs.map((d) => [d.id, d.data() as CheckDoc]));
    const sessions = await db.getAll(...open.docs.map((d) => db.collection(C.sessions).doc(d.id)));
    return details(ctx, sessions.filter((s) => s.exists), checks);
  },

  async "visitChecks.get"(input, ctx) {
    const [session, check] = await db.getAll(db.collection(C.sessions).doc(input.sessionId), checkRef(input.sessionId));
    if (!session.exists) throw fail.notFound("Visit");
    const [detail] = await details(ctx, [session], new Map(check.exists ? [[check.id, check.data() as CheckDoc]] : []));
    return detail;
  },

  async "visitChecks.checkIn"(input, ctx) {
    if (!ctx.org.visitCheckInEnabled) throw fail.precondition("Visit check-ins aren't switched on.");
    const session = await db.collection(C.sessions).doc(input.sessionId).get();
    if (!session.exists) throw fail.notFound("Visit");
    if (session.get("staffUid") !== ctx.uid) throw fail.denied("This is someone else's visit.");
    if (session.get("status") !== "scheduled") throw fail.precondition("Only a scheduled visit can be checked in to.");
    const now = Timestamp.now();
    if (Math.abs((session.get("startsAt") as Timestamp).toMillis() - now.toMillis()) > 24 * 60 * MINUTE) {
      throw fail.precondition("This visit isn't today. Check the date on the session.");
    }
    const dueAt = fromIso(input.dueAt) ?? Timestamp.fromMillis(now.toMillis() + (session.get("durationMinutes") as number) * MINUTE);
    const length = dueAt.toMillis() - now.toMillis();
    if (length <= 0) throw fail.invalid("The finish time has already passed.");
    if (length > MAX_VISIT_MS) throw fail.invalid("A visit can be 12 hours at most.");

    const clientId = session.get("clientId") as string;
    ctx.touched.add(clientId);
    const ref = checkRef(input.sessionId);
    const audit = await prepareAudit(ctx, {
      action: "update",
      entity: "visitCheck",
      entityId: input.sessionId,
      clientIds: [clientId],
      op: "visitChecks.checkIn",
      after: { dueAt: toIso(dueAt) },
    });
    const check = await db.runTransaction(async (tx) => {
      const mine = await tx.get(db.collection(C.visitChecks).where("staffUid", "==", ctx.uid).where("status", "==", "open"));
      const already = mine.docs.find((d) => d.id === input.sessionId);
      if (already) return already.data() as CheckDoc;
      if (!mine.empty) throw fail.precondition("You're still checked in to another visit. Check out of that one first.");
      const existing = (await tx.get(ref)).data() as CheckDoc | undefined;
      const doc: CheckDoc = {
        sessionId: input.sessionId,
        clientId,
        staffUid: ctx.uid,
        status: "open",
        checkedInAt: now,
        dueAt,
        alerts: existing?.alerts ?? [],
        step: 0,
        nextActionAt: dueAt,
        leaseId: null,
        escalatedTo: [],
        standDown: [],
      };
      tx.set(ref, doc);
      audit(tx);
      return doc;
    });
    return checkOut(ctx, check);
  },

  async "visitChecks.extend"(input, ctx) {
    const check = await changeOwn(ctx, input.sessionId, "visitChecks.extend", (c, now) => {
      const dueAt = Timestamp.fromMillis(Math.max(now.toMillis(), c.dueAt!.toMillis()) + input.minutes * MINUTE);
      if (dueAt.toMillis() - now.toMillis() > MAX_VISIT_MS) throw fail.invalid("A visit can be 12 hours at most.");
      return {
        dueAt,
        step: 0,
        leaseId: null,
        unanswered: false,
        acknowledgedAt: null,
        acknowledgedBy: null,
        escalatedTo: [],
        standDown: c.escalatedTo,
        // Anyone already alerted is told first. The job then waits for the new finish time.
        nextActionAt: c.escalatedTo.length ? now : dueAt,
      };
    });
    return checkOut(ctx, check);
  },

  async "visitChecks.checkOut"(input, ctx) {
    const check = await changeOwn(ctx, input.sessionId, "visitChecks.checkOut", (c, now) => ({
      status: "closed",
      closedAt: now,
      closedBy: ctx.uid,
      leaseId: null,
      escalatedTo: [],
      standDown: c.escalatedTo,
      nextActionAt: c.escalatedTo.length ? now : null,
    }));
    return checkOut(ctx, check);
  },

  async "visitChecks.acknowledge"(input, ctx) {
    const before = (await loadCheck(input.sessionId)).data() as CheckDoc;
    ctx.touched.add(before.clientId);
    if (before.staffUid === ctx.uid) throw fail.precondition("This is your own visit. Check out or add more time instead.");
    if (before.status !== "open" || before.dueAt!.toMillis() > Date.now()) throw fail.precondition("This visit isn't overdue.");
    return checkOut(ctx, await acknowledge(input.sessionId, ctx, "Confirmed in the app"));
  },

  async "visitChecks.close"(input, ctx) {
    const clientId = (await loadCheck(input.sessionId)).get("clientId") as string;
    ctx.touched.add(clientId);
    const audit = await prepareAudit(ctx, {
      action: "update",
      entity: "visitCheck",
      entityId: input.sessionId,
      clientIds: [clientId],
      op: "visitChecks.close",
      after: { closedNote: input.note },
    });
    const check = await db.runTransaction(async (tx) => {
      const ref = checkRef(input.sessionId);
      const c = (await tx.get(ref)).data() as CheckDoc;
      if (c.status !== "open") throw fail.precondition("This visit isn't open.");
      if (c.staffUid === ctx.uid) throw fail.precondition("This is your own visit. Check out instead.");
      const now = Timestamp.now();
      const standDown = c.escalatedTo.filter((uid) => uid !== ctx.uid);
      const patch: Partial<CheckDoc> = {
        status: "closed",
        closedAt: now,
        closedBy: ctx.uid,
        closedNote: input.note,
        leaseId: null,
        escalatedTo: [],
        standDown,
        nextActionAt: standDown.length ? now : null,
      };
      tx.update(ref, patch);
      audit(tx);
      return { ...c, ...patch };
    });
    return checkOut(ctx, check);
  },

  async "visitAlerts.status"(_input, ctx) {
    const s = ((await alertStatusRef().get()).data() ?? {}) as AlertStatusDoc;
    const base = {
      enabled: ctx.org.visitCheckInEnabled,
      running: !!s.lastRunAt && Date.now() - s.lastRunAt.toMillis() < STALE_MS,
      lastRunAt: toIso(s.lastRunAt),
    };
    if (!ctx.can("config.manage")) return base;
    return {
      ...base,
      provider: s.provider,
      problems: s.problems,
      test: s.test && { requestedAt: s.test.requestedAt.toDate().toISOString(), smsConfirmed: s.test.smsConfirmed, callConfirmed: s.test.callConfirmed, error: s.test.error },
      tested: !!s.passed && s.passed.provider === s.provider,
    };
  },

  async "visitAlerts.test"(_input, ctx) {
    if (!normalisePhone(ctx.user.mobile)) throw fail.precondition("Add your mobile number on your Account page first.");
    const test: AlertStatusDoc["test"] = { id: newId(C.config), uid: ctx.uid, requestedAt: Timestamp.now(), pending: true, smsConfirmed: false, callConfirmed: false };
    // mergeFields replaces the whole of `test`, so an old error doesn't linger.
    await alertStatusRef().set({ test }, { mergeFields: ["test"] });
    await auditNow(ctx, { action: "update", entity: "orgSettings", entityId: "visitAlerts", op: "visitAlerts.test", detail: "Test alert requested" });
    // The alert job picks this up. The emulator doesn't run scheduled jobs, so do it here.
    if (isEmulator()) await runVisitAlerts(alertProvider());
    return { ok: true };
  },

  async "me.setMobile"(input, ctx) {
    const mobile = mobileFrom(input.mobile);
    if (!mobile) assertNotVisitContact(ctx.org, ctx.uid);
    await db.collection(C.users).doc(ctx.uid).update({ mobile });
    await auditNow(ctx, { action: "update", entity: "user", entityId: ctx.uid, op: "me.setMobile", detail: mobile ? "Mobile number set" : "Mobile number removed" });
    const user: UserDoc = { ...ctx.user, mobile };
    return userOut(ctx.uid, user);
  },
};
