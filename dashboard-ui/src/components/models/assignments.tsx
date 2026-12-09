import { useEffect, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Badge, Button, Card, CardHeader, Empty, Input, Select } from "@/components/ui";
import { assignmentPatch } from "@/lib/assignment-patch";
import { useApi, type ConfigResponse, type ModelProvider, type Project, type RepoConfigView } from "@/lib/api";

const STAGES = ["default", "plan", "implement", "review", "acceptance"] as const;
type Stage = (typeof STAGES)[number];
const THINKING = ["minimal", "low", "medium", "high", "xhigh", "max"];

interface Row {
  stage: Stage;
  override: boolean;
  /** the onboarding default left models.default as {} — the default row
   *  starts empty and must be picked before saving */
  unset: boolean;
  provider: string;
  model: string;
  thinking: string;
  fallback: string;
}

const firstModel = (roster: ModelProvider[], provider: string): string =>
  roster.find((p) => p.name === provider)?.models[0]?.id ?? "";

function modelEntry(roster: ModelProvider[], provider: string, model: string): ModelProvider["models"][number] | undefined {
  return roster.find((p) => p.name === provider)?.models.find((m) => m.id === model);
}

function rowsFor(roster: ModelProvider[], cfg: RepoConfigView): Row[] {
  const def = cfg.models?.default ?? null;
  const defaultSet = !!(def?.provider && def?.model);
  const fallbackProvider = defaultSet ? def!.provider! : roster[0]?.name ?? "";
  const fallbackModel = firstModel(roster, fallbackProvider);
  return STAGES.map((stage) => {
    const raw = stage === "default" ? def : cfg.models?.[stage];
    const override = stage === "default" || (raw !== undefined && raw !== null);
    // show the EFFECTIVE entry: a stage override inherits any field it does
    // not set from models.default (resolveModels spreads default under the
    // stage), so a blank field here must not hide an inherited value
    const entry = override && stage !== "default" ? { ...def, ...raw } : def;
    const unset = stage === "default" && !defaultSet;
    const provider = unset ? "" : entry?.provider || fallbackProvider;
    const model = unset ? "" : entry?.model || firstModel(roster, provider) || fallbackModel;
    return {
      stage,
      override,
      unset,
      provider,
      model,
      thinking: entry?.thinking ?? "",
      fallback: entry?.fallback?.join(", ") ?? "",
    };
  });
}

/** Models → Assignments: choose the provider/model/thinking and fallback chain
 *  for each stage. Writes are a models-only config patch; the daemon validates
 *  the live roster and thinking levels before writing. */
export function Assignments({ roster }: { roster: ModelProvider[] }) {
  const { data: projects } = useApi<{ rows: Project[] }>("api/projects", 30_000);
  const rows = projects?.rows ?? [];
  const [slug, setSlug] = useState("");
  useEffect(() => {
    if (!slug && rows.length > 0) setSlug(rows[0].slug);
  }, [rows, slug]);
  const { data: config, error, reload } = useApi<ConfigResponse>(slug ? `api/config?slug=${encodeURIComponent(slug)}` : null);
  const [draft, setDraft] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "bad" | "warn"; text: string } | null>(null);

  useEffect(() => {
    setDraft(null);
    setMsg(null);
  }, [slug]);
  useEffect(() => {
    if (config && config.slug === slug) setDraft(rowsFor(roster, config.config));
  }, [config, roster, slug]);

  if (rows.length === 0)
    return (
      <Card className="mt-4">
        <CardHeader title="Assignments" icon={<SlidersHorizontal className="size-3.5" />} />
        <Empty>No onboarded repos yet.</Empty>
      </Card>
    );

  const setRow = (stage: Stage, patch: Partial<Row>) => {
    setDraft((cur) => (cur ? cur.map((r) => (r.stage === stage ? { ...r, ...patch } : r)) : cur));
  };

  const save = async () => {
    if (!draft || !slug) return;
    setBusy(true);
    setMsg(null);
    try {
      const current = config && config.slug === slug ? config.config : {};
      // diff against what was LOADED, not against an empty object: writing
      // every field of every override would pin inherited provider/thinking/
      // fallback values and stop a later models.default change from flowing
      const models = assignmentPatch(draft, rowsFor(roster, current), current.models);
      if (Object.keys(models).length === 0) {
        setMsg({ tone: "ok", text: "no changes to save" });
        return;
      }
      const r = await fetch("api/models/assign", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug, models }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
      const warns: string[] = Array.isArray(j?.warnings) ? j.warnings : [];
      setMsg({ tone: warns.length ? "warn" : "ok", text: `assignments saved for ${slug}${warns.length ? ` — ${warns[0]}` : ""}` });
      reload();
    } catch (e: any) {
      setMsg({ tone: "bad", text: String(e?.message ?? e) });
    } finally {
      setBusy(false);
    }
  };

  const current = config && config.slug === slug ? config.config : null;

  return (
    <Card className="mt-4">
      <CardHeader
        title="Assignments"
        icon={<SlidersHorizontal className="size-3.5" />}
        description="Which provider/model each stage uses. A stage without an override inherits models.default; an override shows its effective value and saves only the fields you change (clearing thinking writes null, an empty fallback writes []), so untouched fields keep inheriting models.default. The fallback chain is 'provider/model[:thinking]' strings tried on provider errors."
        action={
          <Select value={slug} onChange={(e) => setSlug(e.target.value)}>
            {rows.map((r) => (
              <option key={r.slug} value={r.slug}>{r.slug}</option>
            ))}
          </Select>
        }
      />
      {!draft || !current ? (
        <Empty>{error ? `Could not load ${slug}: ${error}` : "reading the repo config…"}</Empty>
      ) : (
        <>
          <div className="divide-y divide-border/60">
            {draft.map((row) => {
              const providerModels = roster.find((p) => p.name === row.provider)?.models ?? [];
              const model = modelEntry(roster, row.provider, row.model);
              const thinkingSupported = model?.thinking?.supported;
              const disabled = row.stage !== "default" && !row.override;
              return (
                <div key={row.stage} className="grid gap-2 px-4 py-3 md:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1.2fr)_8rem_minmax(0,1.4fr)_auto] md:items-end">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium capitalize">{row.stage}</span>
                    {row.stage === "default" && row.unset && <Badge tone="warn">unset</Badge>}
                    {row.stage !== "default" && (
                      <Badge tone={row.override ? "info" : "neutral"}>{row.override ? "override" : "inherits default"}</Badge>
                    )}
                  </div>
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Provider
                    <Select
                      value={row.provider}
                      disabled={disabled}
                      onChange={(e) => {
                        const provider = e.target.value;
                        setRow(row.stage, { provider, model: firstModel(roster, provider), thinking: "" });
                      }}
                    >
                      {!row.provider && <option value="">pick a provider</option>}
                      {roster.map((p) => (
                        <option key={p.name} value={p.name}>{p.displayName ?? p.name}</option>
                      ))}
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Model
                    <Select
                      value={row.model}
                      disabled={disabled}
                      onChange={(e) => {
                        const next = modelEntry(roster, row.provider, e.target.value);
                        const thinking = next?.thinking?.supported.includes(row.thinking) ? row.thinking : "";
                        setRow(row.stage, { model: e.target.value, thinking });
                      }}
                    >
                      {!row.model && <option value="">pick a model</option>}
                      {providerModels.map((m) => (
                        <option key={m.id} value={m.id}>{m.id}</option>
                      ))}
                      {providerModels.length === 0 && <option value={row.model}>{row.model || "(no models)"}</option>}
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Thinking
                    <Select
                      value={row.thinking}
                      disabled={disabled}
                      title="No explicit thinking level: the provider default applies. Clear a whole stage override to inherit models.default."
                      onChange={(e) => setRow(row.stage, { thinking: e.target.value })}
                    >
                      <option value="">none (provider default)</option>
                      {(thinkingSupported ?? THINKING).map((level) => (
                        <option key={level} value={level}>{level}</option>
                      ))}
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Fallback (comma-separated)
                    <Input
                      value={row.fallback}
                      disabled={disabled}
                      placeholder="zai/glm-5.3:high, deepseek/deepseek-flash:low"
                      onChange={(e) => setRow(row.stage, { fallback: e.target.value })}
                    />
                  </label>
                  <div className="flex items-center gap-1.5 pb-0.5">
                    {row.stage !== "default" && (
                      <Button
                        variant={row.override ? "danger" : "ghost"}
                        onClick={() => {
                          if (row.override) {
                            const def = rowsFor(roster, current).find((r) => r.stage === "default")!;
                            setRow(row.stage, { override: false, provider: def.provider, model: def.model, thinking: def.thinking, fallback: def.fallback });
                          } else {
                            setRow(row.stage, { override: true });
                          }
                        }}
                      >
                        {row.override ? "Clear" : "Override"}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-4 py-3">
            <span className="text-[11px] text-muted-foreground">
              {msg ? <Badge tone={msg.tone} className="px-2 py-1">{msg.text}</Badge> : "The next stage spawn reads the new assignment; no restart."}
            </span>
            <Button variant="subtle" disabled={busy} onClick={save}>{busy ? "saving…" : "Save assignments"}</Button>
          </div>
        </>
      )}
    </Card>
  );
}
