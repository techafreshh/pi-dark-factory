import { useMemo } from "react";
import CommandMenu1 from "@/components/techa/app-ui/command-menu/CommandMenu1.js";
import { useApi, type Project } from "@/lib/api";
import { href } from "@/lib/router";

const NAV = [
  { id: "go-overview", title: "Overview", detail: "Factory pulse, live laps, cost", shortcut: "G O", href: href("/") },
  { id: "go-projects", title: "Projects", detail: "Every onboarded repository", shortcut: "G P", href: href("/projects") },
  { id: "go-laps", title: "Laps", detail: "Every lap the factory ran", shortcut: "G L", href: href("/laps") },
  { id: "go-scheduling", title: "Scheduling", detail: "Slots, queues and lanes", shortcut: "G S", href: href("/scheduling") },
  { id: "go-activity", title: "Activity", detail: "Receipts from laps.log", shortcut: "G A", href: href("/activity") },
];

/** Techa CommandMenu1 adapted to hash navigation plus the onboarded projects. */
export function CommandMenu() {
  const { data } = useApi<{ rows: Project[] }>("api/projects", 60_000);
  const items = useMemo(
    () => [
      ...NAV.map((item) => ({ ...item, group: "Navigation" })),
      ...(data?.rows ?? []).map((p) => ({
        id: `project-${p.slug}`,
        group: "Projects",
        title: p.slug,
        detail: p.paused ? `paused · ${p.paused.reason}` : p.repo,
        shortcut: p.running ? "running" : undefined,
        href: href(`/projects/${p.slug}`),
      })),
    ],
    [data]
  );

  return (
    <CommandMenu1
      items={items}
      placeholder="Jump to a page or project…"
      triggerClassName="border-border/70 bg-muted/30 text-muted-foreground hover:bg-muted/50"
      onSelect={(item: { href?: string } | undefined) => {
        if (item?.href) window.location.hash = item.href.replace(/^#/, "");
      }}
    />
  );
}
