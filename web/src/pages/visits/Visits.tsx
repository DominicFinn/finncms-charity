import { TriangleAlert } from "lucide-react";
import { Link } from "react-router-dom";
import { PageHeader } from "@/components/PageHeader";
import { Empty, QueryView } from "@/components/States";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { useNameLookup, useOp } from "@/hooks/api";
import { formatTime, isOverdue } from "@/lib/format";
import { cn } from "@/lib/utils";

export function VisitsPage() {
  const name = useNameLookup();
  const visits = useOp("visitChecks.list", {}, { refetchInterval: 30_000 });
  const status = useOp("visitAlerts.status", {}, { refetchInterval: 60_000 });
  return (
    <>
      <PageHeader title="Visits in progress" description="Everyone checked in to a visit now." />
      <div className="flex flex-col gap-4">
        {status.data?.enabled && !status.data.running && (
          <Alert variant="destructive">
            <TriangleAlert aria-hidden />
            <div><strong>Alerts aren't running.</strong> Missed check-outs won't send a text or call until this is fixed. Keep an eye on this page.</div>
          </Alert>
        )}
        <QueryView query={visits}>
          {(list) =>
            list.length ? (
              <ul className="flex flex-col gap-2">
                {list.map((v) => {
                  const c = v.check!;
                  const late = isOverdue(c.dueAt!);
                  return (
                    <li key={v.session.id}>
                      <Link to={`/visits/${v.session.id}`} className={cn("flex items-center justify-between gap-3 rounded-lg border bg-card p-4 hover:bg-accent", late && "border-destructive bg-destructive/10")}>
                        <span className="flex flex-col">
                          <strong>{v.staffName}</strong>
                          <span className="text-sm">with {v.clientName}, due to finish at {formatTime(c.dueAt)}</span>
                          {c.acknowledgedBy && <span className="text-sm">{name(c.acknowledgedBy)} is dealing with this</span>}
                        </span>
                        {late ? <Badge variant="destructive">{c.unanswered ? "Nobody has answered" : "Overdue"}</Badge> : <Badge variant="success">On visit</Badge>}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <Empty>Nobody is checked in to a visit.</Empty>
            )
          }
        </QueryView>
      </div>
    </>
  );
}
