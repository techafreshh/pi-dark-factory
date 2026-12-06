import { useMemo } from "react";
import AiUsage1 from "@/components/techa/app-ui/ai-usage/AiUsage1.js";
import type { Summary } from "@/lib/api";

type Row = Summary["cost_by_day"][number];

const sum = (rows: Row[]) => ({
  input: rows.reduce((n, r) => n + (r.i ?? 0), 0),
  output: rows.reduce((n, r) => n + (r.o ?? 0), 0),
  cost: rows.reduce((n, r) => n + (r.cost ?? 0), 0),
});

/** Weekly buckets for the 30-day view; the chart wants a few fat bars, not 30 thin ones. */
function weeks(rows: Row[]) {
  const out: { label: string; input: number; output: number; cost: number }[] = [];
  for (let i = 0; i < rows.length; i += 7) {
    const chunk = rows.slice(i, i + 7);
    const t = sum(chunk);
    out.push({ label: `W${out.length + 1}`, ...t });
  }
  return out;
}

/** Techa AiUsage1 adapted to the factory's real per-day token/cost series. */
export function UsageCard({ rows }: { rows: Row[] }) {
  const ranges = useMemo(() => {
    const daily = rows.map((r) => ({ label: r.day.slice(5), input: r.i ?? 0, output: r.o ?? 0, cost: r.cost ?? 0 }));
    const last7 = daily.slice(-7);
    const weekly = daily.length >= 7 ? weeks(rows.slice(-28)) : [];
    return {
      ...(last7.length ? { "7d": last7 } : {}),
      ...(weekly.length ? { "30d": weekly } : {}),
    } as Record<string, { label: string; input: number; output: number; cost: number }[]>;
  }, [rows]);

  return <AiUsage1 ranges={ranges} title="Token usage" description="Input and output tokens recorded by every stage." />;
}
