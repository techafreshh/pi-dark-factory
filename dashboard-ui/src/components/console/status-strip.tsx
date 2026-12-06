import { Clock, DatabaseBackup, Gauge, Radio } from "lucide-react";
import type { Summary } from "@/lib/api";
import { ago, dur } from "@/lib/format";
import { Badge, StatusDot } from "@/components/ui";

/** The one-line operational state above the Overview content. */
export function StatusStrip({ summary }: { summary: Summary }) {
  const s = summary.scheduler;
  const ticks = s.ticks_running.length;
  const nextIn = s.next_pass_at ? (Date.parse(s.next_pass_at) - Date.now()) / 1000 : null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-2 rounded-lg border border-border bg-card/60 px-3 py-2 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1.5">
        <StatusDot tone={s.daemon_up ? "ok" : "bad"} pulse={s.daemon_up} />
        <span className={s.daemon_up ? "text-foreground/80" : "text-bad"}>daemon {s.daemon_up ? "up" : "unreachable"}</span>
      </span>
      <span className="text-border-strong">·</span>
      <span className="inline-flex items-center gap-1.5">
        <Clock aria-hidden className="size-3.5" />
        last pass {ago(s.last_pass_at)}
        {nextIn != null && (
          <span className="text-muted-foreground/70">
            · next {nextIn > 0 ? `in ${dur(nextIn)}` : "due"} {s.minutes ? `(every ${s.minutes}m)` : ""}
          </span>
        )}
      </span>
      <span className="text-border-strong">·</span>
      <span className="inline-flex items-center gap-1.5">
        <Radio aria-hidden className="size-3.5" />
        {ticks ? <Badge tone="info" dot>{ticks} tick{ticks === 1 ? "" : "s"}</Badge> : <span>no repo ticks</span>}
      </span>
      <span className="text-border-strong">·</span>
      <span className="inline-flex items-center gap-1.5">
        <Gauge aria-hidden className="size-3.5" />
        {summary.kpis.blocked_issues ? <span className="text-bad">{summary.kpis.blocked_issues} blocked</span> : <span>no blocked issues</span>}
      </span>
      {summary.backup?.last_ok_at && (
        <>
          <span className="text-border-strong">·</span>
          <span className="inline-flex items-center gap-1.5">
            <DatabaseBackup aria-hidden className="size-3.5" />
            backup {ago(summary.backup.last_ok_at)}
          </span>
        </>
      )}
      <span className="w-full text-right tabular text-[11px] text-muted-foreground/60 sm:ml-auto sm:w-auto">
        refreshed {new Date(summary.generatedAt).toLocaleTimeString()}
      </span>
    </div>
  );
}
