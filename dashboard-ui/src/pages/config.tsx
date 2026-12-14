import { useEffect, useState } from "react";
import { ArrowLeft, FileJson, FlaskConical, Save, ShieldCheck } from "lucide-react";
import { PageHeader } from "@/components/shell";
import { Badge, Button, Card, CardHeader, Empty, ErrorNote, type Tone } from "@/components/ui";
import { useApi, type ConfigResponse, type ScenarioLintResponse, type ScenarioResponse } from "@/lib/api";
import { href } from "@/lib/router";
import { settingsDiff } from "@/lib/settings-diff";

/** The safe config subset the scoped dashboard key may write (mirrors
 *  SETTINGS_PATCH_ALLOW in src/factoryd.ts). env/pi/trusted_authors/secrets and
 *  full model assignments stay operator-only or use their narrow routes. */
const SETTINGS_KEYS = [
  "limits",
  "secrets_stages",
  "scheduling",
  "acceptance",
  "quality",
  "timeouts",
  "attempts",
  "skip_labels",
  "discoveries",
  "ui",
];

const textarea =
  "min-h-64 w-full rounded-sm border border-input bg-background px-2.5 py-2 font-mono text-xs text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground/50 hover:border-border-strong focus-visible:border-ring/60 focus-visible:ring-2 focus-visible:ring-ring/30";

async function request<T>(url: string, method: string, body: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j as T;
}

export function ConfigPage({ slug }: { slug: string }) {
  const { data, error, reload } = useApi<ConfigResponse>(`api/config?slug=${encodeURIComponent(slug)}`);
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data && data.slug === slug) setText(JSON.stringify(data.config, null, 2));
  }, [data, slug]);

  const saveConfig = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config must be a JSON object");
      const current = data && data.slug === slug ? (data.config as Record<string, unknown>) : {};
      // a deep diff, not the whole subtree: the daemon deep-merges objects,
      // so a key deleted in the textarea must arrive as an explicit null
      const patch = settingsDiff(current, parsed, SETTINGS_KEYS);
      const dropped = Object.keys(parsed).filter((k) => !SETTINGS_KEYS.includes(k));
      if (Object.keys(patch).length === 0) throw new Error("no changes to save");
      const r = await request<{ config: unknown; warnings?: string[] }>("api/settings", "POST", { slug, patch });
      setMsg({
        tone: r.warnings?.length ? "warn" : "ok",
        text: `settings saved${dropped.length ? ` (read-only, not sent: ${dropped.join(", ")})` : ""}${r.warnings?.length ? ` — ${r.warnings[0]}` : ""}`,
      });
      if (r.config) setText(JSON.stringify(r.config, null, 2));
      reload();
    } catch (e: any) {
      setMsg({ tone: "bad", text: String(e?.message ?? e) });
    } finally {
      setBusy(false);
    }
  };

  if (error && !data) return <ErrorNote>Could not load {slug}: {error}</ErrorNote>;

  return (
    <>
      <PageHeader
        crumbs={[
          { label: "Projects", href: href("/projects") },
          { label: slug, href: href(`/projects/${slug}`) },
          { label: "Settings" },
        ]}
        title={`Settings · ${slug}`}
        description="Advanced repo settings and the stored acceptance scenarios. The full config is shown for reference; only the safe settings subset is writable here. Scenarios can be linted but saving them is operator-only. The files live outside the product repo and are never shown to the implementing agent."
        actions={
          <a
            href={href(`/projects/${slug}`)}
            className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-input bg-background px-2.5 text-xs font-medium transition-colors hover:border-border-strong hover:bg-muted"
          >
            <ArrowLeft className="size-3.5" /> Back to project
          </a>
        }
      />

      <Card className="mb-4">
        <CardHeader
          title="Config"
          icon={<FileJson className="size-3.5" />}
          description={`Effective config JSON. Saves a deep diff: a key you delete is sent as null (the daemon deep-merges, so omission would keep it). Keys that require a value (e.g. limits.daily_attempts) reject null — type the default value instead. Writable from the dashboard: ${SETTINGS_KEYS.join(", ")}. Everything else is read-only here (models use Assignments; env/pi/trusted_authors/secrets are operator-only).`}
        />
        <div className="p-4">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
            className={textarea}
            aria-label="Repo config JSON"
          />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {msg ? <Badge tone={msg.tone} className="px-2 py-1">{msg.text}</Badge> : "Validated before write; a rejected patch changes nothing."}
            </span>
            <Button variant="subtle" disabled={busy || !text} onClick={saveConfig}>
              <Save className="size-3.5" /> {busy ? "saving…" : "Save config"}
            </Button>
          </div>
        </div>
      </Card>

      <ScenarioEditor slug={slug} />
    </>
  );
}

function ScenarioEditor({ slug }: { slug: string }) {
  const [kind, setKind] = useState<"runtime" | "holdout">("runtime");
  const { data, error } = useApi<ScenarioResponse>(
    `api/scenario?slug=${encodeURIComponent(slug)}&kind=${kind}`
  );
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const current = data && data.slug === slug && data.kind === kind ? data : null;
  useEffect(() => {
    if (current) setText(JSON.stringify(current.scenario, null, 2));
    else setText("");
  }, [current, slug, kind]);
  useEffect(() => {
    setMsg(null);
    setText("");
  }, [kind]);

  const lint = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await request<ScenarioLintResponse>("api/scenario/lint", "POST", { slug, kind, content: text });
      setMsg({ tone: r.warnings.length ? "warn" : "ok", text: `lint ok${r.warnings.length ? ` — ${r.warnings.join("; ")}` : ""}` });
    } catch (e: any) {
      setMsg({ tone: "bad", text: String(e?.message ?? e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="Acceptance scenarios"
        icon={<FlaskConical className="size-3.5" />}
        description="The black-box probes the verify stage runs. The runtime scenario is the basic contract; the holdout is adversarial and uses the second reserved port."
        action={
          <div className="flex gap-1.5">
            <Button active={kind === "runtime"} onClick={() => setKind("runtime")}>Runtime</Button>
            <Button active={kind === "holdout"} onClick={() => setKind("holdout")}>Holdout</Button>
          </div>
        }
      />
      {error && !current ? (
        <div className="p-4"><ErrorNote>{error}</ErrorNote></div>
      ) : !current ? (
        <Empty>reading the {kind} scenario…</Empty>
      ) : (
        <div className="p-4">
          <div className="mb-2 flex items-start gap-2 rounded-md border border-warn/30 bg-warn/[0.06] px-2.5 py-2 text-[11px] text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-warn" />
            Never paste these probes into an issue, a prompt or the product repo — the agent must not tune against its own acceptance.
          </div>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
            className={textarea}
            aria-label={`${kind} scenario JSON`}
          />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {msg ? <Badge tone={msg.tone} className="px-2 py-1">{msg.text}</Badge> : `Editing ${kind}.json`}
            </span>
            <div className="flex gap-2">
              <Button variant="ghost" disabled={busy || !text} onClick={lint}>Lint</Button>
              <span className="self-center text-[11px] text-muted-foreground">Saving requires the operator key/CLI.</span>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
