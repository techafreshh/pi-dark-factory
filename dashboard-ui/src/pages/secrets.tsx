import { useEffect, useMemo, useState } from "react";
import { KeyRound, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { PageHeader } from "@/components/shell";
import { Badge, Button, Card, CardHeader, Empty, ErrorNote, Input, SectionLabel, Select, type Tone } from "@/components/ui";
import { useApi, type Project, type SecretsPatchResponse, type SecretsStatus } from "@/lib/api";
import { href } from "@/lib/router";

async function write<T>(body: unknown): Promise<T> {
  const r = await fetch("api/secrets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j as T;
}

export function SecretsPage() {
  const { data: projects, error: projectsError, reload: reloadProjects } = useApi<{ rows: Project[] }>("api/projects", 30_000);
  const rows = projects?.rows ?? [];
  const [slug, setSlug] = useState("");
  // default to the repo that needs attention (missing declared names)
  useEffect(() => {
    if (slug || rows.length === 0) return;
    const needs = rows.find((r) => (r.secrets?.missing.length ?? 0) > 0);
    setSlug((needs ?? rows[0]).slug);
  }, [rows, slug]);
  const { data, error, reload: reloadStatus } = useApi<SecretsStatus>(
    slug ? `api/secrets?slug=${encodeURIComponent(slug)}` : null
  );

  const [values, setValues] = useState<Record<string, string>>({});
  const [remove, setRemove] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<"patch" | "bulk">("patch");
  const [bulk, setBulk] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);

  useEffect(() => {
    setValues({});
    setRemove(new Set());
    setBulk("");
    setMode("patch");
    setMsg(null);
  }, [slug]);

  const selected = rows.find((r) => r.slug === slug);
  // ignore a response that still belongs to the previous repo while the new
  // slug's request is in flight
  const status = data && data.slug === slug ? data : null;
  const setNames = useMemo(() => new Set(status?.set ?? []), [status]);
  const expected = status?.expected ?? [];
  const undeclared = (status?.set ?? []).filter((n) => !expected.includes(n));

  if (projectsError && !projects) return <ErrorNote>Projects failed to load: {projectsError}</ErrorNote>;
  if (!projects) return <div className="text-sm text-muted-foreground">reading projects…</div>;

  const savePatch = async () => {
    if (!slug) return;
    const set: Record<string, string> = {};
    for (const [name, value] of Object.entries(values)) {
      if (value !== "" && !remove.has(name)) set[name] = value;
    }
    const del = [...remove];
    if (Object.keys(set).length === 0 && del.length === 0) {
      setMsg({ tone: "warn", text: "nothing to change — fill a value or mark a name for removal" });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const r = await write<SecretsPatchResponse>({ slug, set, delete: del });
      const changed = r.changed.length ? `set ${r.changed.join(", ")}` : "no values changed";
      const removed = r.deleted.length ? `; removed ${r.deleted.join(", ")}` : "";
      setMsg({ tone: "ok", text: `${slug}: ${changed}${removed}${r.missing.length ? ` — still missing ${r.missing.join(", ")}` : ""}` });
      setValues({});
      setRemove(new Set());
      reloadStatus();
      reloadProjects();
    } catch (e: any) {
      setMsg({ tone: "bad", text: String(e?.message ?? e) });
    } finally {
      setBusy(false);
    }
  };

  const saveBulk = async () => {
    if (!slug || !bulk.trim()) {
      setMsg({ tone: "warn", text: "paste an env file first" });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const r = await write<{ vars: number; set: string[]; missing: string[] }>({ slug, content: bulk });
      setMsg({
        tone: "ok",
        text: `${slug}: replaced the file (${r.vars} var${r.vars === 1 ? "" : "s"}${r.missing.length ? `; still missing ${r.missing.join(", ")}` : "; all declared names set"})`,
      });
      setBulk("");
      reloadStatus();
      reloadProjects();
    } catch (e: any) {
      setMsg({ tone: "bad", text: String(e?.message ?? e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Overview", href: href("/") }, { label: "Secrets" }]}
        title="Secrets"
        description={
          <span>
            Per-repo product credentials (Stripe, registries). Enter a value directly here and it goes browser → daemon →
            the repo's 600-mode <code>secrets.env</code>; existing values are never displayed or returned, and a blank field
            keeps the current value.
          </span>
        }
        actions={
          <>
            <Button variant="ghost" onClick={() => { reloadProjects(); reloadStatus(); }} aria-label="Refresh secrets">
              <RefreshCw className="size-3.5" /> Refresh
            </Button>
          </>
        }
      />

      {rows.length === 0 ? (
        <Card><Empty icon={<KeyRound className="size-4" />}>No onboarded repos yet.</Empty></Card>
      ) : (
        <>
          <Card className="mb-4">
            <CardHeader
              title="Project"
              description={
                selected
                  ? `${selected.repo}${selected.secrets ? ` — ${selected.secrets.expected} declared, ${selected.secrets.missing.length} missing` : ""}`
                  : "Choose a repo to manage its product secrets."
              }
            />
            <div className="flex flex-wrap items-end gap-3 p-4">
              <label className="flex min-w-56 flex-col gap-1 text-xs text-muted-foreground">
                Repo
                <Select value={slug} onChange={(e) => setSlug(e.target.value)}>
                  {rows.map((r) => (
                    <option key={r.slug} value={r.slug}>
                      {r.slug}{r.secrets?.missing.length ? ` (${r.secrets.missing.length} missing)` : ""}
                    </option>
                  ))}
                </Select>
              </label>
              <div className="flex gap-1.5 pb-0.5">
                <Button active={mode === "patch"} onClick={() => setMode("patch")}>Per-name</Button>
                <Button active={mode === "bulk"} onClick={() => setMode("bulk")}>Replace file</Button>
              </div>
            </div>
          </Card>

          {msg && <div className="mb-4"><Badge tone={msg.tone} className="px-2 py-1">{msg.text}</Badge></div>}
          {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}

          {mode === "patch" ? (
            <Card>
              <CardHeader
                title="Declared secrets"
                description="The names come from the repo config; only names are read back. Fill a value to set/replace it, or mark it for removal."
                icon={<ShieldCheck className="size-3.5" />}
              />
              {!status ? (
                <Empty>reading secrets…</Empty>
              ) : expected.length === 0 ? (
                <Empty>
                  This repo declares no product secrets. Add names to its config first:
                  <code className="mt-2 block rounded bg-muted/60 px-2 py-1 text-[11px]">
                    {`dark-factory config ${slug} --json '{"secrets":["STRIPE_KEY"]}'`}
                  </code>
                </Empty>
              ) : (
                <div className="divide-y divide-border/60">
                  {expected.map((name) => {
                    const isSet = setNames.has(name);
                    const willRemove = remove.has(name);
                    return (
                      <div key={name} className="grid items-center gap-2 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs">{name}</span>
                          <Badge tone={isSet ? "ok" : "bad"} dot={isSet}>{isSet ? "set" : "missing"}</Badge>
                          {willRemove && <Badge tone="warn">will remove</Badge>}
                        </div>
                        <Input
                          type="password"
                          autoComplete="new-password"
                          spellCheck={false}
                          disabled={willRemove}
                          value={values[name] ?? ""}
                          placeholder={isSet ? "leave blank to keep" : "not set — enter a value"}
                          onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))}
                        />
                        <Button
                          variant={willRemove ? "danger" : "ghost"}
                          disabled={!isSet}
                          onClick={() =>
                            setRemove((cur) => {
                              const next = new Set(cur);
                              if (next.has(name)) next.delete(name);
                              else next.add(name);
                              return next;
                            })
                          }
                        >
                          <Trash2 className="size-3.5" /> {willRemove ? "Undo" : "Remove"}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}

              {undeclared.length > 0 && (
                <div className="border-t border-border/70 px-4 py-3">
                  <SectionLabel>Also set (not declared in config)</SectionLabel>
                  <p className="mb-2 mt-1 text-xs text-muted-foreground">
                    These names are in the file but not in the repo's <code>secrets</code> list. They are still injected today;
                    declare them in config for the readiness gate, or remove them here.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {undeclared.map((name) => {
                      const willRemove = remove.has(name);
                      return (
                        <span
                          key={name}
                          className={`flex items-center gap-1.5 rounded-sm border border-border bg-muted/40 px-2 py-1 font-mono text-[11px] ${willRemove ? "text-muted-foreground line-through" : ""}`}
                        >
                          {name}
                          <button
                            type="button"
                            aria-label={willRemove ? `keep ${name}` : `remove ${name}`}
                            className="text-muted-foreground hover:text-bad"
                            onClick={() =>
                              setRemove((cur) => {
                                const next = new Set(cur);
                                if (next.has(name)) next.delete(name);
                                else next.add(name);
                                return next;
                              })
                            }
                          >
                            <Trash2 className="size-3" />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between gap-3 border-t border-border/70 px-4 py-3">
                <span className="text-[11px] text-muted-foreground">
                  {status?.path ?? ""}
                </span>
                <Button variant="subtle" disabled={busy || !status} onClick={savePatch}>
                  {busy ? "saving…" : "Save changes"}
                </Button>
              </div>
            </Card>
          ) : (
            <Card>
              <CardHeader
                title="Replace the whole file"
                description="Paste a KEY=VALUE env file. This replaces every line (comments included) and is the same path the CLI's secrets --file uses."
                icon={<ShieldCheck className="size-3.5" />}
              />
              <div className="p-4">
                <textarea
                  value={bulk}
                  onChange={(e) => setBulk(e.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={"STRIPE_KEY=sk_live_...\nREGISTRY_TOKEN=..."}
                  className="min-h-48 w-full rounded-sm border border-input bg-background px-2.5 py-2 font-mono text-xs text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground/50 hover:border-border-strong focus-visible:border-ring/60 focus-visible:ring-2 focus-visible:ring-ring/30"
                />
                <p className="mt-2 text-[11px] text-muted-foreground">
                  Values are sent to the daemon and written atomically to the repo's 600-mode file; they are never echoed back.
                </p>
              </div>
              <div className="flex justify-end border-t border-border/70 px-4 py-3">
                <Button variant="subtle" disabled={busy} onClick={saveBulk}>{busy ? "saving…" : "Replace file"}</Button>
              </div>
            </Card>
          )}
        </>
      )}
    </>
  );
}
