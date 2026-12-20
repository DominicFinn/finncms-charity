import { useState } from "react";
import { Link } from "react-router-dom";
import { Field } from "@/components/Field";
import { MutationError } from "@/components/States";
import { UserSelect } from "@/components/UserSelect";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox, Input } from "@/components/ui/input";
import { useOp, useOpMutation } from "@/hooks/api";
import { useMe } from "@/hooks/auth";
import { formatDateTime } from "@/lib/format";

export function VisitCheckInsAdmin() {
  const { org, user } = useMe();
  const status = useOp("visitAlerts.status", {}, { refetchInterval: 10_000 });
  const [s, setS] = useState({
    visitCheckInEnabled: org.visitCheckInEnabled,
    visitFirstContactUid: org.visitFirstContactUid,
    visitSecondContactUid: org.visitSecondContactUid,
    visitGraceMinutes: org.visitGraceMinutes,
    visitResponseMinutes: org.visitResponseMinutes,
  });
  const save = useOpMutation("org.updateSettings", ["me.get", "visitAlerts.status"]);
  const test = useOpMutation("visitAlerts.test", ["visitAlerts.status"]);
  const st = status.data;
  const confirmed = (yes: boolean) => <Badge variant={yes ? "success" : "outline"}>{yes ? "Confirmed" : "Waiting"}</Badge>;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Test the alerts</CardTitle>
          <p className="text-sm text-muted-foreground">
            Sends a text and a phone call to your own mobile. Follow the link in the text and press 1 on the call. Both have to work before check-ins can be switched on.
          </p>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {st && !st.running && <Alert variant="warning">The alert job hasn't run in the last few minutes{st.lastRunAt ? ` (last run ${formatDateTime(st.lastRunAt)})` : ""}. Check the functions are deployed.</Alert>}
          {!!st?.problems?.length && (
            <Alert variant="warning"><ul className="flex flex-col gap-1">{st.problems.map((p) => <li key={p}>{p}</li>)}</ul></Alert>
          )}
          {!user.mobile && <Alert variant="info"><span>Add your mobile number on your <Link to="/account" className="underline">Account page</Link> first.</span></Alert>}
          {st?.test && (
            <ul className="flex flex-col gap-1 text-sm" aria-live="polite">
              <li>Last test: {formatDateTime(st.test.requestedAt)}</li>
              <li>Text: {confirmed(st.test.smsConfirmed)}</li>
              <li>Call: {confirmed(st.test.callConfirmed)}</li>
              {st.test.error && <li className="text-destructive">{st.test.error}</li>}
            </ul>
          )}
          <Button variant="outline" className="self-start" disabled={test.isPending || !user.mobile} onClick={() => test.mutate({})}>Send me a test</Button>
          {test.isSuccess && <p className="text-sm text-muted-foreground">Requested. It's sent within about a minute.</p>}
          <MutationError error={test.error} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Visit check-ins</CardTitle>
          <p className="text-sm text-muted-foreground">
            Staff check in and out of visits at the locations marked for it in <Link to="/admin/session-locations" className="underline">Session locations</Link>. This doesn't replace calling 999 in an emergency.
          </p>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-5"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(s);
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="First contact" hint="Gets a text. Change this when they're away.">
                <UserSelect emptyLabel="Choose someone" value={s.visitFirstContactUid} onChange={(e) => setS({ ...s, visitFirstContactUid: e.target.value })} />
              </Field>
              <Field label="Second contact" hint="Gets a phone call if the first doesn't confirm.">
                <UserSelect emptyLabel="Choose someone" value={s.visitSecondContactUid} onChange={(e) => setS({ ...s, visitSecondContactUid: e.target.value })} />
              </Field>
              <Field label="Minutes to wait after reminding the visitor" hint="Then the first contact is texted.">
                <Input type="number" min={1} max={120} required value={s.visitGraceMinutes} onChange={(e) => setS({ ...s, visitGraceMinutes: Number(e.target.value) })} />
              </Field>
              <Field label="Minutes the first contact has to confirm" hint="Then the second contact is phoned.">
                <Input type="number" min={1} max={60} required value={s.visitResponseMinutes} onChange={(e) => setS({ ...s, visitResponseMinutes: Number(e.target.value) })} />
              </Field>
            </div>
            <Checkbox label="Visit check-ins are switched on" checked={s.visitCheckInEnabled} onChange={(e) => setS({ ...s, visitCheckInEnabled: e.target.checked })} />
            <MutationError error={save.error} />
            {save.isSuccess && <Alert variant="info">Settings saved.</Alert>}
            <Button type="submit" className="self-start" disabled={save.isPending}>Save</Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
