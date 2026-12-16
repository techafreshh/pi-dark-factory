/**
 * Provider wire-format registry.
 *
 * A provider is identified in the factory by its completion endpoint path
 * (`/chat/completions`, `/responses`, `/messages`) rather than by Pi's internal
 * dialect token. The path is what a user recognizes from the provider's docs;
 * Pi's `models.json` still requires its dialect token, so the file boundary
 * translates between the two here.
 */
export type ModelDialectPath = "/chat/completions" | "/responses" | "/messages";

export interface ModelDialect {
  /** endpoint path appended to the provider's baseUrl */
  path: ModelDialectPath;
  /** value Pi's ~/.pi/agent/models.json expects in provider.api */
  piApi: string;
  label: string;
  /** how the API key rides the request */
  auth: "bearer" | "x-api-key";
}

export const MODEL_DIALECTS: readonly ModelDialect[] = [
  { path: "/chat/completions", piApi: "openai-completions", label: "Chat Completions", auth: "bearer" },
  { path: "/responses", piApi: "openai-responses", label: "Responses", auth: "bearer" },
  { path: "/messages", piApi: "anthropic-messages", label: "Anthropic Messages", auth: "x-api-key" },
];

const BY_PATH = new Map<string, ModelDialect>(MODEL_DIALECTS.map((d) => [d.path, d]));
const ALIASES: Record<string, ModelDialectPath> = {
  "chat/completions": "/chat/completions",
  "chat-completions": "/chat/completions",
  "completions": "/chat/completions",
  "openai-completions": "/chat/completions",
  "openai-chat-completions": "/chat/completions",
  "responses": "/responses",
  "openai-responses": "/responses",
  "messages": "/messages",
  "anthropic-messages": "/messages",
};

/** Resolve a dialect from either its endpoint path or a legacy Pi token.
 *  Trailing slashes are tolerated; an unknown value returns null. */
export function resolveModelDialect(input: unknown): ModelDialect | null {
  if (typeof input !== "string") return null;
  const raw = input.trim();
  if (!raw) return null;
  const path = raw.startsWith("/") ? raw.replace(/\/+$/, "") : ALIASES[raw.toLowerCase()];
  if (!path) return null;
  return BY_PATH.get(path.toLowerCase()) ?? null;
}

/** The user-facing endpoint path for a provider's stored api value. Unknown
 *  legacy values are returned unchanged so the UI can display them. */
export function modelDialectPath(input: unknown): string {
  return resolveModelDialect(input)?.path ?? (typeof input === "string" ? input : "");
}

/** The value Pi's models.json needs. Null when the dialect is unsupported. */
export function modelDialectPiApi(input: unknown): string | null {
  return resolveModelDialect(input)?.piApi ?? null;
}

export function supportedModelDialects(): readonly ModelDialect[] {
  return MODEL_DIALECTS;
}

export function supportedDialectPaths(): string {
  return MODEL_DIALECTS.map((d) => d.path).join(", ");
}
