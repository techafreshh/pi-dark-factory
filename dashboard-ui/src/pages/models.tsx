import { useState } from "react";
import { Cpu, KeyRound, Plus, RefreshCw, ShieldCheck, Sparkles, Trash2, Wand2 } from "lucide-react";
import { Modal } from "@/components/modal";
import { Assignments } from "@/components/models/assignments";
import { PageHeader } from "@/components/shell";
import { Badge, Button, Card, CardHeader, Empty, ErrorNote, Input, Select, Table, Td, Th, Tr, type Tone } from "@/components/ui";
import { useApi, type ModelDetectResult, type ModelProvider, type ModelSmokeResult, type ModelsResponse } from "@/lib/api";
import { href } from "@/lib/router";
import { cn } from "@/lib/utils";

type KeyMode = "inline" | "env";
type DetectPhase = "idle" | "loading" | "done" | "error";

/** pi's thinking levels, weakest to strongest. The control is the per-level
 *  toggles below: detection fills them, and a level can always be flipped by
 *  hand when the catalog is wrong or the model is new. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Completion endpoint paths — what the provider's docs call the endpoint.
 *  The server translates paths to Pi's dialect tokens when it writes models.json. */
const API_DIALECTS = [
  { value: "/chat/completions", label: "/chat/completions — Chat Completions" },
  { value: "/responses", label: "/responses — Responses" },
  { value: "/messages", label: "/messages — Anthropic Messages" },
] as const;
const API_ALIASES: Record<string, string> = {
  "openai-completions": "/chat/completions",
  "openai-chat-completions": "/chat/completions",
  "openai-responses": "/responses",
  "anthropic-messages": "/messages",
};
const apiPath = (api: string) => API_ALIASES[api] ?? api;

const THINKING_PRESETS: Record<"standard" | "deep" | "all", Record<string, string | null>> = {
  standard: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
  deep: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
  all: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};

interface DetectionState {
  phase: DetectPhase;
  summary?: string;
  notes?: string[];
  error?: string;
}

interface DraftModel {
  id: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
  /** pi's raw thinkingLevelMap; undefined = no map (provider default). A
   *  level mapped to null is explicitly unsupported. */
  thinkingLevelMap?: Record<string, string | null>;
  /** provider-specific values a roster map used for a level (for example
   *  high → "xhigh"); toggling a level off and on restores this instead of
   *  normalizing it away */
  thinkingCustom?: Record<string, string>;
  /** fields the form doesn't edit (cost, input, display name, future knobs) —
   *  kept so an edit never silently drops them */
  extra: Record<string, unknown>;
  detection: DetectionState;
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

const emptyThinkingMap = () =>
  Object.fromEntries(THINKING_LEVELS.map((level) => [level, null])) as Record<string, string | null>;
const hasThinking = (map?: Record<string, string | null>) =>
  !!map && Object.values(map).some((v) => v !== null && v !== undefined);
/** an enabled level maps to its own name; pi's "off" level is the provider's
 *  "none" value when a model supports disabling thinking */
const valueForLevel = (level: ThinkingLevel) => (level === "off" ? "none" : level);

function toggleThinking(
  map: Record<string, string | null> | undefined,
  level: ThinkingLevel,
  custom: Record<string, string> = {}
): { map: Record<string, string | null>; custom: Record<string, string> } {
  const next = { ...(map ?? emptyThinkingMap()) };
  const nextCustom = { ...custom };
  const active = next[level] !== null && next[level] !== undefined;
  if (active) {
    const value = next[level]!;
    // remember a provider-specific value so turning the level back on does
    // not silently replace it with the level's own name
    if (value !== valueForLevel(level)) nextCustom[level] = value;
    next[level] = null;
  } else {
    next[level] = nextCustom[level] ?? valueForLevel(level);
  }
  return { map: next, custom: nextCustom };
}

const apiLabel = (api: string) => apiPath(api);

const emptyModel = (): DraftModel => ({
  id: "",
  contextWindow: "",
  maxTokens: "",
  reasoning: false,
  thinkingLevelMap: undefined,
  thinkingCustom: {},
  extra: {},
  detection: { phase: "idle" },
});

const emptyDraft = (): Draft => ({
  editing: false,
  id: "",
  name: "",
  baseUrl: "",
  api: "/chat/completions",
  keyMode: "inline",
  apiKey: "",
  apiKeyEnv: "",
  models: [emptyModel()],
});

function draftFor(p: ModelProvider): Draft {
  return {
    editing: true,
    id: p.name,
    name: p.displayName ?? "",
    baseUrl: p.baseUrl,
    api: apiPath(p.api),
    keyMode: p.keySource === "env" ? "env" : "inline",
    apiKey: "",
    apiKeyEnv: p.keyEnv ?? "",
    models: p.models.map((m) => {
      const extra: Record<string, unknown> = { ...m };
      // the raw map is edited directly now; `thinking` is only the read view
      for (const k of ["id", "contextWindow", "maxTokens", "reasoning", "thinking", "thinkingLevelMap"]) delete extra[k];
      const thinkingCustom: Record<string, string> = {};
      for (const level of THINKING_LEVELS) {
        const value = m.thinkingLevelMap?.[level];
        if (typeof value === "string" && value !== valueForLevel(level)) thinkingCustom[level] = value;
      }
      return {
        id: m.id,
        contextWindow: m.contextWindow !== undefined ? String(m.contextWindow) : "",
        maxTokens: m.maxTokens !== undefined ? String(m.maxTokens) : "",
        reasoning: m.reasoning,
        thinkingLevelMap: m.thinkingLevelMap ? { ...m.thinkingLevelMap } : undefined,
        thinkingCustom,
        extra,
        detection: { phase: "idle" },
      };
    }),
  };
}

function applyDetection(row: DraftModel, d: ModelDetectResult, force: boolean): DraftModel {
  const next = { ...row };
  if (d.contextWindow !== undefined && (force || !row.contextWindow.trim())) next.contextWindow = String(d.contextWindow);
  if (d.maxTokens !== undefined && (force || !row.maxTokens.trim())) next.maxTokens = String(d.maxTokens);
  if (d.reasoning !== undefined && (force || !row.reasoning)) next.reasoning = d.reasoning;
  if (d.thinkingLevelMap && (force || !hasThinking(row.thinkingLevelMap))) {
    next.thinkingLevelMap = { ...d.thinkingLevelMap };
    next.thinkingCustom = {};
  }
  // modalities/cost/display name live in `extra`: fill only what the row does
  // not already carry, so a hand-tuned value is never silently replaced
  const extra = { ...row.extra };
  if (d.input && extra.input === undefined) extra.input = d.input;
  if (d.cost && extra.cost === undefined) extra.cost = d.cost;
  if (d.matched?.name && extra.name === undefined) extra.name = d.matched.name;
  next.extra = extra;
  const bits: string[] = [];
  if (d.contextWindow) bits.push(`context ${d.contextWindow.toLocaleString()}`);
  if (d.maxTokens) bits.push(`max out ${d.maxTokens.toLocaleString()}`);
  if (d.thinking?.supported.length) bits.push(`thinking ${d.thinking.supported.join("/")}`);
  next.detection = {
    phase: "done",
    summary: d.found
      ? `${d.sources.join(" + ")}${d.matched ? ` · ${d.matched.provider}/${d.matched.model}` : ""}`
      : "no match",
    notes: [...(bits.length ? [bits.join(" · ")] : []), ...d.notes].slice(0, 3),
  };
  return next;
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

/** The thinking editor is deliberately open: seven toggles over pi's level
 *  names, with presets and clear as shortcuts. Detection sets the exact map
 *  from models.dev; anything it gets wrong is one click away from fixed. */
function ThinkingEditor({
  map,
  custom,
  onChange,
}: {
  map?: Record<string, string | null>;
  custom?: Record<string, string>;
  onChange: (next?: Record<string, string | null>, custom?: Record<string, string>) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Thinking levels">
      {THINKING_LEVELS.map((level) => {
        const active = map?.[level] !== null && map?.[level] !== undefined;
        return (
          <button
            key={level}
            type="button"
            aria-pressed={active}
            title={active ? `${level} is supported — click to mark it unsupported` : `${level} is unsupported — click to support it`}
            onClick={() => {
              const toggled = toggleThinking(map, level, custom);
              onChange(toggled.map, toggled.custom);
            }}
            className={cn(
              "rounded-sm border px-1.5 py-0.5 font-mono text-[10px] leading-none transition-colors",
              active
                ? "border-info/40 bg-info/10 text-info"
                : "border-border bg-muted/40 text-muted-foreground/80 hover:border-border-strong hover:text-foreground"
            )}
          >
            {level}
          </button>
        );
      })}
      <span className="mx-1 h-3 w-px bg-border" aria-hidden />
      {(["standard", "deep", "all"] as const).map((preset) => (
        <button
          key={preset}
          type="button"
          onClick={() => onChange({ ...THINKING_PRESETS[preset] }, {})}
          className="text-[10px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          {preset}
        </button>
      ))}
      <button
        type="button"
        onClick={() => onChange(undefined, {})}
        className="text-[10px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
      >
        clear
      </button>
    </div>
  );
}

export function ModelsPage() {
  const { data, error, reload } = useApi<ModelsResponse>("api/models");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [details, setDetails] = useState<ModelSmokeResult[]>([]);
  const [tested, setTested] = useState<Record<string, ModelSmokeResult>>({});

  if (error && !data) return <ErrorNote>Models failed to load: {error}</ErrorNote>;
  if (!data) return <div className="text-sm text-muted-foreground">reading the model roster…</div>;

  const open = (next: Draft) => {
    setDraft(next);
    setMsg(null);
    setFormError(null);
    setDetails([]);
  };

  const close = () => {
    if (busy) return;
    setDraft(null);
    setFormError(null);
    setDetails([]);
  };

  const patchDraft = (patch: Partial<Draft>) => setDraft((current) => (current ? { ...current, ...patch } : current));

  const patchModel = (i: number, patch: Partial<DraftModel>) =>
    setDraft((current) => {
      if (!current) return current;
      return { ...current, models: current.models.map((m, j) => (j === i ? { ...m, ...patch } : m)) };
    });

  const detect = async (i: number, slug: string, force: boolean) => {
    if (!draft || !slug) return;
    patchModel(i, { detection: { phase: "loading" } });
    try {
      const result = await post<ModelDetectResult>("api/models/detect", {
        slug,
        providerId: draft.editing ? draft.id : undefined,
        baseUrl: draft.baseUrl.trim() || undefined,
        api: draft.api || undefined,
        apiKey: draft.keyMode === "inline" && draft.apiKey ? draft.apiKey : undefined,
      });
      setDraft((current) => {
        if (!current) return current;
        const row = current.models[i];
        // a later edit to the same row wins: never apply a stale answer
        if (!row || row.id.trim() !== slug) return current;
        const models = [...current.models];
        models[i] = applyDetection(row, result, force);
        return { ...current, models };
      });
    } catch (e: any) {
      patchModel(i, { detection: { phase: "error", error: String(e?.message ?? e) } });
    }
  };

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setMsg(null);
    setFormError(null);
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
          // an all-null map is the same as no map; a partial map is meaningful
          if (hasThinking(m.thinkingLevelMap)) out.thinkingLevelMap = m.thinkingLevelMap;
          else delete out.thinkingLevelMap;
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
      setMsg({
        tone: "ok",
        text: `${draft.id.trim()} saved${saved.smoke?.length ? ` — ${saved.smoke.filter((s) => s.ok).length}/${saved.smoke.length} model(s) smoked` : ""}`,
      });
      setDraft(null);
      reload();
    } catch (e: any) {
      setFormError(String(e?.message ?? e));
      setDetails(Array.isArray(e?.detail?.smoke) ? e.detail.smoke : []);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (p: ModelProvider) => {
    if (!window.confirm(`Remove provider "${p.name}"? This is refused while a repo config still routes to it.`)) return;
    setMsg(null);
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
            candidate roster before the live <code>models.json</code> is swapped; keys are write-only. Paste a model slug in the form and its
            limits, reasoning flag and thinking levels are filled from the roster, the provider, or models.dev.
          </span>
        }
        actions={
          <>
            <Button onClick={reload} variant="ghost" aria-label="Refresh roster"><RefreshCw className="size-3.5" /> Refresh</Button>
            <Button onClick={() => open(emptyDraft())}><Plus className="size-3.5" /> Add provider</Button>
          </>
        }
      />

      {msg && <div className="mb-4"><Badge tone={msg.tone} className="px-2 py-1">{msg.text}</Badge></div>}

      <Modal
        open={!!draft}
        onClose={close}
        title={draft?.editing ? `Edit ${draft.id}` : "Add provider"}
        description="The id is the repo config's provider value. Leave the key blank to keep an existing inline key. The whole models array replaces the provider's current list."
        width="max-w-5xl"
        footer={
          <>
            <Button variant="ghost" onClick={close} disabled={busy}>Cancel</Button>
            <Button variant="subtle" disabled={busy} onClick={save}>{busy ? "validating + smoking…" : "Save & smoke"}</Button>
          </>
        }
      >
        {draft && (
          <>
            {formError && <div className="mb-3"><ErrorNote>{formError}</ErrorNote></div>}
            <div className="grid gap-3 md:grid-cols-2">
              {!draft.editing && (
                <div className="rounded-md border border-warn/30 bg-warn/[0.06] px-2.5 py-2 text-[11px] text-muted-foreground md:col-span-2">
                  A new provider needs a <strong>literal inline API key</strong>. Ids that are pi built-ins or already have an
                  <code className="mx-1">auth.json</code> credential, plus env references and OAuth/keyless providers, need the operator key.
                  Stage traffic goes to this base URL — only add a host you trust.
                </div>
              )}
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Provider id
                <Input data-autofocus={!draft.editing || undefined} value={draft.id} disabled={draft.editing} placeholder="my-provider" onChange={(e) => patchDraft({ id: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Display name
                <Input value={draft.name} placeholder="My Provider" onChange={(e) => patchDraft({ name: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Base URL
                <Input value={draft.baseUrl} placeholder="https://api.example.com/v1" onChange={(e) => patchDraft({ baseUrl: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Completions endpoint
                <Select value={draft.api} onChange={(e) => patchDraft({ api: e.target.value })}>
                  {!API_DIALECTS.some((d) => d.value === draft.api) && (
                    <option value={draft.api}>{draft.api} (current dialect)</option>
                  )}
                  {API_DIALECTS.map((d) => (
                    <option key={d.value} value={d.value}>{d.label}</option>
                  ))}
                </Select>
                <span className="text-[11px] text-muted-foreground/70">
                  The endpoint path appended to the Base URL. Use <code>/chat/completions</code>, <code>/responses</code>{" "}
                  or <code>/messages</code>; the server translates it to Pi's models.json dialect when saving.
                </span>
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Key source
                <Select value={draft.keyMode} onChange={(e) => patchDraft({ keyMode: e.target.value as KeyMode })}>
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
                    onChange={(e) => patchDraft({ apiKey: e.target.value })}
                  />
                  <span className="text-[11px] text-muted-foreground/70">
                    Literal value only from the dashboard. Env references (<code>$NAME</code>), <code>!</code> commands and `$` interpolation
                    are operator-only. Detection uses this key only against the base URL above.
                  </span>
                </label>
              ) : (
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  Key env var name
                  <Input value={draft.apiKeyEnv} placeholder="MY_PROVIDER_KEY" onChange={(e) => patchDraft({ apiKeyEnv: e.target.value })} />
                  <span className="text-[11px] text-muted-foreground/70">Also add it to factoryd.env and the repo's env.pass_env, then restart pi-factoryd.</span>
                </label>
              )}
            </div>

            <div className="mt-4 border-t border-border/70 pt-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Models</div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground/70">
                    Paste a slug into “Model id” to auto-detect; the wand re-detects and overwrites. Thinking levels are editable per level.
                  </div>
                </div>
                <Button variant="subtle" onClick={() => patchDraft({ models: [...draft.models, emptyModel()] })}><Plus className="size-3.5" /> Row</Button>
              </div>
              <div className="flex flex-col gap-2">
                {draft.models.map((m, i) => (
                  <div key={i} className="rounded-md border border-border/60 p-2.5">
                    <div className="grid items-end gap-2 md:grid-cols-[minmax(0,2.2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                      <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                        Model id
                        <div className="flex gap-1.5">
                          <Input
                            value={m.id}
                            placeholder="vendor/model"
                            onChange={(e) => patchModel(i, { id: e.target.value })}
                            onPaste={(event) => {
                              const input = event.currentTarget;
                              if (!event.clipboardData.getData("text").trim()) return;
                              // the input's onChange lands first; read the DOM value next tick
                              window.setTimeout(() => detect(i, input.value.trim(), false), 0);
                            }}
                          />
                          <Button
                            variant="subtle"
                            aria-label="Detect model settings"
                            title="Detect from the roster, the provider's /models, or models.dev"
                            disabled={!m.id.trim() || m.detection.phase === "loading"}
                            onClick={() => detect(i, m.id.trim(), true)}
                          >
                            <Wand2 className="size-3.5" />
                          </Button>
                        </div>
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                        Context window
                        <Input type="number" min={1} value={m.contextWindow} placeholder="131072" onChange={(e) => patchModel(i, { contextWindow: e.target.value })} />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                        Max output tokens
                        <Input type="number" min={1} value={m.maxTokens} placeholder="65536" onChange={(e) => patchModel(i, { maxTokens: e.target.value })} />
                      </label>
                      <Button variant="ghost" aria-label="Remove model row" disabled={draft.models.length === 1} onClick={() => patchDraft({ models: draft.models.filter((_, j) => j !== i) })}>
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
                      <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <input
                          type="checkbox"
                          className="size-3.5 accent-info"
                          checked={m.reasoning}
                          onChange={(e) => patchModel(i, { reasoning: e.target.checked })}
                        />
                        reasoning
                      </label>
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="text-[11px] text-muted-foreground">Thinking levels</span>
                        <ThinkingEditor
                          map={m.thinkingLevelMap}
                          custom={m.thinkingCustom}
                          onChange={(next, nextCustom) =>
                            patchModel(i, { thinkingLevelMap: next, thinkingCustom: nextCustom })
                          }
                        />
                      </div>
                      {m.detection.phase === "loading" && (
                        <span className="text-[11px] text-muted-foreground">detecting…</span>
                      )}
                      {m.detection.phase === "error" && (
                        <span className="max-w-[28rem] truncate text-[11px] text-bad" title={m.detection.error}>{m.detection.error}</span>
                      )}
                      {m.detection.phase === "done" && (
                        <span className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground" title={(m.detection.notes ?? []).join("\n")}>
                          <Sparkles className="size-3 shrink-0 text-info" />
                          <span className="truncate">
                            {m.detection.summary}
                            {m.detection.notes?.[0] ? ` · ${m.detection.notes[0]}` : ""}
                          </span>
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {details.length > 0 && (
              <div className="mt-3 rounded-md border border-bad/30 bg-bad/[0.04]">
                <div className="border-b border-bad/20 px-3 py-2 text-xs text-bad">Smoke results — nothing was written. Fix the last error and save again.</div>
                <div className="divide-y divide-border/60 text-sm">
                  {details.map((d) => (
                    <div key={`${d.provider}/${d.model}`} className="flex items-center justify-between gap-3 px-3 py-2">
                      <span className="font-mono text-xs">{d.provider}/{d.model}{d.thinking ? `:${d.thinking}` : ""}</span>
                      <span className={d.ok ? "text-ok" : "text-bad"}>{d.ok ? "ok" : d.error}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </Modal>

      {data.providers.length === 0 ? (
        <Card>
          <Empty icon={<Cpu className="size-4" />} action={<Button onClick={() => open(emptyDraft())}><Plus className="size-3.5" /> Add the first provider</Button>}>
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
                    <Badge tone="neutral">{apiLabel(p.api)}</Badge>
                    <span className="font-mono text-[11px]">{p.baseUrl}</span>
                    <Badge tone={KEY_TONE[p.keySource] ?? "neutral"} dot={p.keySet}>
                      <KeyRound className="size-2.5" /> {KEY_LABEL[p.keySource]}{p.keyEnv ? ` · ${p.keyEnv}` : ""}
                    </Badge>
                  </span>
                }
                action={
                  <>
                    <Button variant="ghost" onClick={() => open(draftFor(p))}>Edit</Button>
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
