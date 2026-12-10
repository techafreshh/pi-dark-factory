import { useState } from "react";
import { Cpu, KeyRound, Plus, RefreshCw, ShieldCheck, Trash2, X } from "lucide-react";
import { Assignments } from "@/components/models/assignments";
import { PageHeader } from "@/components/shell";
import { Badge, Button, Card, CardHeader, Empty, ErrorNote, Input, Select, Table, Td, Th, Tr, type Tone } from "@/components/ui";
import { useApi, type ModelProvider, type ModelSmokeResult, type ModelsResponse } from "@/lib/api";
import { href } from "@/lib/router";

type KeyMode = "inline" | "env";
type ThinkingPreset = "none" | "standard" | "deep" | "all";

interface DraftModel {
  id: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
  thinking: ThinkingPreset;
  /** true once the preset select changes — an untouched custom
   *  thinkingLevelMap must round-trip verbatim from `extra` */
  thinkingDirty: boolean;
  /** fields the form doesn't edit (cost, input, display name, future knobs) —
   *  kept so an edit never silently drops them */
  extra: Record<string, unknown>;
}
interface Draft {
  /** true when the form opened from an existing provider (the id is fixed) */
  editing: boolean;
  id: string;
  name: string;
  baseUrl: string;
  api: string;
  keyMode: KeyMode;
  apiKey: string;
  apiKeyEnv: string;
  models: DraftModel[];
}

const KEY_TONE: Record<string, Tone> = { inline: "ok", env: "violet", missing: "bad" };
const KEY_LABEL: Record<string, string> = { inline: "inline key", env: "env key", missing: "no key" };

const THINKING_MAP: Record<Exclude<ThinkingPreset, "none">, Record<string, string | null>> = {
  standard: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
  deep: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
  all: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};

const emptyModel = (): DraftModel => ({ id: "", contextWindow: "", maxTokens: "", reasoning: false, thinking: "standard", thinkingDirty: true, extra: {} });
const emptyDraft = (): Draft => ({
  editing: false,
  id: "",
  name: "",
  baseUrl: "",
  api: "openai-completions",
  keyMode: "inline",
  apiKey: "",
  apiKeyEnv: "",
  models: [emptyModel()],
});

function presetFor(p: ModelProvider): ThinkingPreset {
  const s = p.models[0]?.thinking?.supported ?? [];
  if (s.includes("minimal") || s.includes("max")) return "all";
  if (s.includes("xhigh")) return "deep";
  if (s.length > 0) return "standard";
  return "none";
}

function draftFor(p: ModelProvider): Draft {
  return {
    editing: true,
    id: p.name,
    name: p.displayName ?? "",
    baseUrl: p.baseUrl,
    api: p.api,
    keyMode: p.keySource === "env" ? "env" : "inline",
    apiKey: "",
    apiKeyEnv: p.keyEnv ?? "",
    models: p.models.map((m) => {
      const extra: Record<string, unknown> = { ...m };
      // thinkingLevelMap stays in extra so an untouched custom map survives
      for (const k of ["id", "contextWindow", "maxTokens", "reasoning", "thinking"]) delete extra[k];
      return {
        id: m.id,
        contextWindow: m.contextWindow !== undefined ? String(m.contextWindow) : "",
        maxTokens: m.maxTokens !== undefined ? String(m.maxTokens) : "",
        reasoning: m.reasoning,
        thinking: presetFor({ ...p, models: [m] }),
        thinkingDirty: false,
        extra,
      };
    }),
  };
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err: any = new Error(j?.error ?? `HTTP ${r.status}`);
    err.detail = j?.detail;
    throw err;
  }
  return j as T;
}

export function ModelsPage() {
  const { data, error, reload } = useApi<ModelsResponse>("api/models");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [details, setDetails] = useState<ModelSmokeResult[]>([]);
  const [tested, setTested] = useState<Record<string, ModelSmokeResult>>({});

  if (error && !data) return <ErrorNote>Models failed to load: {error}</ErrorNote>;
  if (!data) return <div className="text-sm text-muted-foreground">reading the model roster…</div>;

  const startAdd = () => {
    setDraft(emptyDraft());
    setMsg(null);
    setDetails([]);
  };

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setMsg(null);
    setDetails([]);
    try {
      if (!draft.editing && draft.keyMode !== "inline")
        throw new Error("a new provider from the dashboard needs an inline API key — env references use the operator key");
      if (!draft.editing && !draft.apiKey.trim()) throw new Error("a new provider needs a literal API key");
      const models = draft.models
        .filter((m) => m.id.trim())
        .map((m) => {
          const out: Record<string, unknown> = { ...m.extra, id: m.id.trim() };
          if (m.contextWindow) out.contextWindow = Number(m.contextWindow);
          if (m.maxTokens) out.maxTokens = Number(m.maxTokens);
          if (m.reasoning) out.reasoning = true;
          // rewrite the map ONLY when the preset select changed: the roster's
          // raw map may be custom (e.g. { high: "xhigh" }) and the three
          // presets cannot express it
          if (m.thinkingDirty) {
            if (m.thinking === "none") delete out.thinkingLevelMap;
            else out.thinkingLevelMap = THINKING_MAP[m.thinking];
          }
          return out;
        });
      const body: Record<string, unknown> = {
        id: draft.id.trim(),
        name: draft.name.trim() || undefined,
        baseUrl: draft.baseUrl.trim(),
        api: draft.api.trim(),
        models,
        smoke: true,
      };
      if (draft.keyMode === "inline" && draft.apiKey) body.apiKey = draft.apiKey;
      if (draft.keyMode === "env" && draft.apiKeyEnv.trim()) body.apiKeyEnv = draft.apiKeyEnv.trim();
      const saved = await post<{ ok: boolean; smoke?: ModelSmokeResult[] }>("api/models/providers", body);
      setMsg({ tone: "ok", text: `${draft.id.trim()} saved${saved.smoke?.length ? ` — ${saved.smoke.filter((s) => s.ok).length}/${saved.smoke.length} model(s) smoked` : ""}` });
      setDraft(null);
      reload();
    } catch (e: any) {
      setMsg({ tone: "bad", text: String(e?.message ?? e) });
      setDetails(Array.isArray(e?.detail?.smoke) ? e.detail.smoke : []);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (p: ModelProvider) => {
    if (!window.confirm(`Remove provider "${p.name}"? This is refused while a repo config still routes to it.`)) return;
    setMsg(null);
    setDetails([]);
    try {
      const r = await fetch(`api/models/providers/${encodeURIComponent(p.name)}`, { method: "DELETE" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
      setMsg({ tone: "ok", text: `provider ${p.name} removed` });
      if (draft?.id === p.name) setDraft(null);
      reload();
    } catch (e: any) {
      setMsg({ tone: "bad", text: String(e?.message ?? e) });
    }
  };

  const test = async (p: ModelProvider, model: string) => {
    const key = `${p.name}/${model}`;
    setTested((prev) => ({ ...prev, [key]: { ok: false, provider: p.name, model, latency_ms: 0, error: "testing…" } }));
    try {
      const r = await post<ModelSmokeResult>("api/models/smoke", { provider: p.name, model });
      setTested((prev) => ({ ...prev, [key]: r }));
    } catch (e: any) {
      setTested((prev) => ({ ...prev, [key]: { ok: false, provider: p.name, model, latency_ms: 0, error: String(e?.message ?? e) } }));
    }
  };

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Overview", href: href("/") }, { label: "Models" }]}
        title="Models"
        description={
          <span>
            The factory-wide provider roster pi routes every stage through. Saves validate and <strong>smoke every model</strong> through a
            candidate roster before the live <code>models.json</code> is swapped; keys are write-only.
          </span>
        }
        actions={
          <>
            <Button onClick={reload} variant="ghost" aria-label="Refresh roster"><RefreshCw className="size-3.5" /> Refresh</Button>
            <Button onClick={startAdd}><Plus className="size-3.5" /> Add provider</Button>
          </>
        }
      />

      {msg && <div className="mb-4"><Badge tone={msg.tone} className="px-2 py-1">{msg.text}</Badge></div>}
      {details.length > 0 && (
        <Card className="mb-4 border-bad/30">
          <CardHeader title="Smoke results" description="Nothing was written — fix the last error and save again." />
          <div className="divide-y divide-border/60 text-sm">
            {details.map((d) => (
              <div key={`${d.provider}/${d.model}`} className="flex items-center justify-between gap-3 px-4 py-2">
                <span className="font-mono text-xs">{d.provider}/{d.model}{d.thinking ? `:${d.thinking}` : ""}</span>
                <span className={d.ok ? "text-ok" : "text-bad"}>{d.ok ? "ok" : d.error}</span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {draft && (
        <Card className="mb-4">
          <CardHeader
            title={draft.editing ? `Edit ${draft.id}` : "Add provider"}
            description="The id is the repo config's provider value. Leave the key blank to keep an existing inline key. The whole models array replaces the provider's current list."
            action={<Button variant="ghost" onClick={() => setDraft(null)}><X className="size-3.5" /> Close</Button>}
          />
          <div className="grid gap-3 p-4 md:grid-cols-2">
            {!draft.editing && (
              <div className="rounded-md border border-warn/30 bg-warn/[0.06] px-2.5 py-2 text-[11px] text-muted-foreground md:col-span-2">
                A new provider needs a <strong>literal inline API key</strong>. Ids that are pi built-ins or already have an
                <code className="mx-1">auth.json</code> credential, plus env references and OAuth/keyless providers, need the operator key.
                Stage traffic goes to this base URL — only add a host you trust.
              </div>
            )}
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Provider id
              <Input value={draft.id} disabled={draft.editing} placeholder="my-provider" onChange={(e) => setDraft({ ...draft, id: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Display name
              <Input value={draft.name} placeholder="My Provider" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Base URL
              <Input value={draft.baseUrl} placeholder="https://api.example.com/v1" onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              API dialect
              <Input value={draft.api} placeholder="openai-completions" onChange={(e) => setDraft({ ...draft, api: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Key source
              <Select value={draft.keyMode} onChange={(e) => setDraft({ ...draft, keyMode: e.target.value as KeyMode })}>
                <option value="inline">Store in models.json (600)</option>
                <option value="env" disabled={!draft.editing}>Environment variable reference (operator key)</option>
              </Select>
            </label>
            {draft.keyMode === "inline" ? (
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                API key {!draft.editing ? "(required)" : draft.id && data.providers.some((p) => p.name === draft.id) ? "(blank = keep existing)" : ""}
                <Input
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  value={draft.apiKey}
                  placeholder={draft.id && data.providers.some((p) => p.name === draft.id) ? "unchanged" : "sk-…"}
                  onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                />
                <span className="text-[11px] text-muted-foreground/70">
                  Literal value only from the dashboard. Env references (<code>$NAME</code>), <code>!</code> commands and `$` interpolation
                  are operator-only.
                </span>
              </label>
            ) : (
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Key env var name
                <Input value={draft.apiKeyEnv} placeholder="MY_PROVIDER_KEY" onChange={(e) => setDraft({ ...draft, apiKeyEnv: e.target.value })} />
                <span className="text-[11px] text-muted-foreground/70">Also add it to factoryd.env and the repo's env.pass_env, then restart pi-factoryd.</span>
              </label>
            )}
          </div>

          <div className="border-t border-border/70 px-4 py-3">
            <div className="mb-2 flex items-center justify-between">
              <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Models</div>
              <Button variant="subtle" onClick={() => setDraft({ ...draft, models: [...draft.models, emptyModel()] })}><Plus className="size-3.5" /> Row</Button>
            </div>
            <div className="flex flex-col gap-2">
              {draft.models.map((m, i) => (
                <div key={i} className="grid items-end gap-2 rounded-md border border-border/60 p-2 md:grid-cols-[minmax(0,2fr)_repeat(2,minmax(0,1fr))_auto_auto_auto]">
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Model id
                    <Input value={m.id} placeholder="vendor/model" onChange={(e) => {
                      const models = [...draft.models]; models[i] = { ...m, id: e.target.value }; setDraft({ ...draft, models });
                    }} />
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Context window
                    <Input type="number" min={1} value={m.contextWindow} placeholder="131072" onChange={(e) => {
                      const models = [...draft.models]; models[i] = { ...m, contextWindow: e.target.value }; setDraft({ ...draft, models });
                    }} />
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Max tokens
                    <Input type="number" min={1} value={m.maxTokens} placeholder="65536" onChange={(e) => {
                      const models = [...draft.models]; models[i] = { ...m, maxTokens: e.target.value }; setDraft({ ...draft, models });
                    }} />
                  </label>
                  <label className="flex items-center gap-1.5 pb-1.5 text-[11px] text-muted-foreground">
                    <input type="checkbox" className="size-3.5 accent-info" checked={m.reasoning} onChange={(e) => {
                      const models = [...draft.models]; models[i] = { ...m, reasoning: e.target.checked }; setDraft({ ...draft, models });
                    }} />
                    reasoning
                  </label>
                  <Select value={m.thinking} onChange={(e) => {
                    const models = [...draft.models]; models[i] = { ...m, thinking: e.target.value as ThinkingPreset, thinkingDirty: true }; setDraft({ ...draft, models });
                  }}>
                    <option value="none">no thinking map</option>
                    <option value="standard">low / medium / high</option>
                    <option value="deep">low / medium / high / xhigh</option>
                    <option value="all">minimal … max</option>
                  </Select>
                  <Button variant="ghost" aria-label="Remove model row" disabled={draft.models.length === 1} onClick={() => setDraft({ ...draft, models: draft.models.filter((_, j) => j !== i) })}>
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-border/70 px-4 py-3">
            <Button variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
            <Button variant="subtle" disabled={busy} onClick={save}>{busy ? "validating + smoking…" : "Save & smoke"}</Button>
          </div>
        </Card>
      )}

      {data.providers.length === 0 ? (
        <Card>
          <Empty icon={<Cpu className="size-4" />} action={<Button onClick={startAdd}><Plus className="size-3.5" /> Add the first provider</Button>}>
            {data.note ?? "No providers are provisioned on this factory."}
          </Empty>
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          {data.providers.map((p) => (
            <Card key={p.name}>
              <CardHeader
                icon={<Cpu className="size-3.5" />}
                title={<span>{p.displayName ?? p.name} <span className="ml-1 font-mono text-xs text-muted-foreground">{p.name}</span></span>}
                description={
                  <span className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral">{p.api}</Badge>
                    <span className="font-mono text-[11px]">{p.baseUrl}</span>
                    <Badge tone={KEY_TONE[p.keySource] ?? "neutral"} dot={p.keySet}>
                      <KeyRound className="size-2.5" /> {KEY_LABEL[p.keySource]}{p.keyEnv ? ` · ${p.keyEnv}` : ""}
                    </Badge>
                  </span>
                }
                action={
                  <>
                    <Button variant="ghost" onClick={() => { setDraft(draftFor(p)); setMsg(null); setDetails([]); }}>Edit</Button>
                    <Button variant="danger" onClick={() => remove(p)}><Trash2 className="size-3.5" /> Remove</Button>
                  </>
                }
              />
              <Table>
                <thead>
                  <tr><Th>Model</Th><Th>Reasoning</Th><Th align="right">Context</Th><Th align="right">Max out</Th><Th>Thinking</Th><Th align="right">Test</Th></tr>
                </thead>
                <tbody>
                  {p.models.map((m) => {
                    const key = `${p.name}/${m.id}`;
                    const t = tested[key];
                    return (
                      <Tr key={m.id}>
                        <Td className="font-mono text-xs">{m.id}</Td>
                        <Td>{m.reasoning ? <Badge tone="violet">yes</Badge> : <span className="text-muted-foreground">—</span>}</Td>
                        <Td align="right">{m.contextWindow?.toLocaleString() ?? "—"}</Td>
                        <Td align="right">{m.maxTokens?.toLocaleString() ?? "—"}</Td>
                        <Td className="text-xs text-muted-foreground">
                          {m.thinking ? m.thinking.supported.join(", ") || "none" : "provider default"}
                        </Td>
                        <Td align="right">
                          <div className="flex items-center justify-end gap-2">
                            {t && (
                              <span
                                className={
                                  t.error === "testing…"
                                    ? "text-[11px] text-muted-foreground"
                                    : t.ok
                                      ? "text-[11px] text-ok"
                                      : "max-w-[16rem] truncate text-[11px] text-bad"
                                }
                                title={t.error ?? t.output}
                              >
                                {t.error === "testing…" ? "testing…" : t.ok ? `${t.latency_ms}ms` : t.error}
                              </span>
                            )}
                            <Button variant="subtle" onClick={() => test(p, m.id)}>
                              <ShieldCheck className="size-3.5" /> Test
                            </Button>
                          </div>
                        </Td>
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
            </Card>
          ))}
        </div>
      )}

      <Assignments roster={data.providers} />
    </>
  );
}
