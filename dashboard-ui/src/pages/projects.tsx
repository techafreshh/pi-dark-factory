import { useMemo, useState } from "react";
import { Boxes, FlaskConical, KeyRound, PauseCircle, Play, Search, ShieldAlert, ShieldCheck, Unlock, Wrench } from "lucide-react";
import { PageHeader } from "@/components/shell";
import { LapsTable } from "@/components/laps-table";
import { Badge, Button, Card, CardHeader, Empty, ErrorNote, Input, Kpi, Link, Meter, Table, Td, Th, Tr, type Tone } from "@/components/ui";
import { useApi, type Project } from "@/lib/api";
import { actionError } from "@/lib/action-error";
import { href, setQuery, type Route } from "@/lib/router";
import { ago, num, pct, usd } from "@/lib/format";
import { cn } from "@/lib/utils";

type Key = keyof Project;
const NUMERIC: Key[] = ["laps", "merged", "laps_7d", "merged_7d", "issues_blocked", "tokens", "cost", "cost_7d"];
const SEGMENTS = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "paused", label: "Paused" },
  { id: "blocked", label: "Blocked" },
  { id: "idle", label: "Idle" },
] as const;

const stateOf = (r: Project) =>
  r.running ? "running" : r.paused ? "paused" : !r.onboarded ? "removed" : r.issues_blocked ? "blocked" : "idle";

function StateBadge({ r }: { r: Project }) {
  const state = stateOf(r);
  if (state === "running") return <Badge tone="info" dot>running</Badge>;
  if (state === "paused") return <Badge tone="warn" title={r.paused?.reason}>paused</Badge>;
  if (state === "blocked") return <Badge tone="bad">{r.issues_blocked} blocked</Badge>;
  if (state === "removed") return <Badge>removed</Badge>;
  return <Badge>idle</Badge>;
}

export function Projects({ route }: { route: Route }) {
  const { data, error } = useApi<{ rows: Project[] }>("api/projects", 30_000);
  const sort = (route.query.get("sort") ?? "last_lap") as Key;
  const order = route.query.get("order") ?? "desc";
  const [filter, setFilter] = useState("");
  const [segment, setSegment] = useState<(typeof SEGMENTS)[number]["id"]>("all");

  const counts = useMemo(() => {
    const rows = data?.rows ?? [];
    return Object.fromEntries(SEGMENTS.map((s) => [s.id, s.id === "all" ? rows.length : rows.filter((r) => stateOf(r) === s.id).length])) as Record<string, number>;
  }, [data]);

  const rows = useMemo(() => {
    const list = (data?.rows ?? [])
      .filter((r) => segment === "all" || stateOf(r) === segment)
      .filter((r) => !filter || r.slug.toLowerCase().includes(filter.toLowerCase()) || r.repo.toLowerCase().includes(filter.toLowerCase()));
    const dir = order === "asc" ? 1 : -1;
    return list.sort((a, b) => {
      const x = a[sort] ?? (NUMERIC.includes(sort) ? 0 : ""), y = b[sort] ?? (NUMERIC.includes(sort) ? 0 : "");
      return (x < y ? -1 : x > y ? 1 : 0) * dir;
    });
  }, [data, filter, segment, sort, order]);
  const onSort = (key: string) => setQuery({ sort: key, order: sort === key && order === "desc" ? "asc" : "desc" });
  const th = { sort, order, onSort };

  if (error && !data) return <ErrorNote>Could not load projects: {error}</ErrorNote>;
  return (
    <>
      <PageHeader title="Projects" description="Every onboarded repository, its lane, and how its laps are landing." />
      <Card>
        <div className="flex flex-col gap-2 border-b border-border/70 p-3 lg:flex-row lg:items-center">
          <label className="relative block w-full lg:w-72">
            <span className="sr-only">Filter projects</span>
            <Search aria-hidden className="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" />
            <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter projects…" className="pl-8" />
          </label>
          <div role="radiogroup" aria-label="Project state" className="flex flex-wrap items-center gap-0.5 rounded-sm bg-muted/30 p-0.5">
            {SEGMENTS.map((s) => (
              <button
                key={s.id}
                type="button"
                role="radio"
                aria-checked={segment === s.id}
                onClick={() => setSegment(s.id)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-sm px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                  segment === s.id ? "bg-card text-foreground shadow-card" : "text-muted-foreground hover:text-foreground"
                )}
              >
                {s.label}
                <span className="text-[10px] tabular text-muted-foreground/70">{counts[s.id] ?? 0}</span>
              </button>
            ))}
          </div>
          <span className="text-xs text-muted-foreground lg:ml-auto">{rows.length} shown</span>
        </div>

        <div className="hidden md:block">
          <Table>
            <thead>
              <tr>
                <Th sortKey="slug" {...th}>Project</Th>
                <Th sortKey="mode" {...th}>Lane</Th>
                <Th>State</Th>
                <Th sortKey="laps" {...th} align="right">Laps</Th>
                <Th sortKey="merged" {...th} className="w-36">Merged</Th>
                <Th sortKey="merged_7d" {...th} align="right">7d</Th>
                <Th sortKey="issues_blocked" {...th} align="right">Blocked</Th>
                <Th sortKey="cost_7d" {...th} align="right">Cost · 7d</Th>
                <Th sortKey="cost" {...th} align="right">Cost</Th>
                <Th sortKey="last_lap" {...th}>Last lap</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Tr key={r.repo} href={href(`/projects/${r.slug}`)}>
                  <Td>
                    <div className="flex items-center gap-2">
                      <Link href={href(`/projects/${r.slug}`)}>{r.slug}</Link>
                      {r.secrets?.missing?.length ? (
                        <Badge tone="warn" title={`missing secrets: ${r.secrets.missing.join(", ")}`}>
                          <KeyRound aria-hidden className="size-2.5" /> {r.secrets.missing.length}
                        </Badge>
                      ) : null}
                    </div>
                  </Td>
                  <Td className="text-muted-foreground">{r.mode ?? "—"}</Td>
                  <Td><StateBadge r={r} /></Td>
                  <Td align="right">{r.laps}</Td>
                  <Td>
                    <div className="flex items-center gap-2">
                      <Meter value={r.merged} max={Math.max(1, r.laps)} tone={r.laps && r.merged === r.laps ? "ok" : "info"} label={`${r.slug} merge rate`} />
                      <span className="w-9 text-right text-[11px] tabular text-muted-foreground">{pct(r.laps ? r.merged / r.laps : null)}</span>
                    </div>
                  </Td>
                  <Td align="right">{r.merged_7d}</Td>
                  <Td align="right" className={r.issues_blocked ? "text-bad" : undefined}>{r.issues_blocked}</Td>
                  <Td align="right">{usd(r.cost_7d)}</Td>
                  <Td align="right">{usd(r.cost)}</Td>
                  <Td className="text-muted-foreground">{ago(r.last_lap)}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </div>

        <div className="divide-y divide-border/60 md:hidden">
          {rows.map((r) => (
            <a key={r.repo} href={href(`/projects/${r.slug}`)} className="block px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{r.slug}</span>
                <StateBadge r={r} />
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                <span>{r.mode ?? "—"}</span>
                <span>· {r.laps} laps</span>
                <span>· {r.merged} merged ({pct(r.laps ? r.merged / r.laps : null)})</span>
                <span>· {usd(r.cost_7d)} 7d</span>
                <span>· last {ago(r.last_lap)}</span>
              </div>
              <div className="mt-2"><Meter value={r.merged} max={Math.max(1, r.laps)} tone="info" label={`${r.slug} merge rate`} /></div>
            </a>
          ))}
        </div>

        {data && rows.length === 0 && <Empty icon={<Boxes aria-hidden className="size-4" />}>No project matches.</Empty>}
      </Card>
    </>
  );
}


function ProjectActions({ p, reload }: { p: Project; reload: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [issue, setIssue] = useState("");
  const [prune, setPrune] = useState(false);
  const [force, setForce] = useState(false);

  const summarize = (kind: string, j: any): string => {
    if (kind === "tick") return j?.queued ? "tick queued — watch the laps list" : j?.skipped ?? "tick skipped";
    if (kind === "pause") return j?.paused ? "repo paused; in-flight laps finish, new ones are skipped" : "repo resumed";
    if (kind === "unblock") return j?.dropped ? `#${issue} unblocked` : j?.note ?? "no ledger row to drop";
    if (kind === "acceptance") return j?.ran ? `acceptance walk: ${j.summary ?? (j.pass ? "PASS" : "FAILED")}` : `not run: ${j?.reason ?? "unknown reason"}`;
    if (kind === "security") return j?.summary ?? "security scan finished";
    if (kind === "cleanup") return "cleanup finished — see the activity log";
    return "done";
  };

  const act = async (kind: string, body: Record<string, unknown> = {}) => {
    setBusy(kind);
    setMsg(null);
    try {
      const url = kind === "cleanup" ? "api/actions/cleanup" : `api/actions/${kind}`;
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(kind === "cleanup" ? {} : { slug: p.slug, ...body }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(actionError(j, r.status));
      setMsg({ tone: "ok", text: summarize(kind, j) });
      reload();
    } catch (e: any) {
      setMsg({ tone: "bad", text: String(e?.message ?? e) });
    } finally {
      setBusy(null);
    }
  };

  const confirmAct = (kind: string, prompt: string, body: Record<string, unknown> = {}) => {
    if (!window.confirm(prompt)) return;
    void act(kind, body);
  };

  return (
    <Card className="mb-4">
      <CardHeader
        title="Actions"
        icon={<Play className="size-3.5" />}
        description="The human control plane: every action goes through the daemon, writes a receipt, and is attributable from laps.log."
      />
      <div className="flex flex-wrap items-center gap-2 p-4">
        <Button
          disabled={!!busy}
          onClick={() =>
            confirmAct("pause", p.paused ? `Resume ${p.slug}? New ticks will claim work again.` : `Pause ${p.slug}? New laps stop; in-flight laps finish.`, {
              paused: !p.paused,
            })
          }
        >
          {p.paused ? <Play className="size-3.5" /> : <PauseCircle className="size-3.5" />}
          {p.paused ? "Resume" : "Pause"}
        </Button>
        <Button disabled={!!busy} onClick={() => confirmAct("tick", "Fire a tick now? This starts a lap and spends model tokens.")}>
          <Play className="size-3.5" /> {busy === "tick" ? "queueing…" : "Tick now"}
        </Button>
        <Button disabled={!!busy} onClick={() => confirmAct("acceptance", "Run the drain-time PRD acceptance walk now? It spends tokens and takes minutes.")}>
          <FlaskConical className="size-3.5" /> {busy === "acceptance" ? "running…" : "Acceptance walk"}
        </Button>
        <Button disabled={!!busy} onClick={() => confirmAct("security", "Run a penthera scan of merged main now? Findings may file issues.")}>
          <ShieldCheck className="size-3.5" /> {busy === "security" ? "scanning…" : "Security scan"}
        </Button>
        <Button variant="ghost" disabled={!!busy} onClick={() => confirmAct("cleanup", "Run fleet cleanup? It prunes caches, kills stale workers, reaps orphaned machines and reports disk.")}>
          <Wrench className="size-3.5" /> {busy === "cleanup" ? "cleaning…" : "Cleanup"}
        </Button>
      </div>
      <div className="flex flex-wrap items-end gap-2 border-t border-border/70 px-4 py-3">
        <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          Unblock issue
          <Input
            type="number"
            min={1}
            value={issue}
            placeholder="issue #"
            className="w-28"
            onChange={(e) => setIssue(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-1.5 pb-1.5 text-[11px] text-muted-foreground">
          <input type="checkbox" className="size-3.5 accent-info" checked={prune} onChange={(e) => setPrune(e.target.checked)} />
          prune (close PR + delete branch/worktree)
        </label>
        <label className="flex items-center gap-1.5 pb-1.5 text-[11px] text-muted-foreground" title="Only after verifying no lap is live">
          <input type="checkbox" className="size-3.5 accent-info" checked={force} onChange={(e) => setForce(e.target.checked)} />
          force (override the in-progress guard)
        </label>
        <Button
          variant="subtle"
          disabled={!!busy || !issue}
          onClick={() =>
            confirmAct(
              "unblock",
              `Unblock #${issue}?${prune ? " This also closes its PR and deletes its branch/worktree." : ""}${force ? " FORCE overrides the live-lap guard — verify the lap is dead first." : ""}`,
              { issue: Number(issue), prune, force }
            )
          }
        >
          <Unlock className="size-3.5" /> Unblock
        </Button>
      </div>
      {msg && (
        <div className="border-t border-border/70 px-4 py-2">
          <Badge tone={msg.tone} className="px-2 py-1">{msg.text}</Badge>
        </div>
      )}
    </Card>
  );
}

export function ProjectPage({ route, slug }: { route: Route; slug: string }) {
  const { data, error, reload } = useApi<{ rows: Project[] }>("api/projects", 30_000);
  const p = data?.rows.find((r) => r.slug === slug);
  if (error && !data) return <ErrorNote>Could not load {slug}: {error}</ErrorNote>;
  if (data && !p)
    return <Empty icon={<Boxes aria-hidden className="size-4" />}>No project named {slug}. <a className="text-info hover:underline" href="#/projects">Back to projects</a>.</Empty>;
  return (
    <>
      <PageHeader
        crumbs={[{ label: "Projects", href: "#/projects" }, { label: slug }]}
        title={slug}
        description={p && (
          <span className="flex flex-wrap items-center gap-2">
            <Link href={`https://github.com/${p.repo}`} external>{p.repo}</Link>
            {p.mode && <Badge>{p.mode}</Badge>}
            <StateBadge r={p} />
            <a className="text-xs hover:text-foreground" href={href("/activity", { slug })}>activity log →</a>
          </span>
        )}
        actions={
          p && (
            <>
              <a
                href={href(`/config/${slug}`)}
                className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-input bg-background px-2.5 text-xs font-medium transition-colors hover:border-border-strong hover:bg-muted"
              >
                Settings
              </a>
              <a
                href={`https://github.com/${p.repo}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-input bg-background px-2.5 text-xs font-medium transition-colors hover:border-border-strong hover:bg-muted"
              >
                GitHub
              </a>
            </>
          )
        }
      />
      {p?.paused && (
        <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-warn/30 bg-warn/[0.06] px-3 py-2.5 text-[13px]">
          <PauseCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-warn" />
          <div>
            <div className="font-medium text-warn">paused {ago(p.paused.at)}</div>
            <div className="text-muted-foreground">{p.paused.reason}</div>
          </div>
        </div>
      )}
      {p && <ProjectActions p={p} reload={reload} />}
      {p?.secrets?.missing?.length ? (
        <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-warn/30 bg-warn/[0.06] px-3 py-2.5 text-[13px]">
          <KeyRound aria-hidden className="mt-0.5 size-4 shrink-0 text-warn" />
          <div>
            <div className="font-medium text-warn">{p.secrets.missing.length} secret{p.secrets.missing.length === 1 ? "" : "s"} unset</div>
            <div className="font-mono text-xs text-muted-foreground">{p.secrets.missing.join(", ")}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">Ticks skip this repo until the names are set in <span className="font-mono">state/repos/{slug}/secrets.env</span>.</div>
          </div>
        </div>
      ) : null}
      {p && (
        <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Kpi label="Laps" value={p.laps} hint={`${p.laps_7d} in 7d`} />
          <Kpi label="Merged" value={p.merged} tone="text-ok" hint={`${p.merged_7d} in 7d`} />
          <Kpi label="Merge rate" value={pct(p.laps ? p.merged / p.laps : null)} />
          <Kpi label="Blocked issues" value={p.issues_blocked} tone={p.issues_blocked ? "text-bad" : undefined} hint={`${p.blocked_laps} blocked laps`} />
          <Kpi label="Cost · 7d" value={usd(p.cost_7d)} />
          <Kpi label="Cost · all" value={usd(p.cost)} hint={`${num(p.tokens)} tokens`} />
        </div>
      )}
      {p && p.issues_blocked > 0 && (
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-bad/25 bg-bad/[0.05] px-3 py-2 text-xs text-muted-foreground">
          <ShieldAlert aria-hidden className="size-4 text-bad" />
          {p.issues_blocked} blocked issue{p.issues_blocked === 1 ? "" : "s"} — open the laps list with the blocked filter to see the failure receipts.
        </div>
      )}
      <LapsTable route={route} repo={slug} />
    </>
  );
}

export function LapsPage({ route }: { route: Route }) {
  const { data } = useApi<{ rows: Project[] }>("api/projects", 60_000);
  const slugs = (data?.rows ?? []).map((r) => r.slug).sort();
  return (
    <>
      <PageHeader title="Laps" description="Every lap the factory ran. Search, filter, sort; open one to read its sessions." />
      <LapsTable route={route} slugs={slugs} />
    </>
  );
}
