import { AlertTriangle, CircleDollarSign, Clock, DatabaseBackup, Gauge, Hourglass, PauseCircle, Rocket } from "lucide-react";
import { BarChart } from "@/components/charts/bar-chart";
import { Sparkline } from "@/components/charts/sparkline";
import { StageRail } from "@/components/console/stage-rail";
import { StatusStrip } from "@/components/console/status-strip";
import { UsageCard } from "@/components/console/usage-card";
import { KpiSkeleton, TableSkeleton } from "@/components/console/skeletons";
import { PageHeader } from "@/components/shell";
import { NumberTicker } from "@/components/motion/number-ticker";
import { Badge, Card, CardHeader, Empty, ErrorNote, EXIT_TONE, Kpi, Link, Meter, STATUS, StatusBadge, Table, Td, Th, Tr } from "@/components/ui";
import { useApi, type NeedsYou, type Scheduling, type Summary } from "@/lib/api";
import { href } from "@/lib/router";
import { useNow } from "@/lib/hooks/use-now";
import { ago, dur, num, pct, usd } from "@/lib/format";
import { cn } from "@/lib/utils";

const NEED = {
  blocked: { label: "blocked", tone: "bad", icon: AlertTriangle, color: "text-bad" },
  paused: { label: "paused", tone: "warn", icon: PauseCircle, color: "text-warn" },
  daily_cap: { label: "daily ceiling", tone: "orange", icon: Gauge, color: "text-orange" },
  billing: { label: "out of credit", tone: "warn", icon: CircleDollarSign, color: "text-warn" },
  backup: { label: "backup", tone: "bad", icon: DatabaseBackup, color: "text-bad" },
  slot_wait: { label: "slot wait", tone: "violet", icon: Hourglass, color: "text-violet" },
} as const;
const NEED_ORDER: NeedsYou["kind"][] = ["blocked", "billing", "paused", "backup", "daily_cap", "slot_wait"];

const OUTCOME_KEYS = Object.keys(STATUS);
const dayTotal = (row: Record<string, number>) => OUTCOME_KEYS.reduce((n, k) => n + (row[k] ?? 0), 0);

function Delta({ now, prev, invert = false }: { now: number; prev: number; invert?: boolean }) {
  if (!prev || now === prev) return null;
  const change = ((now - prev) / prev) * 100;
  const up = change > 0;
  const good = invert ? !up : up;
  return (
    <span
      className={cn(
        "rounded-sm px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums",
        good ? "bg-ok/10 text-ok" : "bg-bad/10 text-bad"
      )}
      title={`previous window: ${prev}`}
    >
      {up ? "+" : "−"}
      {Math.abs(change).toFixed(0)}%
    </span>
  );
}

function NeedsYouPanel({ items }: { items: NeedsYou[] }) {
  if (items.length === 0)
    return (
      <Card className="mb-4 flex items-center gap-3 border-ok/25 bg-ok/[0.04] px-4 py-3">
        <span className="grid size-8 place-items-center rounded-lg border border-ok/30 bg-ok/10 text-ok">
          <Rocket aria-hidden className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">Nothing needs you</div>
          <div className="text-xs text-muted-foreground">No blocked issues, paused projects, billing holds or stopped backups.</div>
        </div>
      </Card>
    );

  const groups = NEED_ORDER.map((kind) => ({ kind, rows: items.filter((n) => n.kind === kind) })).filter((g) => g.rows.length > 0);
  return (
    <Card className="mb-4 border-warn/30">
      <CardHeader
        icon={<AlertTriangle aria-hidden className="size-3.5 text-warn" />}
        title={`Needs you (${items.length})`}
        description="Blocked issues, paused projects, daily ceilings, billing holds, stopped backups and lanes waiting for a slot."
      />
      <div className="max-h-[300px] divide-y divide-border/60 overflow-y-auto">
        {groups.map(({ kind, rows }) => {
          const meta = NEED[kind];
          const Icon = meta.icon;
          return (
            <div key={kind} className="px-4 py-2.5">
              <div className="mb-1.5 flex items-center gap-2">
                <Icon aria-hidden className={cn("size-3.5", meta.color)} />
                <Badge tone={meta.tone}>{meta.label}</Badge>
                <span className="text-[11px] text-muted-foreground">{rows.length}</span>
              </div>
              <ul className="space-y-1.5">
                {rows.map((n, i) => {
                  const target = n.lap_id ? href(`/laps/${n.lap_id}`) : n.slug ? href(`/projects/${n.slug}`) : null;
                  return (
                    <li key={i} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[13px]">
                      {n.slug && <Link href={href(`/projects/${n.slug}`)} className="font-medium">{n.slug}</Link>}
                      {n.issue != null &&
                        (target ? <Link href={target}>#{n.issue}{n.title ? ` ${n.title}` : ""}</Link> : <span>#{n.issue} {n.title}</span>)}
                      {n.attempts != null && <span className="text-[11px] text-muted-foreground">×{n.attempts}</span>}
                      {n.at && <span className="text-[11px] text-muted-foreground">{ago(n.at)}</span>}
                      <span className="line-clamp-1 w-full break-all font-mono text-[11px] text-muted-foreground" title={n.detail}>
                        {n.detail}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

export function Overview() {
  const { data: d, error } = useApi<Summary>("api/summary", 15_000);
  const { data: sch } = useApi<Scheduling>("api/scheduling", 15_000);
  const now = useNow(1000);
  if (error && !d) return <ErrorNote>Dashboard failed to load: {error}</ErrorNote>;
  if (!d) {
    return (
      <>
        <PageHeader title="Overview" description="Factory pulse, live laps, cost and machine health." />
        <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          {Array.from({ length: 6 }, (_, i) => <KpiSkeleton key={i} />)}
        </div>
        <Card><TableSkeleton rows={4} cols={6} /></Card>
      </>
    );
  }
  const k = d.kpis;
  const allMachines = d.machines.flatMap((p) => p.machines);
  const cost = d.cost_by_day;
  const outcomes = d.outcomes_by_day;
  const last7 = (pick: (row: Record<string, number>) => number) => outcomes.slice(-7).map(pick);
  const prev7 = (pick: (row: Record<string, number>) => number) => outcomes.slice(-14, -7).map(pick);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const costSeries = cost.slice(-14).map((r) => r.cost);
  const tokensSeries = cost.slice(-14).map((r) => r.i + r.o);

  const outcomeSeries = OUTCOME_KEYS.map((id) => ({
    id,
    name: STATUS[id].label,
    color: STATUS[id].color,
    values: outcomes.map((r) => r[id] ?? 0),
  })).filter((s) => s.values.some((v) => v > 0));

  return (
    <>
      <PageHeader
        title="Overview"
        description="The factory's pulse: what is running now, what needs a human, and what the last 30 days cost."
      />
      <StatusStrip summary={d} />
      <NeedsYouPanel items={d.needs_you} />

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi
          label="Laps today"
          value={<NumberTicker value={k.laps_today} startOnView={false} locale />}
          hint={`${k.merged_today} merged · ${k.laps_7d} this week`}
          icon={<Clock aria-hidden className="size-3.5" />}
          spark={<Sparkline data={last7(dayTotal)} label="Laps per day, last 7 days" color="var(--color-info)" variant="area" height={28} />}
          delta={<Delta now={sum(last7(dayTotal))} prev={sum(prev7(dayTotal))} />}
        />
        <Kpi
          label="Merged · 7d"
          value={<NumberTicker value={k.merged_7d} startOnView={false} locale />}
          tone="text-ok"
          hint={`${pct(k.merge_rate_7d)} of finished laps`}
          spark={<Sparkline data={last7((r) => r.merged ?? 0)} label="Merged laps per day, last 7 days" color="var(--color-ok)" variant="area" height={28} />}
          delta={<Delta now={sum(last7((r) => r.merged ?? 0))} prev={sum(prev7((r) => r.merged ?? 0))} />}
        />
        <Kpi
          label="Blocked issues"
          value={<NumberTicker value={k.blocked_issues} startOnView={false} locale />}
          tone={k.blocked_issues ? "text-bad" : undefined}
          hint={`${k.blocked_7d} blocked laps · 7d`}
          spark={<Sparkline data={last7((r) => r.blocked ?? 0)} label="Blocked laps per day, last 7 days" color="var(--color-bad)" variant="area" height={28} />}
          delta={<Delta now={sum(last7((r) => r.blocked ?? 0))} prev={sum(prev7((r) => r.blocked ?? 0))} invert />}
        />
        <Kpi
          label="Cost today"
          value={usd(k.cost_today)}
          hint={`${num(k.tokens_today)} tokens`}
          spark={<Sparkline data={costSeries} label="Cost per day, last 14 days" color="var(--color-warn)" variant="area" height={28} formatValue={usd} />}
          delta={<Delta now={sum(costSeries.slice(-7))} prev={sum(costSeries.slice(-14, -7))} invert />}
        />
        <Kpi
          label="Cost · 7d"
          value={usd(k.cost_7d)}
          hint={`${num(k.tokens_7d)} tokens`}
          spark={<Sparkline data={tokensSeries} label="Tokens per day, last 14 days" color="var(--color-violet)" variant="area" height={28} formatValue={num} />}
        />
        <Kpi
          label="Cost · all time"
          value={usd(k.cost_all)}
          hint={`${num(k.tokens_all)} tokens`}
          spark={<Sparkline data={cost.map((r) => r.cost)} label="Cost per day, last 30 days" color="var(--color-cyan)" variant="area" height={28} formatValue={usd} />}
        />
      </div>

      <Card className="mb-4">
        <CardHeader
          icon={<Rocket aria-hidden className="size-3.5" />}
          title={`Live laps (${d.live.length})`}
          description="Laps whose issue is in progress, with the stage running now."
          action={<Link href={href("/scheduling")}>scheduling</Link>}
        />
        {d.live.length === 0 ? (
          <Empty>No lap is running. The next scheduler pass is {ago(d.scheduler.next_pass_at)}.</Empty>
        ) : (
          <>
            <div className="hidden md:block">
              <Table>
                <thead>
                  <tr>
                    <Th>Project</Th>
                    <Th>Issue</Th>
                    <Th>Stage</Th>
                    <Th className="w-28">Progress</Th>
                    <Th>Model</Th>
                    <Th align="right">Stage age</Th>
                    <Th align="right">Lap age</Th>
                  </tr>
                </thead>
                <tbody>
                  {d.live.map((l) => {
                    const running = l.stage && !l.stage.ended_at;
                    return (
                      <Tr key={l.id} href={href(`/laps/${l.id}`)}>
                        <Td><Link href={href(`/projects/${l.slug}`)}>{l.slug}</Link></Td>
                        <Td className="max-w-sm truncate">
                          <span className="mr-1.5 font-mono text-xs text-muted-foreground">#{l.issue_number}</span>
                          {l.title}
                        </Td>
                        <Td>
                          {l.stage ? (
                            <Badge tone={running ? "info" : EXIT_TONE(l.stage.exit)} dot={!!running}>
                              {l.stage.stage}
                              {running ? "" : ` · ${l.stage.exit}`}
                            </Badge>
                          ) : <Badge dot>starting</Badge>}
                        </Td>
                        <Td><StageRail stage={l.stage?.stage} /></Td>
                        <Td className="font-mono text-xs text-muted-foreground">{l.stage?.model ?? "—"}</Td>
                        <Td align="right">{running ? dur((now - Date.parse(l.stage!.started_at)) / 1000) : "—"}</Td>
                        <Td align="right">{dur((now - Date.parse(l.started_at)) / 1000)}</Td>
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
            </div>
            <div className="divide-y divide-border/60 md:hidden">
              {d.live.map((l) => {
                const running = l.stage && !l.stage.ended_at;
                return (
                  <a key={l.id} href={href(`/laps/${l.id}`)} className="block px-4 py-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{l.slug}</span>
                      {l.stage ? <Badge tone={running ? "info" : EXIT_TONE(l.stage.exit)} dot={!!running}>{l.stage.stage}</Badge> : <Badge>starting</Badge>}
                    </div>
                    <div className="mt-1 truncate text-[13px] text-muted-foreground">
                      <span className="mr-1 font-mono text-xs">#{l.issue_number}</span>{l.title}
                    </div>
                    <StageRail stage={l.stage?.stage} className="mt-2" />
                    <div className="mt-1.5 flex gap-3 text-[11px] text-muted-foreground">
                      <span>{l.stage?.model ?? "—"}</span>
                      <span>stage {running ? dur((now - Date.parse(l.stage!.started_at)) / 1000) : "—"}</span>
                      <span>lap {dur((now - Date.parse(l.started_at)) / 1000)}</span>
                    </div>
                  </a>
                );
              })}
            </div>
          </>
        )}
      </Card>

      <div className="mb-4 grid gap-4 xl:grid-cols-[1.35fr_1fr]">
        <div className="min-w-0">
          <UsageCard rows={cost} />
        </div>
        <Card className="min-w-0">
          <CardHeader title="Outcome mix" description="Lap outcomes per day for the last 30 days." />
          <div className="p-4">
            {outcomeSeries.length === 0 ? (
              <Empty>No laps in the last 30 days.</Empty>
            ) : (
              <BarChart
                label="Lap outcomes per day"
                layout="stacked"
                categories={outcomes.map((r) => r.day.slice(5))}
                series={outcomeSeries}
                formatValue={(v) => num(v)}
                formatTick={(v) => num(v)}
              />
            )}
          </div>
        </Card>
      </div>

      <div className="mb-4 grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader title="Model health · 24h" description="Every model a stage tried, fallbacks included." />
          {d.model_health.length === 0 ? (
            <Empty>No stage ran in the last 24 hours.</Empty>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Model</Th>
                  <Th className="w-32">OK rate</Th>
                  <Th align="right">Tries</Th>
                  <Th align="right">Failed</Th>
                  <Th>Last</Th>
                </tr>
              </thead>
              <tbody>
                {d.model_health.map((h) => (
                  <Tr key={h.model}>
                    <Td className="font-mono text-xs">
                      {h.model}
                      {h.billing > 0 && <Badge tone="warn" className="ml-2">billing ×{h.billing}</Badge>}
                    </Td>
                    <Td>
                      <div className="flex items-center gap-2">
                        <Meter value={h.ok} max={Math.max(1, h.tries)} tone={h.failed ? "warn" : "ok"} label={`${h.model} success rate`} />
                        <span className="w-9 text-right text-[11px] tabular text-muted-foreground">{pct(h.tries ? h.ok / h.tries : null)}</span>
                      </div>
                    </Td>
                    <Td align="right">{h.tries}</Td>
                    <Td align="right" className={h.failed ? "text-bad" : undefined}>{h.failed}</Td>
                    <Td title={h.last_error ?? undefined} className="whitespace-nowrap">
                      <Badge tone={h.last_outcome === "ok" ? "ok" : h.last_outcome === "billing" ? "warn" : "bad"}>{h.last_outcome}</Badge>
                      <span className="ml-2 text-xs text-muted-foreground">{ago(h.last_at)}</span>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        <Card>
          <CardHeader
            title={`Machines (${allMachines.length})`}
            description="Lap machines across the six machine platforms, with slot usage."
            action={<Link href={href("/scheduling")}>scheduling</Link>}
          />
          <div className="grid gap-2 border-b border-border/70 px-4 py-3 sm:grid-cols-2 lg:grid-cols-3">
            {d.machines.map((p) => {
              const pool = sch?.pools.find((x) => x.pool === p.provider);
              return (
                <div key={p.provider} className="min-w-0 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium">{p.provider}</span>
                    {!p.configured ? <Badge>no key</Badge> : p.error ? <Badge tone="bad" title={p.error}>error</Badge> : (
                      <Badge tone={p.machines.length ? "info" : "neutral"}>{p.machines.length} box{p.machines.length === 1 ? "" : "es"}</Badge>
                    )}
                  </div>
                  {pool && (
                    <div className="mt-1.5">
                      <Meter value={pool.used} max={Math.max(1, pool.cap)} tone={pool.used >= pool.cap ? "warn" : "info"} label={`${p.provider} slots`} />
                      <div className="mt-1 text-[10px] text-muted-foreground">
                        {pool.used}/{pool.cap} slots{pool.waiting ? ` · ${pool.waiting} waiting` : ""}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {allMachines.length === 0 ? (
            <Empty>No lap machines exist right now.</Empty>
          ) : (
            <Table>
              <thead><tr><Th>Machine</Th><Th>Provider</Th><Th>State</Th><Th>Project</Th><Th align="right">Age</Th></tr></thead>
              <tbody>
                {allMachines.map((m) => (
                  <Tr key={m.provider + m.name}>
                    <Td className="max-w-[220px] truncate font-mono text-xs">{m.name}</Td>
                    <Td>{m.provider}</Td>
                    <Td><Badge tone={m.state === "running" ? "ok" : "neutral"} dot={m.state === "running"}>{m.state}</Badge></Td>
                    <Td>{m.slug ? <Link href={href(`/projects/${m.slug}`)}>{m.slug}{m.issue != null ? ` #${m.issue}` : ""}</Link> : "—"}</Td>
                    <Td align="right">{m.created ? dur((now - Date.parse(m.created)) / 1000) : "—"}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      </div>

      <Card>
        <CardHeader title="Stages by model · 7d" description="Runs, success rate, average duration and spend per stage/model pair." />
        <Table>
          <thead><tr><Th>Stage</Th><Th>Model</Th><Th className="w-24">OK rate</Th><Th align="right">Runs</Th><Th align="right">Avg time</Th><Th align="right">Tokens</Th><Th align="right">Cost</Th></tr></thead>
          <tbody>
            {d.stage_model.map((s) => (
              <Tr key={s.stage + s.model}>
                <Td><StatusBadge status={s.stage} /></Td>
                <Td className="font-mono text-xs text-muted-foreground">{s.model}</Td>
                <Td>
                  <div className="flex items-center gap-2">
                    <Meter value={s.ok} max={Math.max(1, s.n)} tone={s.ok === s.n ? "ok" : "warn"} label={`${s.stage} success rate`} />
                    <span className="w-9 text-right text-[11px] tabular text-muted-foreground">{pct(s.n ? s.ok / s.n : null)}</span>
                  </div>
                </Td>
                <Td align="right">{s.n}</Td>
                <Td align="right">{dur(s.avg_s)}</Td>
                <Td align="right">{num((s.i ?? 0) + (s.o ?? 0))}</Td>
                <Td align="right">{usd(s.cost)}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {d.stage_model.length === 0 && <Empty>No stages in the last 7 days.</Empty>}
      </Card>
    </>
  );
}
