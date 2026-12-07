import type { ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { cn } from "@/lib/utils";

/** Small console primitives the pages share. */

export function Card({
  className,
  children,
  interactive,
}: {
  className?: string;
  children: ReactNode;
  /** lift on hover — only for cards that are actually clickable */
  interactive?: boolean;
}) {
  return (
    <section
      data-slot="card"
      className={cn(
        "relative rounded-lg border border-border bg-card/90 text-card-foreground shadow-card",
        interactive && "transition-[border-color,background-color,transform] duration-200 hover:-translate-y-0.5 hover:border-border-strong hover:bg-card-hover",
        className
      )}
    >
      {children}
    </section>
  );
}

export function CardHeader({
  title,
  description,
  action,
  icon,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex items-start justify-between gap-3 border-b border-border/80 px-4 py-3", className)}>
      <div className="flex min-w-0 items-start gap-2.5">
        {icon && <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border border-border bg-muted/60 text-muted-foreground">{icon}</span>}
        <div className="min-w-0">
          <h2 className="text-sm font-medium tracking-tight">{title}</h2>
          {description && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>}
        </div>
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}

const TONES = {
  neutral: "border-border bg-muted text-muted-foreground",
  ok: "border-ok/30 bg-ok/10 text-ok",
  warn: "border-warn/30 bg-warn/10 text-warn",
  bad: "border-bad/30 bg-bad/10 text-bad",
  info: "border-info/30 bg-info/10 text-info",
  violet: "border-violet/30 bg-violet/10 text-violet",
  orange: "border-orange/30 bg-orange/10 text-orange",
  cyan: "border-cyan/30 bg-cyan/10 text-cyan",
} as const;
export type Tone = keyof typeof TONES;

const DOT_TONES: Record<Tone, string> = {
  neutral: "bg-muted-foreground/60",
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  info: "bg-info",
  violet: "bg-violet",
  orange: "bg-orange",
  cyan: "bg-cyan",
};

export function StatusDot({ tone = "neutral", pulse, className }: { tone?: Tone; pulse?: boolean; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-1.5 shrink-0 rounded-full", DOT_TONES[tone], pulse && "animate-live", className)} />;
}

export function Badge({
  tone = "neutral",
  className,
  children,
  title,
  dot,
}: {
  tone?: Tone;
  className?: string;
  children: ReactNode;
  title?: string;
  dot?: boolean;
}) {
  return (
    <span
      title={title}
      className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-sm border px-1.5 py-0.5 text-[11px] font-medium leading-none", TONES[tone], className)}
    >
      {dot && <StatusDot tone={tone} pulse={tone === "info"} />}
      {children}
    </span>
  );
}

/** one colour per lap outcome, used by badges and the outcome chart */
export const STATUS: Record<string, { tone: Tone; color: string; label: string }> = {
  running: { tone: "info", color: "#58a6ff", label: "running" },
  merged: { tone: "ok", color: "#46b95c", label: "merged" },
  blocked: { tone: "bad", color: "#f06a6a", label: "blocked" },
  error: { tone: "orange", color: "#f08a4b", label: "error" },
  billing_hold: { tone: "warn", color: "#d6a242", label: "billing hold" },
  infra_deferred: { tone: "violet", color: "#a78bfa", label: "infra deferred" },
  needs_context: { tone: "warn", color: "#e3b341", label: "needs context" },
  no_action: { tone: "neutral", color: "#6e7681", label: "no action" },
  interrupted: { tone: "neutral", color: "#8a96a3", label: "interrupted" },
  unended: { tone: "neutral", color: "#3d4752", label: "unended" },
};

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { tone: "neutral" as Tone, label: status };
  return (
    <Badge tone={s.tone} dot={status === "running"}>
      {s.label}
    </Badge>
  );
}

export const EXIT_TONE = (exit: string | null): Tone =>
  exit === null ? "info" : exit === "ok" ? "ok" : exit === "interrupted" ? "neutral" : exit === "timeout" ? "orange" : "bad";

export function Button({
  className,
  children,
  active,
  variant = "default",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean; variant?: "default" | "ghost" | "subtle" | "danger" }) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "inline-flex h-8 items-center gap-1.5 rounded-sm border px-2.5 text-xs font-medium outline-none transition-[color,background-color,border-color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
        variant === "default" && "border-input bg-background text-foreground hover:border-border-strong hover:bg-muted",
        variant === "ghost" && "border-transparent bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
        variant === "subtle" && "border-border bg-muted/60 text-foreground hover:bg-muted",
        variant === "danger" && "border-bad/30 bg-bad/10 text-bad hover:bg-bad/20",
        active && "border-ring/50 bg-ring/10 text-info",
        className
      )}
    >
      {children}
    </button>
  );
}

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={cn(
        "h-8 w-full rounded-sm border border-input bg-background px-2.5 text-sm text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground/70 hover:border-border-strong focus-visible:border-ring/60 focus-visible:ring-2 focus-visible:ring-ring/30",
        className
      )}
    />
  );
}

export function Select({ className, children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={cn("h-8 rounded-sm border border-input bg-background px-2 text-xs text-foreground outline-none transition-colors hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring", className)}
    >
      {children}
    </select>
  );
}

export function Empty({ children, className, icon, action }: { children: ReactNode; className?: string; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div className={cn("flex flex-col items-center justify-center px-4 py-10 text-center text-sm text-muted-foreground", className)}>
      {icon && <div className="mb-3 grid size-9 place-items-center rounded-lg border border-border bg-muted/50 text-muted-foreground">{icon}</div>}
      <div className="max-w-md">{children}</div>
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export function Kpi({
  label,
  value,
  hint,
  tone,
  spark,
  delta,
  icon,
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  hint?: ReactNode;
  tone?: string;
  spark?: ReactNode;
  delta?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("group overflow-hidden px-4 py-3 transition-colors hover:border-border-strong", className)}>
      <div className="flex items-center justify-between gap-2">
        <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{label}</div>
        {icon && <span className="text-muted-foreground/70 transition-colors group-hover:text-muted-foreground">{icon}</span>}
      </div>
      <div className="mt-1.5 flex items-end justify-between gap-2">
        <div className={cn("font-mono text-2xl leading-none tabular tracking-tight", tone)}>{value}</div>
        {delta}
      </div>
      {spark && <div className="mt-2 h-8">{spark}</div>}
      {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
    </Card>
  );
}

/** A slim horizontal meter for caps, quotas and success rates. */
export function Meter({
  value,
  max = 100,
  tone = "info",
  className,
  label,
  showTrack = true,
}: {
  value: number;
  max?: number;
  tone?: Tone;
  className?: string;
  label?: string;
  showTrack?: boolean;
}) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={0}
      aria-valuemax={Math.round(max)}
      className={cn("h-1.5 w-full overflow-hidden rounded-full", showTrack && "bg-muted", className)}
    >
      <div className={cn("h-full rounded-full transition-[width] duration-500", DOT_TONES[tone])} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("animate-shimmer rounded-sm bg-muted/60", className)} />;
}

export function Table({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("overflow-x-auto", className)}>
      <table className="w-full border-collapse text-[13px]">{children}</table>
    </div>
  );
}

export function Th({
  children,
  className,
  sortKey,
  sort,
  order,
  onSort,
  align,
}: {
  children?: ReactNode;
  className?: string;
  sortKey?: string;
  sort?: string;
  order?: string;
  onSort?: (key: string) => void;
  align?: "right";
}) {
  const active = sortKey && sort === sortKey;
  const Icon = !active ? ArrowUpDown : order === "asc" ? ArrowUp : ArrowDown;
  return (
    <th
      aria-sort={active ? (order === "asc" ? "ascending" : "descending") : undefined}
      className={cn(
        "sticky top-0 z-[1] h-9 whitespace-nowrap border-b border-border bg-card/95 px-3 text-left text-[11px] font-medium uppercase tracking-wider text-muted-foreground backdrop-blur",
        align === "right" && "text-right",
        className
      )}
    >
      {sortKey && onSort ? (
        <button
          type="button"
          onClick={() => onSort(sortKey)}
          className={cn("-mx-1 inline-flex items-center gap-1 rounded px-1 py-0.5 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring", active && "text-foreground")}
        >
          {children}
          <Icon className={cn("size-3", !active && "opacity-40")} />
        </button>
      ) : (
        children
      )}
    </th>
  );
}

export function Td({ children, className, align, title }: { children?: ReactNode; className?: string; align?: "right"; title?: string }) {
  return (
    <td title={title} className={cn("border-b border-border/60 px-3 py-2 align-middle", align === "right" && "text-right tabular", className)}>
      {children}
    </td>
  );
}

export function Tr({ children, onClick, href, className }: { children: ReactNode; onClick?: () => void; href?: string; className?: string }) {
  const go = href ? () => (window.location.hash = href.replace(/^#/, "")) : onClick;
  return (
    <tr
      onClick={go}
      onKeyDown={(e) => go && (e.key === "Enter" || e.key === " ") && (e.preventDefault(), go())}
      tabIndex={go ? 0 : undefined}
      className={cn("transition-colors", go && "cursor-pointer outline-none hover:bg-muted/40 focus-visible:bg-muted/50", className)}
    >
      {children}
    </tr>
  );
}

export function Link({ href, children, className, external }: { href: string; children: ReactNode; className?: string; external?: boolean }) {
  return (
    <a
      href={href}
      onClick={(e) => e.stopPropagation()}
      target={external ? "_blank" : undefined}
      rel={external ? "noreferrer" : undefined}
      className={cn("rounded text-info outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring", className)}
    >
      {children}
    </a>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return <div className="rounded-md border border-bad/30 bg-bad/10 px-3 py-2 text-sm text-bad">{children}</div>;
}

/** A labelled micro-section used above dense groups. */
export function SectionLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("px-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/80", className)}>{children}</div>;
}
