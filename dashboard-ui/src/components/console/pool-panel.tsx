import AiUsage3 from "@/components/techa/app-ui/ai-usage/AiUsage3.js";
import type { PoolName, PoolRow } from "@/lib/api";

const META: Record<PoolName, { label: string; hint: string }> = {
  instabox: { label: "Instabox", hint: "disposable microVMs" },
  boxd: { label: "boxd", hint: "SDK microVMs" },
  daytona: { label: "Daytona", hint: "cloud sandboxes" },
  e2b: { label: "E2B", hint: "Firecracker sandboxes" },
  instavm: { label: "InstaVM", hint: "raw-REST microVMs" },
  "docker-cloud": { label: "Docker Cloud", hint: "cloud sandboxes" },
};

/** Techa AiUsage3 adapted to the machine-slot pools. */
export function PoolPanel({ pools }: { pools: PoolRow[] }) {
  const items = pools.map((p) => {
    const hint = p.used >= p.cap ? "full" : p.waiting ? `${p.waiting} waiting${p.parked ? ` · ${p.parked} parked` : ""}` : META[p.pool]?.hint ?? "slots";
    return {
      id: p.pool,
      label: META[p.pool]?.label ?? p.pool,
      hint,
      used: p.used,
      cap: p.cap,
      unit: "slots",
    };
  });

  return (
    <AiUsage3
      items={items}
      title="Machine pools"
      description="Leases are read from the daemon's /health; waiting requests keep their place between ticks."
    />
  );
}
