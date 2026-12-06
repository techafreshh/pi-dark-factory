import { useState } from "react";
import { Check, Copy, ExternalLink, GitBranch } from "lucide-react";
import { StagePipeline } from "@/components/console/stage-pipeline";
import { PageHeader } from "@/components/shell";
import { SessionView } from "@/components/session-view";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { Badge, Button, Card, CardHeader, Empty, ErrorNote, EXIT_TONE, Link, StatusBadge, Table, Td, Th, Tr } from "@/components/ui";
import { useApi, type Artifact, type LapDetail } from "@/lib/api";
import { href, setQuery, type Route } from "@/lib/router";
import { bytes, dur, num, usd, when } from "@/lib/format";
import { cn } from "@/lib/utils";

function PlanCard({ plan }: { plan: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(plan);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };
  return (
    <Card>
      <CardHeader
        title="plan.md"
        description="The issue's latest plan, as written by the planner."
        action={
          <Button variant="ghost" onClick={copy} aria-label="Copy plan">
            {copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
            {copied ? "copied" : "copy"}
          </Button>
        }
      />
      <div className="p-4">
        <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-background/60 p-3 font-mono text-xs leading-relaxed text-foreground/85">{plan}</pre>
      </div>
    </Card>
  );
}

export function LapPage({ route, id }: { route: Route; id: number }) {
  const { data: d, error } = useApi<LapDetail>(`api/laps/${id}`, 15_000);
  const tab = route.query.get("tab") ?? "session";
  if (error && !d) return <ErrorNote>Could not load lap {id}: {error}</ErrorNote>;
  if (!d) return <div className="text-sm text-muted-foreground">loading lap…</div>;
  const { lap } = d;
  const slug = lap.slug ?? lap.repo;

  // every session file this lap touched, in stage order, then unclaimed ones
  const files: { a: Artifact; label: string }[] = [];
  for (const s of d.stages) if (s.artifact) files.push({ a: s.artifact, label: `${s.stage} · attempt ${s.attempt}` });
  for (const a of d.extra_artifacts) files.push({ a, label: a.stage ? `${a.stage} · attempt ${a.attempt}` : "session" });
  const file = route.query.get("file") ?? files[0]?.a.file ?? null;
  const duration = lap.ended_at ? (Date.parse(lap.ended_at) - Date.parse(lap.started_at)) / 1000 : (Date.now() - Date.parse(lap.started_at)) / 1000;
  const totals = d.stages.reduce((t, s) => ({ i: t.i + (s.input_tokens ?? 0), o: t.o + (s.output_tokens ?? 0), c: t.c + (s.cost ?? 0) }), { i: 0, o: 0, c: 0 });
  const failing = lap.status !== "merged" && lap.status !== "running";

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Projects", href: "#/projects" }, { label: slug, href: href(`/projects/${slug}`) }, { label: `Lap ${lap.id}` }]}
        title={<><span className="mr-2 font-mono text-muted-foreground">#{lap.issue_number}</span>{lap.title ?? "untitled issue"}</>}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <StatusBadge status={lap.status} />
            <span>started {when(lap.started_at)}</span>
            <span>{lap.ended_at ? "took" : "running for"} {dur(duration)}</span>
            <span>{d.stages.length} stages · {num(totals.i + totals.o)} tokens · {usd(totals.c)}</span>
            {lap.branch && <span className="inline-flex items-center gap-1 font-mono text-xs"><GitBranch aria-hidden className="size-3" />{lap.branch}</span>}
            <Link href={`https://github.com/${lap.repo}/issues/${lap.issue_number}`} external>issue <ExternalLink aria-hidden className="inline size-3" /></Link>
            {lap.pr && <Link href={`https://github.com/${lap.repo}/pull/${lap.pr}`} external>PR #{lap.pr} <ExternalLink aria-hidden className="inline size-3" /></Link>}
          </span>
        }
      />

      {lap.detail && failing && (
        <div className="mb-4 rounded-lg border border-bad/30 bg-bad/[0.06] px-3 py-2.5">
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-bad">last error</div>
          <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-muted-foreground">{lap.detail}</pre>
        </div>
      )}

      {d.issue_laps.length > 1 && (
        <div className="mb-4 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          Laps of this issue:
          {d.issue_laps.map((l) => (
            <a key={l.id} href={href(`/laps/${l.id}`)} aria-current={l.id === lap.id ? "page" : undefined}
              className={cn("rounded-sm border px-1.5 py-0.5 font-mono transition-colors hover:text-foreground", l.id === lap.id ? "border-ring/60 bg-ring/10 text-foreground" : "border-border")}>
              {l.id} <span className="font-sans">{l.status}</span>
            </a>
          ))}
        </div>
      )}

      <div className="mb-4 grid gap-4 xl:grid-cols-[1.1fr_1.4fr]">
        <StagePipeline
          stages={d.stages}
          title="Stage pipeline"
          description={`${d.stages.length} stage run${d.stages.length === 1 ? "" : "s"} · plan → implement → review`}
          onSelect={(s) => s.artifact && setQuery({ file: s.artifact.file, tab: "session" })}
        />
        <Card>
          <CardHeader title="Stages" description="Every agent stage, with its model, exit, tokens and cost. Click a row with a session." />
          {d.stages.length === 0 ? <Empty>This lap recorded no stages.</Empty> : (
            <Table className={cn("hidden md:block", d.stages.length > 8 && "max-h-[360px] overflow-y-auto")}>
              <thead><tr><Th>Stage</Th><Th align="right">Attempt</Th><Th>Model</Th><Th>Exit</Th><Th align="right">Duration</Th><Th align="right">Tokens</Th><Th align="right">Cost</Th><Th>Session</Th></tr></thead>
              <tbody>
                {d.stages.map((s) => {
                  const selected = s.artifact && s.artifact.file === file;
                  const fallback = s.tried && s.tried.length > 1;
                  return (
                    <Tr key={s.id} className={cn(selected && "bg-muted/60")}
                      onClick={s.artifact ? () => setQuery({ file: s.artifact!.file, tab: "session" }) : undefined}>
                      <Td className="font-medium">{s.stage}</Td>
                      <Td align="right">{s.attempt}</Td>
                      <Td className="max-w-[170px] truncate font-mono text-xs text-muted-foreground" title={s.model}>
                        {s.model}
                        {fallback && (
                          <div className="mt-0.5 flex flex-wrap gap-1">
                            {s.tried!.map((t, i) => <Badge key={i} tone={t.outcome === "ok" ? "ok" : "bad"} title={t.error}>{t.model.split("/").pop()}</Badge>)}
                          </div>
                        )}
                      </Td>
                      <Td title={s.error ?? undefined}><Badge tone={EXIT_TONE(s.exit)} dot={s.exit === null}>{s.exit ?? "running"}</Badge></Td>
                      <Td align="right">{dur(s.duration_s)}</Td>
                      <Td align="right">{num((s.input_tokens ?? 0) + (s.output_tokens ?? 0))}</Td>
                      <Td align="right">{usd(s.cost)}</Td>
                      <Td>{s.artifact ? <span className={cn("text-xs", selected ? "text-foreground" : "text-info")}>{selected ? "▸ viewing" : "view"} · {bytes(s.artifact.bytes)}</span> : <span className="text-xs text-muted-foreground">—</span>}</Td>
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
          )}
          <div className="divide-y divide-border/60 md:hidden">
            {d.stages.map((s) => {
              const selected = s.artifact && s.artifact.file === file;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={s.artifact ? () => setQuery({ file: s.artifact!.file, tab: "session" }) : undefined}
                  className={cn("block w-full px-4 py-2.5 text-left outline-none transition-colors hover:bg-muted/40 focus-visible:bg-muted/50", selected && "bg-muted/60")}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium">{s.stage}{s.attempt > 1 ? ` · attempt ${s.attempt}` : ""}</span>
                    <Badge tone={EXIT_TONE(s.exit)} dot={s.exit === null}>{s.exit ?? "running"}</Badge>
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                    <span className="max-w-[220px] truncate font-mono">{s.model}</span>
                    <span>{dur(s.duration_s)}</span>
                    <span>{num((s.input_tokens ?? 0) + (s.output_tokens ?? 0))} tokens</span>
                    <span>{usd(s.cost)}</span>
                    {s.artifact && <span className="text-info">{selected ? "viewing" : "view session"}</span>}
                  </div>
                </button>
              );
            })}
          </div>
        </Card>
      </div>

      <Tabs value={tab} onValueChange={(v) => setQuery({ tab: v === "session" ? null : v })} variant="underline">
        <TabsList>
          <TabsTrigger value="session">Session</TabsTrigger>
          <TabsTrigger value="plan">Plan</TabsTrigger>
          <TabsTrigger value="files">Files ({files.length})</TabsTrigger>
        </TabsList>
        <TabsContent value="session" className="pt-4">
          {tab === "session" && (file && lap.slug ? <SessionView key={file} slug={lap.slug} issue={lap.issue_number} file={file} /> : (
            <Empty>No session file survives for this lap. Machine stage files are named by attempt, so a later lap of the same issue overwrites them.</Empty>
          ))}
        </TabsContent>
        <TabsContent value="plan" className="pt-4">
          {tab === "plan" && (d.plan ? <PlanCard plan={d.plan} /> : <Empty>No plan.md for this issue.</Empty>)}
          {tab === "plan" && <p className="mt-2 text-xs text-muted-foreground">plan.md holds the issue's latest plan, which may come from a later lap.</p>}
        </TabsContent>
        <TabsContent value="files" className="pt-4">
          {tab === "files" && (
            <Card>
              {files.length === 0 ? <Empty>No session files matched this lap.</Empty> : (
                <Table>
                  <thead><tr><Th>File</Th><Th>Stage</Th><Th>Kind</Th><Th>Written</Th><Th align="right">Size</Th></tr></thead>
                  <tbody>
                    {files.map(({ a, label }) => (
                      <Tr key={a.file} onClick={() => setQuery({ file: a.file, tab: null })} className={cn(a.file === file && "bg-muted/60")}>
                        <Td className="font-mono text-xs">{a.file}</Td>
                        <Td>{label}</Td>
                        <Td className="text-muted-foreground">{a.kind}</Td>
                        <Td className="text-muted-foreground">{when(a.ended)}</Td>
                        <Td align="right">{bytes(a.bytes)}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </Card>
          )}
        </TabsContent>
      </Tabs>
    </>
  );
}
