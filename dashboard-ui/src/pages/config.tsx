import { useEffect, useState } from "react";
import { ArrowLeft, FileJson, FlaskConical, Save, ShieldCheck } from "lucide-react";
import { PageHeader } from "@/components/shell";
import { Badge, Button, Card, CardHeader, Empty, ErrorNote, type Tone } from "@/components/ui";
import { useApi, type ConfigResponse, type ScenarioLintResponse, type ScenarioResponse } from "@/lib/api";
import { href } from "@/lib/router";

/** Mirrors CONFIG_PATCH_ALLOW in src/ops.ts — repo identity and origin_url
 *  are not patchable; everything here is validated server-side before write. */
const CONFIG_KEYS = [
  "models",
  "env",
  "timeouts",
  "merge",
  "default_branch",
  "attempts",
  "skip_labels",
  "trusted_authors",
  "secrets",
  "secrets_stages",
  "pi",
  "discoveries",
  "limits",
  "scheduling",
  "acceptance",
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
      const patch = Object.fromEntries(Object.entries(parsed).filter(([k]) => CONFIG_KEYS.includes(k)));
      const dropped = Object.keys(parsed).filter((k) => !CONFIG_KEYS.includes(k));
      if (Object.keys(patch).length === 0) throw new Error(`nothing to save — allowed keys: ${CONFIG_KEYS.join(", ")}`);
      const r = await request<{ config: unknown; warnings?: string[] }>("api/config", "POST", { slug, patch });
      setMsg({
        tone: r.warnings?.length ? "warn" : "ok",
        text: `config saved${dropped.length ? ` (dropped non-patchable: ${dropped.join(", ")})` : ""}${r.warnings?.length ? ` — ${r.warnings[0]}` : ""}`,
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
        description="Advanced repo config and the stored acceptance scenarios. The daemon validates every write; the scenario files live outside the product repo and are never shown to the implementing agent."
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
          description={`Effective config JSON. The patch deep-merges; set a key to null to clear it. Only ${CONFIG_KEYS.join(", ")} are writable.`}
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
  const { data, error, reload } = useApi<ScenarioResponse>(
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
      const r = await request<ScenarioLintResponse>("api/scenario", "PUT", { slug, kind, content: text, lint: true });
      setMsg({ tone: r.warnings.length ? "warn" : "ok", text: `lint ok${r.warnings.length ? ` — ${r.warnings.join("; ")}` : ""}` });
    } catch (e: any) {
      setMsg({ tone: "bad", text: String(e?.message ?? e) });
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await request<{ ok: boolean }>("api/scenario", "PUT", { slug, kind, content: text });
      setMsg({ tone: "ok", text: `${kind}.json saved` });
      reload();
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
              <Button variant="subtle" disabled={busy || !text} onClick={save}>
                <Save className="size-3.5" /> {busy ? "saving…" : "Save scenario"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
