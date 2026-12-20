import { DEFAULT_ORG_SETTINGS, type VisitAlertKind } from "@ccm/shared";
import { Timestamp } from "firebase-admin/firestore";
import { beforeEach, describe, expect, it } from "vitest";
import type { AlertProvider } from "../src/alerts/provider.js";
import type { Ctx } from "../src/core/context.js";
import { C, db } from "../src/core/firebase.js";
import { handleVisitAlerts } from "../src/visits/endpoint.js";
import { LEASE_MS, runVisitAlerts } from "../src/visits/escalate.js";
import { checkRef, type CheckDoc } from "../src/visits/store.js";
import { auditFor, call, clearFirestore, NEW_CLIENT, seedBasics, userWith } from "./helpers.js";

const MIN = 60_000;
const MOBILE = { staff: "+447700900001", first: "+447700900002", second: "+447700900003" };

interface Sent {
  kind: VisitAlertKind;
  to: string;
  text: string;
  url: string;
}

/** Records what would be sent. `fail` makes matching sends throw. */
function fakeProvider() {
  const sent: Sent[] = [];
  const state = { fail: null as VisitAlertKind | null, during: null as (() => Promise<unknown>) | null };
  const take = async (s: Sent) => {
    await state.during?.();
    if (state.fail === s.kind) throw new Error("Refused");
    sent.push(s);
    return { ref: "x" };
  };
  const provider: AlertProvider = {
    id: "fake",
    missingConfig: () => [],
    sendSms: (m) => take({ kind: "sms", to: m.to, text: m.body, url: m.statusUrl }),
    placeCall: (c) => take({ kind: "call", to: c.to, text: c.script, url: c.callbackUrl }),
    parseCallback: (r) => (r.headers.signed === "yes" ? { event: r.params.event as never } : null),
  };
  return { provider, sent, state };
}

const tokenIn = (s: string) => /[?&]t=([A-Za-z0-9_-]+)/.exec(s)![1];
const req = (method: string, path: string, token: string, params: Record<string, string> = {}, signed = true) => ({
  method,
  path: `/api/visit-alerts/${path}`,
  token,
  params,
  headers: { signed: signed ? "yes" : "no" },
});

let sheila: Ctx;
let first: Ctx;
let second: Ctx;
let clientId: string;
let sessionId: string;
let fake: ReturnType<typeof fakeProvider>;

async function enable(patch = {}) {
  const org = { ...DEFAULT_ORG_SETTINGS, visitCheckInEnabled: true, visitFirstContactUid: first.uid, visitSecondContactUid: second.uid, ...patch };
  await db.collection(C.config).doc("org").set(org);
  for (const u of [sheila, first, second]) u.org = org;
}

async function newVisit(startsAt = new Date(), staff = sheila) {
  const s = await call(staff, "sessions.create", {
    clientId,
    typeId: "in-person",
    locationId: "clients-home",
    startsAt: startsAt.toISOString(),
    durationMinutes: 60,
  });
  return s.id;
}

const stored = async (id = sessionId) => (await checkRef(id).get()).data() as CheckDoc;
/** Runs the job at the moment something is next due. */
async function runNext(plusMs = 0) {
  const at = (await stored()).nextActionAt!;
  await runVisitAlerts(fake.provider, Timestamp.fromMillis(at.toMillis() + plusMs));
}

beforeEach(async () => {
  await clearFirestore();
  await seedBasics();
  await db.collection(C.sessionLocations).doc("clients-home").update({ requiresCheckIn: true });
  sheila = await userWith(["caseworker"], "Sheila");
  first = await userWith(["manager"], "First");
  second = await userWith(["manager"], "Second");
  for (const [u, m] of [[sheila, MOBILE.staff], [first, MOBILE.first], [second, MOBILE.second]] as const) {
    await db.collection(C.users).doc(u.uid).update({ mobile: m });
    u.user.mobile = m;
  }
  await enable();
  clientId = (await call(sheila, "clients.create", NEW_CLIENT)).id;
  sessionId = await newVisit();
  fake = fakeProvider();
});

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ code });
}

describe("checking in and out", () => {
  it("records both against the visit and raises nothing", async () => {
    const c = await call(sheila, "visitChecks.checkIn", { sessionId });
    expect(new Date(c.dueAt!).getTime() - new Date(c.checkedInAt!).getTime()).toBe(60 * MIN);
    expect((await call(sheila, "dashboard.get", {})).myOpenVisits).toHaveLength(1);
    await call(sheila, "visitChecks.checkOut", { sessionId });
    await call(sheila, "visitChecks.checkOut", { sessionId });
    await runVisitAlerts(fake.provider, Timestamp.fromMillis(Date.now() + 600 * MIN));
    expect(fake.sent).toEqual([]);
    const [s] = await call(sheila, "sessions.list", { clientId });
    expect(s.check).toMatchObject({ status: "closed", closedBy: sheila.uid });
    expect(await auditFor({ op: "visitChecks.checkOut" })).toHaveLength(1);
  });

  it("only lets people check in and out of their own visits", async () => {
    await expectCode(call(first, "visitChecks.checkIn", { sessionId }), "permission-denied");
    await call(sheila, "visitChecks.checkIn", { sessionId });
    await expectCode(call(first, "visitChecks.checkOut", { sessionId }), "permission-denied");
    await expectCode(call(sheila, "visitChecks.close", { sessionId, note: "Fine" }), "permission-denied");
  });

  it("refuses a second visit while one is open, and when switched off", async () => {
    await call(sheila, "visitChecks.checkIn", { sessionId });
    await expectCode(call(sheila, "visitChecks.checkIn", { sessionId: await newVisit() }), "failed-precondition");
    await enable({ visitCheckInEnabled: false });
    await expectCode(call(sheila, "visitChecks.checkIn", { sessionId }), "failed-precondition");
  });

  it("lets someone check out after the client withdraws consent", async () => {
    await call(sheila, "visitChecks.checkIn", { sessionId });
    await db.collection(C.clients).doc(clientId).update({ status: "restricted", restrictions: ["no_processing"] });
    expect((await call(sheila, "visitChecks.checkOut", { sessionId })).status).toBe("closed");
  });

  it("won't cancel, reassign or anonymise a visit in progress", async () => {
    await call(sheila, "visitChecks.checkIn", { sessionId });
    await expectCode(call(sheila, "sessions.update", { id: sessionId, patch: { status: "cancelled" } }), "failed-precondition");
    await expectCode(call(sheila, "sessions.update", { id: sessionId, patch: { staffUid: first.uid } }), "failed-precondition");
    await expectCode(call(first, "clients.anonymise", { id: clientId, basis: "erasure_request" }), "failed-precondition");
    await call(sheila, "visitChecks.checkOut", { sessionId });
    await call(first, "clients.anonymise", { id: clientId, basis: "erasure_request" });
    const c = await stored();
    expect(c).toMatchObject({ staffUid: sheila.uid, status: "closed", alerts: [] });
    expect(c.checkedInAt!.toDate().getUTCDate()).toBe(1);
    expect(c.dueAt).toBeUndefined();
  });
});

describe("a missed check-out", () => {
  beforeEach(async () => {
    await call(sheila, "visitChecks.checkIn", { sessionId });
  });

  it("does nothing before the finish time", async () => {
    await runNext(-1);
    expect(fake.sent).toEqual([]);
  });

  it("reminds, texts, phones, then says nobody answered", async () => {
    const due = (await stored()).dueAt!.toMillis();
    const times: number[] = [];
    for (let i = 0; i < 7; i++) {
      times.push(((await stored()).nextActionAt!.toMillis() - due) / MIN);
      await runNext();
    }
    expect(times).toEqual([0, 10, 20, 25, 30, 35, 40]);
    expect(fake.sent.map((s) => [s.kind, s.to])).toEqual([
      ["sms", MOBILE.staff],
      ["sms", MOBILE.first],
      ["call", MOBILE.second],
      ["call", MOBILE.second],
      ["call", MOBILE.second],
      ["call", expect.any(String)],
      ["call", expect.any(String)],
    ]);
    expect(await stored()).toMatchObject({ status: "open", unanswered: true, nextActionAt: null });
    // Nothing about the client goes out.
    for (const s of fake.sent) expect(s.text).not.toMatch(/Mary|Molly|O'Brien|Shamrock|NG7/i);
    const notes = await db.collection(C.notifications).where("userUid", "==", first.uid).get();
    expect(notes.docs.filter((d) => d.get("kind") === "visit_overdue")).toHaveLength(2);
  });

  it("stops when the first contact confirms, but not when the link is only opened", async () => {
    await runNext();
    await runNext();
    const token = tokenIn(fake.sent[1].text);
    expect((await handleVisitAlerts(req("GET", "confirm", token), fake.provider)).body).toContain("I&#39;m dealing with this");
    expect((await stored()).acknowledgedAt).toBeFalsy();
    const page = await handleVisitAlerts(req("POST", "confirm", token), fake.provider);
    expect(page.body).toContain("Nobody else will be alerted");
    expect(page.body).not.toMatch(/Molly|Shamrock/);
    expect(await stored()).toMatchObject({ acknowledgedBy: first.uid, nextActionAt: null, status: "open" });
    await runVisitAlerts(fake.provider, Timestamp.fromMillis(Date.now() + 600 * MIN));
    expect(fake.sent).toHaveLength(2);
  });

  it("stops when the second contact presses 1, and needs a genuine callback", async () => {
    for (let i = 0; i < 3; i++) await runNext();
    const token = tokenIn(fake.sent[2].url);
    expect((await handleVisitAlerts(req("POST", "provider", token, { event: "confirmed" }, false), fake.provider)).status).toBe(403);
    expect((await stored()).acknowledgedAt).toBeFalsy();
    await handleVisitAlerts(req("POST", "provider", token, { event: "confirmed" }), fake.provider);
    expect((await stored()).acknowledgedBy).toBe(second.uid);
    expect((await handleVisitAlerts(req("POST", "confirm", "x".repeat(32)), fake.provider)).status).toBe(404);
  });

  it("goes straight to the phone call when the text fails, now or later", async () => {
    await runNext();
    fake.state.fail = "sms";
    const at = (await stored()).nextActionAt!;
    await runNext();
    expect((await stored()).nextActionAt!.toMillis()).toBe(at.toMillis());

    await call(sheila, "visitChecks.extend", { sessionId, minutes: 5 });
    fake.state.fail = null;
    while ((await stored()).step < 2) await runNext();
    const text = fake.sent.filter((s) => s.to === MOBILE.first).pop()!;
    await handleVisitAlerts(req("POST", "provider", tokenIn(text.url), { event: "failed" }), fake.provider);
    expect((await stored()).nextActionAt!.toMillis()).toBeLessThanOrEqual(Date.now());
  });

  it("tells anyone already alerted when she checks out", async () => {
    await runNext();
    await runNext();
    await call(sheila, "visitChecks.checkOut", { sessionId });
    await runVisitAlerts(fake.provider);
    expect(fake.sent).toHaveLength(3);
    expect(fake.sent[2]).toMatchObject({ kind: "sms", to: MOBILE.first });
    expect(fake.sent[2].text).toContain("has checked out");
    expect(await stored()).toMatchObject({ nextActionAt: null, standDown: [] });
  });

  it("starts again from the new finish time when she adds time, even after a contact confirmed", async () => {
    await runNext();
    await runNext();
    await handleVisitAlerts(req("POST", "confirm", tokenIn(fake.sent[1].text)), fake.provider);
    const c = await call(sheila, "visitChecks.extend", { sessionId, minutes: 30 });
    expect(c.acknowledgedAt).toBeUndefined();
    await runVisitAlerts(fake.provider);
    expect(fake.sent[2].text).toContain("now finishes at");
    const after = await stored();
    expect(after.nextActionAt!.toMillis()).toBe(after.dueAt!.toMillis());
    await runNext();
    expect(fake.sent[3].to).toBe(MOBILE.staff);
  });

  it("doesn't carry on when she checks out while a text is being sent", async () => {
    await runNext();
    fake.state.during = async () => {
      fake.state.during = null;
      await call(sheila, "visitChecks.checkOut", { sessionId });
    };
    await runNext();
    expect(await stored()).toMatchObject({ status: "closed", standDown: [first.uid] });
    await runVisitAlerts(fake.provider);
    expect(fake.sent.pop()!.text).toContain("has checked out");
  });

  it("sends once when two runs overlap, and repeats a step if a run dies", async () => {
    const at = (await stored()).nextActionAt!;
    await Promise.all([runVisitAlerts(fake.provider, at), runVisitAlerts(fake.provider, at)]);
    expect(fake.sent).toHaveLength(1);

    // What a run leaves behind if it dies after claiming a step.
    await checkRef(sessionId).update({ step: 1, leaseId: "dead", nextActionAt: Timestamp.fromMillis(at.toMillis() + LEASE_MS) });
    await runNext();
    expect(fake.sent).toHaveLength(2);
    expect((await stored()).step).toBe(2);
  });

  it("uses the other contact when the visitor is a contact", async () => {
    await enable({ visitFirstContactUid: sheila.uid });
    for (let i = 0; i < 3; i++) await runNext();
    expect(fake.sent.slice(1).map((s) => [s.kind, s.to])).toEqual([["sms", MOBILE.second], ["call", MOBILE.second]]);
  });

  it("lets someone who follows up visits see the address and close it with a note", async () => {
    await expectCode(call(sheila, "visitChecks.list", {}), "permission-denied");
    const [v] = await call(first, "visitChecks.list", {});
    expect(v).toMatchObject({ staffName: "Sheila", staffMobile: MOBILE.staff, address: ["12 Shamrock Road", "Nottingham", "NG7 2RD"] });
    await call(first, "visitChecks.close", { sessionId, note: "Spoke to her, phone was flat" });
    expect(await stored()).toMatchObject({ status: "closed", closedBy: first.uid });
    const [entry] = await auditFor({ op: "visitChecks.close" });
    expect(entry.diffSealed).toBeTruthy();
    expect(entry.diff).toBeUndefined();
  });
});

describe("a missed check-in", () => {
  it("reminds the staff member once and tells nobody else", async () => {
    const start = Date.now() + 5 * MIN;
    sessionId = await newVisit(new Date(start));
    await runVisitAlerts(fake.provider, Timestamp.fromMillis(start + 14 * MIN));
    expect(fake.sent.filter((s) => s.text.includes(sessionId))).toEqual([]);
    for (const m of [15, 16, 30, 600]) await runVisitAlerts(fake.provider, Timestamp.fromMillis(start + m * MIN));
    const mine = fake.sent.filter((s) => s.text.includes(sessionId));
    expect(mine).toHaveLength(1);
    expect(mine[0].to).toBe(MOBILE.staff);
    expect(fake.sent.every((s) => s.to === MOBILE.staff)).toBe(true);
    expect((await stored()).status).toBe("not_started");
    expect((await call(sheila, "visitChecks.checkIn", { sessionId })).status).toBe("open");
  });

  it("ignores places that don't need a check-in", async () => {
    await db.collection(C.sessionLocations).doc("clients-home").update({ requiresCheckIn: false });
    await runVisitAlerts(fake.provider, Timestamp.fromMillis(Date.now() + 20 * MIN));
    expect(fake.sent).toEqual([]);
  });
});

describe("switching it on", () => {
  const contacts = () => ({ visitCheckInEnabled: true, visitFirstContactUid: first.uid, visitSecondContactUid: second.uid });

  it("needs a test where both the text and the call were confirmed", async () => {
    await enable({ visitCheckInEnabled: false });
    await expectCode(call(first, "org.updateSettings", contacts()), "failed-precondition");
    const test = { id: "t1", uid: first.uid, requestedAt: Timestamp.now(), pending: true, smsConfirmed: false, callConfirmed: false };
    await db.collection(C.config).doc("visitAlerts").set({ test });
    await runVisitAlerts(fake.provider);
    expect(fake.sent.map((s) => s.kind).sort()).toEqual(["call", "sms"]);
    const sms = fake.sent.find((s) => s.kind === "sms")!;
    await handleVisitAlerts(req("POST", "confirm", tokenIn(sms.text)), fake.provider);
    expect((await call(first, "visitAlerts.status", {})).tested).toBe(false);
    await expectCode(call(first, "org.updateSettings", contacts()), "failed-precondition");
    await handleVisitAlerts(req("POST", "provider", tokenIn(fake.sent.find((s) => s.kind === "call")!.url), { event: "confirmed" }), fake.provider);
    expect(await call(first, "visitAlerts.status", {})).toMatchObject({ tested: true, running: true });
    expect((await call(first, "org.updateSettings", contacts())).visitCheckInEnabled).toBe(true);
  });

  it("needs two different contacts who can be phoned and can see the visit", async () => {
    await expectCode(call(first, "org.updateSettings", { visitSecondContactUid: first.uid }), "failed-precondition");
    await expectCode(call(first, "org.updateSettings", { visitSecondContactUid: sheila.uid }), "failed-precondition");
    await db.collection(C.users).doc(second.uid).update({ mobile: "" });
    await expectCode(call(first, "org.updateSettings", { visitGraceMinutes: 5 }), "failed-precondition");
    await runVisitAlerts(fake.provider);
    expect((await call(first, "visitAlerts.status", {})).problems?.[0]).toContain("no mobile number");
  });

  it("stops a contact removing their number, and checks numbers", async () => {
    await expectCode(call(first, "me.setMobile", { mobile: "" }), "failed-precondition");
    await expectCode(call(sheila, "me.setMobile", { mobile: "123" }), "invalid-argument");
    expect((await call(sheila, "me.setMobile", { mobile: "07700 900009" })).mobile).toBe("+447700900009");
    expect(JSON.stringify(await auditFor({ op: "me.setMobile" }))).not.toContain("900009");
  });

  it("works through the emulator's log provider", async () => {
    await call(first, "visitAlerts.test", {});
    expect(await call(first, "visitAlerts.status", {})).toMatchObject({ provider: "log", tested: true });
  });
});
