import { cn } from "@/lib/utils";

const STEPS = ["intake", "plan", "implement", "verify", "review", "merge"] as const;

/** A compact six-step rail for live rows; unknown stages leave the rail empty. */
export function StageRail({ stage, className }: { stage: string | null | undefined; className?: string }) {
  const idx = STEPS.indexOf((stage ?? "") as (typeof STEPS)[number]);
  return (
    <div className={cn("flex items-center gap-1", className)} role="img" aria-label={stage ? `current stage: ${stage}` : "starting"}>
      {STEPS.map((s, i) => (
        <span
          key={s}
          title={s}
          className={cn(
            "h-1 flex-1 rounded-full transition-colors",
            idx < 0 ? "bg-muted" : i < idx ? "bg-ok/80" : i === idx ? "bg-info animate-live" : "bg-muted"
          )}
        />
      ))}
    </div>
  );
}
