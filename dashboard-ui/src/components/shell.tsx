import { useState, type ReactNode } from "react";
import { Activity, Boxes, ChevronRight, Cpu, KeyRound, LayoutDashboard, ListOrdered, Network, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { CommandMenu } from "@/components/console/command-menu";
import { useApi, type Summary } from "@/lib/api";
import { ago } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Badge, StatusDot } from "@/components/ui";

const GROUPS = [
  {
    label: "Monitor",
    items: [
      { href: "#/", label: "Overview", icon: LayoutDashboard, match: (p: string) => p === "/" },
      { href: "#/scheduling", label: "Scheduling", icon: Network, match: (p: string) => p.startsWith("/scheduling") },
      { href: "#/activity", label: "Activity", icon: Activity, match: (p: string) => p.startsWith("/activity") },
    ],
  },
  {
    label: "Work",
    items: [
      { href: "#/projects", label: "Projects", icon: Boxes, match: (p: string) => p.startsWith("/projects") },
      { href: "#/laps", label: "Laps", icon: ListOrdered, match: (p: string) => p.startsWith("/laps") },
    ],
  },
  {
    label: "Configure",
    items: [
      { href: "#/models", label: "Models", icon: Cpu, match: (p: string) => p.startsWith("/models") },
      { href: "#/secrets", label: "Secrets", icon: KeyRound, match: (p: string) => p.startsWith("/secrets") },
    ],
  },
];
const NAV = GROUPS.flatMap((g) => g.items);

const COLLAPSE_KEY = "pdf-sidebar-collapsed";

function SidebarStatus() {
  const { data } = useApi<Summary>("api/summary", 60_000);
  if (!data) return <span className="text-[11px] text-muted-foreground/60">reading ledger…</span>;
  const s = data.scheduler;
  const ticks = s.ticks_running.length;
  return (
    <span className="flex flex-col gap-1 text-[11px] leading-tight text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <StatusDot tone={s.daemon_up ? "ok" : "bad"} pulse={s.daemon_up} />
        {s.daemon_up ? "daemon up" : "daemon unreachable"}
        {s.next_pass_at && <span className="text-muted-foreground/60">· next {ago(s.next_pass_at)}</span>}
      </span>
      <span className="flex items-center gap-2">
        <span>{ticks ? `${ticks} tick${ticks === 1 ? "" : "s"} running` : "no ticks running"}</span>
        {data.kpis.blocked_issues > 0 && <Badge tone="bad">{data.kpis.blocked_issues} blocked</Badge>}
      </span>
    </span>
  );
}

/** app shell: grouped sidebar on wide screens (collapsible, remembered per
 *  browser), a sticky top bar with the command palette, and a bottom tab bar
 *  on phones. */
export function Shell({ path, children }: { path: string; children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const toggle = () =>
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSE_KEY, c ? "0" : "1");
      } catch {}
      return !c;
    });
  const Toggle = collapsed ? PanelLeftOpen : PanelLeftClose;
  const current = NAV.find((n) => n.match(path));

  return (
    <div className="flex min-h-full">
      <aside
        className={cn(
          "sticky top-0 hidden h-screen shrink-0 flex-col border-r border-sidebar-border bg-sidebar/90 py-3 backdrop-blur transition-[width] duration-200 md:flex",
          collapsed ? "w-[60px] px-2" : "w-[232px] px-3"
        )}
      >
        <div className={cn("mb-5 flex items-center", collapsed ? "flex-col gap-2" : "justify-between")}>
          <a href="#/" title="pi-dark-factory" className="flex items-center gap-2 rounded-md px-1 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-md border border-border-strong bg-foreground text-[14px] font-semibold text-background shadow-card">
              π
            </span>
            {!collapsed && <span className="tracking-tight">pi-dark-factory</span>}
          </a>
          <button
            type="button"
            onClick={toggle}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Toggle className="size-4" aria-hidden />
          </button>
        </div>

        <nav aria-label="Main" className="flex flex-col gap-4">
          {GROUPS.map((group) => (
            <div key={group.label} className="flex flex-col gap-0.5">
              {!collapsed && <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground/50">{group.label}</div>}
              {group.items.map(({ href, label, icon: Icon, match }) => {
                const active = match(path);
                return (
                  <a
                    key={href}
                    href={href}
                    aria-current={active ? "page" : undefined}
                    aria-label={collapsed ? label : undefined}
                    title={collapsed ? label : undefined}
                    className={cn(
                      "group relative flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                      collapsed && "justify-center px-0",
                      active ? "bg-sidebar-accent text-foreground" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                    )}
                  >
                    {active && !collapsed && <span aria-hidden className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-info" />}
                    <Icon className={cn("size-4 shrink-0", active && "text-info")} aria-hidden />
                    {!collapsed && label}
                  </a>
                );
              })}
            </div>
          ))}
        </nav>

        <div className={cn("mt-auto border-t border-sidebar-border pt-3", collapsed ? "px-0" : "px-2")}>
          {!collapsed ? (
            <SidebarStatus />
          ) : (
            <span className="flex justify-center"><StatusDot tone="ok" pulse /></span>
          )}
        </div>
      </aside>

      <div className="min-w-0 flex-1 pb-16 md:pb-0">
        <header className="sticky top-0 z-30 flex h-12 items-center gap-3 border-b border-border/70 bg-background/95 px-3 md:px-5">
          <a href="#/" className="flex items-center gap-2 text-sm font-semibold md:hidden">
            <span aria-hidden className="grid size-6 place-items-center rounded-md bg-foreground text-[12px] text-background">π</span>
            pi-dark-factory
          </a>
          <span className="hidden text-xs text-muted-foreground md:inline">{current ? current.label : path.startsWith("/config") ? "Settings" : "Not found"}</span>
          <div className="ml-auto w-44 sm:w-64 lg:w-80">
            <CommandMenu />
          </div>
        </header>
        <main className="mx-auto w-full max-w-7xl px-3 py-4 sm:px-4 md:px-6 md:py-5">{children}</main>
      </div>

      <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-background/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden">
        <div className="grid grid-cols-7">
          {NAV.map(({ href, label, icon: Icon, match }) => {
            const active = match(path);
            return (
              <a
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={cn("flex flex-col items-center gap-1 py-2 text-[10px] font-medium outline-none transition-colors", active ? "text-info" : "text-muted-foreground")}
              >
                <Icon className="size-5" aria-hidden />
                {label}
              </a>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

export function PageHeader({ crumbs, title, description, actions }: {
  crumbs?: { label: string; href?: string }[]; title: ReactNode; description?: ReactNode; actions?: ReactNode;
}) {
  return (
    <header className="mb-5">
      {crumbs && crumbs.length > 0 && (
        <nav aria-label="Breadcrumb" className="mb-2 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
          {crumbs.map((c, i) => (
            <span key={i} className="flex items-center gap-1">
              {i > 0 && <ChevronRight className="size-3" aria-hidden />}
              {c.href ? <a href={c.href} className="rounded hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">{c.label}</a> : <span className="text-foreground/80">{c.label}</span>}
            </span>
          ))}
        </nav>
      )}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight md:text-[22px]">{title}</h1>
          {description && <div className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{description}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}
