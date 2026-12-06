import { useEffect, useMemo, useState } from "react";
import { Activity, Check, CircleAlert, Copy, Info, Pause, Play, Search, X } from "lucide-react";
import { PageHeader } from "@/components/shell";
import { Badge, Button, Card, Empty, ErrorNote, Input, Select } from "@/components/ui";
import { useApi, type Project } from "@/lib/api";
import { setQuery, type Route } from "@/lib/router";
import { cn } from "@/lib/utils";

const LINE_RE = /^\[([^\]]+)\] (?:\[([^\]]+)\] )?(.*)$/;
type Level = "error" | "success" | "info" | "neutral";
const levelOf = (msg: string): Level =>
  /BLOCKED|failed|ERROR|BILLING HOLD|provider_error|timed out/i.test(msg)
    ? "error"
    : /merged|verify green|opened PR|succeeded|passed/i.test(msg)
      ? "success"
      : /attempt \d+\/|lap #|tick|scheduler|slot/i.test(msg)
        ? "info"
        : "neutral";
const TONE: Record<Level, { text: string; edge: string; icon: typeof CircleAlert | null }> = {
  error: { text: "text-bad", edge: "border-l-bad/70 bg-bad/[0.035]", icon: CircleAlert },
  success: { text: "text-ok", edge: "border-l-ok/60", icon: Check },
  info: { text: "text-info", edge: "border-l-info/40", icon: Info },
  neutral: { text: "text-foreground/75", edge: "border-l-transparent", icon: null },
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const re = new RegExp(`(${escapeRe(q)})`, "ig");
  return (
    <>
      {text.split(re).map((part, i) =>
        part.toLowerCase() === q.toLowerCase() ? <mark key={i} className="rounded-sm bg-warn/30 px-0.5 text-foreground">{part}</mark> : <span key={i}>{part}</span>
      )}
    </>
  );
}

const LEVELS = [
  { id: "all", label: "All" },
  { id: "error", label: "Errors" },
  { id: "success", label: "Landed" },
  { id: "info", label: "Laps" },
] as const;

export function ActivityPage({ route }: { route: Route }) {
  const slug = route.query.get("slug") ?? "";
  const q = route.query.get("q") ?? "";
  const [text, setText] = useState(q);
  const [level, setLevel] = useState<(typeof LEVELS)[number]["id"]>("all");
  const [paused, setPaused] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    setText(q);
  }, [q]);
  useEffect(() => {
    if (text === q) return;
    const t = setTimeout(() => setQuery({ q: text }), 300);
    return () => clearTimeout(t);
  }, [text, q]);
  const { data: projects } = useApi<{ rows: Project[] }>("api/projects", 60_000);
  const { data, error } = useApi<{ lines: string[] }>(`api/activity?${new URLSearchParams({ limit: "500", ...(slug ? { slug } : {}), ...(q ? { q } : {}) })}`, paused ? 0 : 10_000);

  const lines = useMemo(() => (data?.lines ?? []).slice().reverse(), [data]);
  const visible = useMemo(() => lines.filter((l) => level === "all" || levelOf(l) === level), [lines, level]);
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: lines.length, error: 0, success: 0, info: 0 };
    for (const l of lines) c[levelOf(l)] = (c[levelOf(l)] ?? 0) + 1;
    return c;
  }, [lines]);

  const copy = async (line: string) => {
    try {
      await navigator.clipboard.writeText(line);
      setCopied(line);
      setTimeout(() => setCopied(null), 1200);
    } catch {}
  };

  return (
    <>
      <PageHeader
        title="Activity"
        description="The factory's receipts (laps.log), newest first. Color marks the event class; the project filter is a link you can share."
      />
      <Card>
        <div className="sticky top-12 z-20 space-y-2 border-b border-border/70 bg-card/95 p-3 backdrop-blur">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <label className="relative w-full sm:w-72">
              <span className="sr-only">Search activity</span>
              <Search aria-hidden className="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" />
              <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Search receipts…" className="pl-8" />
            </label>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Project
              <Select value={slug} onChange={(e) => setQuery({ slug: e.target.value })}>
                <option value="">all</option>
                {(projects?.rows ?? []).map((p) => p.slug).sort().map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </label>
            <div role="radiogroup" aria-label="Receipt level" className="flex items-center gap-0.5 rounded-sm bg-muted/30 p-0.5">
              {LEVELS.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  role="radio"
                  aria-checked={level === l.id}
                  onClick={() => setLevel(l.id)}
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-[11px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                    level === l.id ? "bg-card text-foreground shadow-card" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {l.label}
                  <span className={cn("tabular text-[10px]", l.id === "error" && counts.error ? "text-bad" : "text-muted-foreground/70")}>{counts[l.id] ?? 0}</span>
                </button>
              ))}
            </div>
            <Button variant={paused ? "subtle" : "ghost"} onClick={() => setPaused(!paused)} className="sm:ml-auto" aria-pressed={paused}>
              {paused ? <Play className="size-3.5" aria-hidden /> : <Pause className="size-3.5" aria-hidden />}
              {paused ? "resume" : "pause"}
            </Button>
          </div>
          {(q || level !== "all") && (
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <span>showing {visible.length} of {lines.length}</span>
              <button type="button" onClick={() => { setLevel("all"); setQuery({ q: null }); }} className="inline-flex items-center gap-1 rounded-sm hover:text-foreground">
                <X className="size-3" aria-hidden /> clear
              </button>
              {paused && <Badge tone="warn">paused</Badge>}
            </div>
          )}
        </div>
        {error && <div className="p-3"><ErrorNote>{error}</ErrorNote></div>}
        <ol className="max-h-[75vh] overflow-y-auto p-2 font-mono text-[11.5px] leading-relaxed">
          {visible.map((l, i) => {
            const m = LINE_RE.exec(l);
            const msg = m?.[3] ?? l;
            const lv = levelOf(msg);
            const meta = TONE[lv];
            const Icon = meta.icon;
            return (
              <li key={`${i}-${l.slice(0, 24)}`} className={cn("group flex gap-2 rounded-sm border-l-2 px-2 py-1 transition-colors hover:bg-muted/40", meta.edge)}>
                <time className="w-[110px] shrink-0 whitespace-nowrap pt-0.5 text-[10px] tabular text-muted-foreground/70">
                  {m ? new Date(m[1]).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) : ""}
                </time>
                {Icon ? <Icon aria-hidden className={cn("mt-0.5 size-3.5 shrink-0", meta.text)} /> : <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/30" />}
                <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                  {m?.[2] && <a href={`#/projects/${m[2]}`} className="shrink-0 text-info hover:underline">{m[2]}</a>}
                  <span className={cn("min-w-0 break-words", meta.text)}><Highlight text={msg} query={text} /></span>
                </div>
                <button
                  type="button"
                  onClick={() => copy(l)}
                  aria-label="Copy receipt"
                  className="mt-0.5 hidden shrink-0 rounded-sm p-1 text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring group-hover:block"
                >
                  {copied === l ? <Check className="size-3 text-ok" /> : <Copy className="size-3" />}
                </button>
              </li>
            );
          })}
          {data && visible.length === 0 && <li className="p-6 text-center text-muted-foreground"><Empty icon={<Activity aria-hidden className="size-4" />}>No receipts match.</Empty></li>}
        </ol>
      </Card>
    </>
  );
}
