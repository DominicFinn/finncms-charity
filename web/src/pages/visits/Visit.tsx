import type { OpInput, OpName, VisitAlert, VisitAlertResult, VisitDetail } from "@ccm/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, Clock, MapPin, Phone, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Field } from "@/components/Field";
import { PageHeader } from "@/components/PageHeader";
import { QueryView } from "@/components/States";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Textarea } from "@/components/ui/input";
import { useNameLookup, useOp, useSessionLocations } from "@/hooks/api";
import { useAuth, useMe } from "@/hooks/auth";
import { api, ApiError, errorMessage } from "@/lib/api";
import { formatDateTime, formatTime, fromLocalInput, isOverdue, toLocalInput } from "@/lib/format";

const REFRESH = ["visitChecks.get", "visitChecks.list", "sessions.list", "dashboard.get"] as const;

const NO_RESPONSE_MS = 20_000;

/**
 * By default a write made with no signal waits quietly and is sent later.
 * Someone checking out has to know straight away that it didn't work, so
 * these are always tried at once and fail visibly. They're safe to repeat,
 * so a slow one is reported as failed even if it might still get through.
 */
function useVisitAction<N extends OpName>(op: N) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, OpInput<N>>({
    mutationFn: (input) =>
      Promise.race([
        api(op, input),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("No response")), NO_RESPONSE_MS)),
      ]),
    networkMode: "always",
    onSuccess: async () => {
      await Promise.all(REFRESH.map((name) => qc.invalidateQueries({ queryKey: [name] })));
    },
  });
}

function ActionError({ error, what }: { error: unknown; what: string }) {
  if (!error) return null;
  // Anything else is a connection problem, where the original message means nothing to the reader.
  const refused = error instanceof ApiError && error.code !== "internal";
  return (
    <Alert variant="destructive">
      <TriangleAlert aria-hidden />
      <div>
        <strong>{what}</strong> {refused ? errorMessage(error) : "We couldn't reach the system. Check your signal and try again, or phone your contact."}
      </div>
    </Alert>
  );
}

export function VisitPage() {
  const { sessionId = "" } = useParams();
  const visit = useOp("visitChecks.get", { sessionId }, { refetchInterval: 60_000 });
  return (
    <>
      <PageHeader title="Visit" />
      <QueryView query={visit}>{(v) => <Visit v={v} />}</QueryView>
    </>
  );
}

function Visit({ v }: { v: VisitDetail }) {
  const me = useMe();
  const { can } = useAuth();
  const mine = v.session.staffUid === me.user.uid;
  const locations = useSessionLocations(true);
  const location = locations.data?.find((l) => l.id === v.session.locationId)?.name;
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>
            <Link to={`/clients/${v.session.clientId}/sessions`} className="underline-offset-4 hover:underline">{v.clientName}</Link>
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          <p>{formatDateTime(v.session.startsAt)} · {v.session.durationMinutes} min · {v.staffName}</p>
          {location && <p className="flex items-start gap-1"><MapPin className="mt-0.5 size-4 shrink-0" aria-hidden /> {location}</p>}
          {v.address.length > 0 && <p><span className="font-medium">Client's address:</span> {v.address.join(", ")}</p>}
        </CardContent>
      </Card>
      {mine ? <OwnVisit v={v} /> : v.check?.status === "open" && can("visits.monitor") ? <FollowUp v={v} /> : <Outcome v={v} />}
      {!!v.check?.alerts?.length && <AlertLog alerts={v.check.alerts} />}
    </div>
  );
}

function OwnVisit({ v }: { v: VisitDetail }) {
  const me = useMe();
  const status = useOp("visitAlerts.status", {}, { refetchInterval: 60_000 });
  const [dueAt, setDueAt] = useState(() => toLocalInput(new Date(Date.now() + v.session.durationMinutes * 60_000).toISOString()));
  const checkIn = useVisitAction("visitChecks.checkIn");
  const extend = useVisitAction("visitChecks.extend");
  const checkOut = useVisitAction("visitChecks.checkOut");
  const check = v.check;
  const sessionId = v.session.id;

  if (!me.org.visitCheckInEnabled && check?.status !== "open") return <Alert variant="info">Visit check-ins aren't switched on.</Alert>;

  const warnings = (
    <>
      {status.data && !status.data.running && (
        <Alert variant="destructive">
          <TriangleAlert aria-hidden />
          <div><strong>Alerts aren't running.</strong> If you don't check out, nobody will be told. Let someone know where you are, and tell your manager.</div>
        </Alert>
      )}
      {!me.user.mobile && (
        <Alert variant="warning">
          <Phone aria-hidden />
          <div>Your mobile number isn't set, so you won't get reminders and your contacts can't see how to reach you. <Link to="/account" className="underline">Add it on your Account page</Link>.</div>
        </Alert>
      )}
    </>
  );

  if (check?.status === "open") {
    const late = isOverdue(check.dueAt!);
    return (
      <>
        {warnings}
        <Card className={late ? "border-destructive" : undefined}>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Clock className="size-5" aria-hidden /> You're checked in</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p>
              Checked in at {formatTime(check.checkedInAt)}. {late ? <strong>You were due to check out by {formatTime(check.dueAt)}.</strong> : <>Check out by <strong>{formatTime(check.dueAt)}</strong>.</>}
            </p>
            <Button size="lg" className="min-h-16 text-lg" disabled={checkOut.isPending} onClick={() => checkOut.mutate({ sessionId })}>
              <CircleCheck /> {checkOut.isPending ? "Checking out..." : "Check out"}
            </Button>
            <ActionError error={checkOut.error} what="You're not checked out." />
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm">Need longer?</span>
              {[15, 30, 60].map((m) => (
                <Button key={m} variant="outline" disabled={extend.isPending} onClick={() => extend.mutate({ sessionId, minutes: m })}>Add {m} min</Button>
              ))}
            </div>
            <ActionError error={extend.error} what="Your finish time hasn't changed." />
          </CardContent>
        </Card>
      </>
    );
  }

  return (
    <>
      <Outcome v={v} />
      {v.session.status === "scheduled" && (
        <>
          {warnings}
          <Card>
            <CardHeader><CardTitle>{check?.status === "closed" ? "Check in again" : "Check in"}</CardTitle></CardHeader>
            <CardContent>
              <form
                className="flex flex-col gap-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  checkIn.mutate({ sessionId, dueAt: fromLocalInput(dueAt) });
                }}
              >
                <Field label="I'll be finished by" hint="If you haven't checked out by then you'll get a text. If you don't respond, your contacts will be alerted.">
                  <Input type="datetime-local" required value={dueAt} onChange={(e) => setDueAt(e.target.value)} />
                </Field>
                <Button type="submit" size="lg" className="min-h-16 text-lg" disabled={checkIn.isPending}>{checkIn.isPending ? "Checking in..." : "Check in"}</Button>
                <ActionError error={checkIn.error} what="You're not checked in." />
              </form>
            </CardContent>
          </Card>
        </>
      )}
    </>
  );
}

function Outcome({ v }: { v: VisitDetail }) {
  const name = useNameLookup();
  const c = v.check;
  if (!c) return v.session.staffUid ? <p className="text-sm text-muted-foreground">No check-in recorded.</p> : null;
  if (c.status === "not_started") return <Alert variant="warning">No check-in yet. A reminder was sent.</Alert>;
  if (c.status === "open") return <Alert variant="info">{v.staffName} checked in at {formatTime(c.checkedInAt)} and is due to finish at {formatTime(c.dueAt)}.</Alert>;
  return (
    <Alert variant="info">
      <CircleCheck aria-hidden />
      <div>
        Checked in {formatDateTime(c.checkedInAt)}. {c.closedBy === c.staffUid ? "Checked out" : `Closed by ${name(c.closedBy)}`} {formatDateTime(c.closedAt)}.
        {c.closedNote && <p className="mt-1 whitespace-pre-wrap">{c.closedNote}</p>}
      </div>
    </Alert>
  );
}

function FollowUp({ v }: { v: VisitDetail }) {
  const name = useNameLookup();
  const [note, setNote] = useState("");
  const acknowledge = useVisitAction("visitChecks.acknowledge");
  const close = useVisitAction("visitChecks.close");
  const c = v.check!;
  const late = isOverdue(c.dueAt!);
  return (
    <Card className={late ? "border-destructive" : undefined}>
      <CardHeader>
        <CardTitle>{late ? `${v.staffName} hasn't checked out` : `${v.staffName} is on this visit`}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p>Checked in at {formatTime(c.checkedInAt)}, due to finish at <strong>{formatTime(c.dueAt)}</strong>.</p>
        {v.staffMobile ? (
          <Button asChild variant="outline" size="lg"><a href={`tel:${v.staffMobile}`}><Phone /> Call {v.staffName} on {v.staffMobile}</a></Button>
        ) : (
          <Alert variant="warning">{v.staffName} has no mobile number recorded.</Alert>
        )}
        {late && (c.acknowledgedBy ? (
          <p><strong>{name(c.acknowledgedBy)}</strong> is dealing with this since {formatTime(c.acknowledgedAt)}.</p>
        ) : (
          <>
            {c.unanswered && <Alert variant="destructive">Both contacts were tried and nobody confirmed.</Alert>}
            <Button size="lg" disabled={acknowledge.isPending} onClick={() => acknowledge.mutate({ sessionId: c.sessionId })}>I'm dealing with this</Button>
            <ActionError error={acknowledge.error} what="That wasn't saved." />
          </>
        ))}
        <form
          className="flex flex-col gap-3 border-t pt-4"
          onSubmit={(e) => {
            e.preventDefault();
            close.mutate({ sessionId: c.sessionId, note });
          }}
        >
          <Field label="What happened" hint="Only close this once you know they're safe. It stops all alerts for this visit.">
            <Textarea required rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <Button type="submit" variant="outline" className="self-start" disabled={close.isPending || !note.trim()}>They're safe, close this visit</Button>
          <ActionError error={close.error} what="This visit is still open." />
        </form>
      </CardContent>
    </Card>
  );
}

const PURPOSE: Record<VisitAlert["purpose"], string> = {
  check_in_reminder: "Reminder to check in",
  check_out_reminder: "Reminder to check out",
  escalation: "Alert",
  stand_down: "Nothing more to do",
};
const RESULT: Record<VisitAlertResult, string> = {
  sending: "Sending",
  sent: "Sent",
  delivered: "Delivered",
  failed: "Failed",
  unanswered: "Not answered",
  confirmed: "Confirmed",
};

function AlertLog({ alerts }: { alerts: VisitAlert[] }) {
  const name = useNameLookup();
  return (
    <Card>
      <CardHeader><CardTitle>Texts and calls</CardTitle></CardHeader>
      <CardContent>
        <ul className="flex flex-col divide-y text-sm">
          {alerts.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-2 py-2">
              <span>{formatTime(a.at)} · {a.kind === "sms" ? "Text" : "Call"} to {name(a.toUid)} · {PURPOSE[a.purpose]}</span>
              <Badge variant={a.result === "failed" || a.result === "unanswered" ? "destructive" : a.result === "confirmed" ? "success" : "outline"}>{RESULT[a.result]}</Badge>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
