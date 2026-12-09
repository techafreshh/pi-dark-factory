export interface AssignmentRow {
  stage: string;
  override: boolean;
  /** onboarding left models.default as {} — the row starts empty */
  unset: boolean;
  provider: string;
  model: string;
  thinking: string;
  fallback: string;
}

/** A minimal per-stage patch: unchanged fields are omitted so the stage keeps
 *  inheriting models.default; a cleared field is sent explicitly as null/[]
 *  (the daemon deep-merges, so omission would keep the stored value). */
export interface AssignmentPatch {
  provider?: string;
  model?: string;
  thinking?: string | null;
  fallback?: string[];
}

const fallbackList = (s: string): string[] =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** Diff the edited rows against the rows loaded from the config. Writing every
 *  field of every override would pin inherited provider/thinking/fallback
 *  values, so a later models.default change could no longer flow into the
 *  stage. `currentModels` is the raw config.models object. */
export function assignmentPatch(
  rows: AssignmentRow[],
  base: AssignmentRow[],
  currentModels: Record<string, any> | undefined
): Record<string, AssignmentPatch | null> {
  const models: Record<string, AssignmentPatch | null> = {};
  for (const row of rows) {
    const was = base.find((r) => r.stage === row.stage);
    if (!was) throw new Error(`no baseline row for ${row.stage}`);
    if (row.stage !== "default" && !row.override) {
      // clear a stale override if the config had one; otherwise inherit
      if (currentModels?.[row.stage] !== undefined && currentModels?.[row.stage] !== null) models[row.stage] = null;
      continue;
    }
    // an unset default row stays unset until the operator picks a model
    if (row.stage === "default" && was.unset && !row.provider && !row.model) continue;
    if (!row.provider || !row.model) throw new Error(`${row.stage}: pick a provider and model`);
    const existed =
      row.stage === "default"
        ? !!(currentModels?.default?.provider && currentModels?.default?.model)
        : currentModels?.[row.stage] != null;
    const entry: AssignmentPatch = {};
    // provider/model are required for a NEW entry; for an existing one a
    // change alone is enough (the daemon deep-merges the rest)
    if (!existed || row.provider !== was.provider || row.model !== was.model) {
      entry.provider = row.provider;
      entry.model = row.model;
    }
    if (row.thinking !== was.thinking) entry.thinking = row.thinking || null;
    if (row.fallback !== was.fallback) entry.fallback = fallbackList(row.fallback);
    if (Object.keys(entry).length > 0) models[row.stage] = entry;
  }
  return models;
}
