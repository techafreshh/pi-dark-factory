/** Vendored Techa components are plain JS (allowJs); these ambient modules
 *  give the adapted prop contracts the dashboard uses. */

interface TechaUsageRow {
  label: string;
  input: number;
  output: number;
  cost?: number;
}

interface TechaPoolItem {
  id: string;
  label: string;
  hint?: string;
  used: number;
  cap: number;
  unit?: string;
}

interface TechaPipelineStep {
  label: string;
  state: "done" | "running" | "queued" | "failed";
  detail?: string;
}

interface TechaCommandItem {
  id: string;
  group?: string;
  title: string;
  detail?: string;
  shortcut?: string;
  icon?: unknown;
  href?: string;
}

declare module "@/components/techa/app-ui/ai-usage/AiUsage1.js" {
  export default function AiUsage1(props: {
    ranges: Record<string, TechaUsageRow[]>;
    title?: string;
    description?: string;
  }): import("react").JSX.Element;
}

declare module "@/components/techa/app-ui/ai-usage/AiUsage3.js" {
  export default function AiUsage3(props: {
    items: TechaPoolItem[];
    title?: string;
    description?: string;
  }): import("react").JSX.Element;
}

declare module "@/components/techa/app-ui/agent-activity/AgentActivity3.js" {
  export default function AgentActivity3(props: {
    steps?: TechaPipelineStep[];
    title?: string;
    description?: string;
    elapsed?: string;
    total?: string;
    onSelect?: (step: TechaPipelineStep, index: number) => void;
  }): import("react").JSX.Element;
}

declare module "@/components/techa/app-ui/command-menu/CommandMenu1.js" {
  export default function CommandMenu1(props: {
    items?: TechaCommandItem[];
    onSelect?: (item: TechaCommandItem) => void;
    placeholder?: string;
    triggerClassName?: string;
  }): import("react").JSX.Element;
}
