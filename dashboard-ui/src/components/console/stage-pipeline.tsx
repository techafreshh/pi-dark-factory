import AgentActivity3 from "@/components/techa/app-ui/agent-activity/AgentActivity3.js";
import type { StageDetail } from "@/lib/api";
import { dur } from "@/lib/format";

/** Techa AgentActivity3 adapted to one lap's real stage runs. */
export function StagePipeline({
  stages,
  title = "Stage pipeline",
  description,
  onSelect,
}: {
  stages: StageDetail[];
  title?: string;
  description?: string;
  onSelect?: (stage: StageDetail) => void;
}) {
  const items = stages.map((s) => ({
    label: `${s.stage}${s.attempt > 1 ? ` · attempt ${s.attempt}` : ""}`,
    state: (s.exit === null ? "running" : s.exit === "ok" ? "done" : "failed") as "running" | "done" | "failed",
    detail: [s.model, s.duration_s != null ? dur(s.duration_s) : null, s.exit && s.exit !== "ok" ? s.exit : null].filter(Boolean).join(" · "),
  }));
  const elapsedSeconds = stages.reduce((n, s) => n + (s.duration_s ?? 0), 0);
  const settled = stages.filter((s) => s.exit !== null).length;

  return (
    <AgentActivity3
      steps={items}
      title={title}
      description={description ?? `${stages.length} stage run${stages.length === 1 ? "" : "s"}`}
      elapsed={elapsedSeconds > 0 ? dur(elapsedSeconds) : `${settled} / ${stages.length}`}
      onSelect={onSelect ? (_: unknown, i: number) => onSelect(stages[i]) : undefined}
    />
  );
}
