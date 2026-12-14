import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Factory-managed skills for lap agents — `pi-skills/` in this checkout ships
 * into instabox machines as a base64 tarball on PDF_PI_SKILLS_B64, and the
 * stage driver unpacks it into $HOME/.pi/agent/skills where pi's native
 * discovery (dist/core/skills.js: agentDir/skills, cwd/.pi/skills) lists every
 * SKILL.md in the stage's system prompt. Host and compose modes need no
 * channel: host stages read the directory through their own HOME and compose
 * bind-mounts ~/.pi — only machines freeze ~/.pi into a snapshot.
 *
 * Each top-level directory under pi-skills/ is one skill (a SKILL.md plus any
 * support files). Loose .md files in the root would ALSO load as skills — pi
 * treats direct .md children of the root as skills — so keep them in dirs.
 */

/** Test seam: tests point PDF_SKILLS_DIR at a temp tree (mirrors PDF_SSH_BIN). */
export function skillsSourceDir(): string {
  return process.env.PDF_SKILLS_DIR || join(import.meta.dir, "..", "pi-skills");
}

/** A base64 skills payload over this size means someone dropped a data dir
 *  into pi-skills/ — refuse rather than bloat every stage's ssh stdin. */
const MAX_B64_BYTES = 4 * 1024 * 1024;

/** Names of the skill directories currently shipped in pi-skills/. */
export function availableSkillNames(dir: string = skillsSourceDir()): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && existsSync(join(dir, e.name, "SKILL.md")))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Read one skill's SKILL.md body (frontmatter stripped), or null when the
 *  skill is absent. Used to inline required skills into stage prompts: Pi's
 *  native discovery only advertises the catalog, so an agent can ignore a
 *  skill forever unless the stage prompt carries its content. */
export function readSkillContent(name: string, dir: string = skillsSourceDir()): string | null {
  try {
    const raw = readFileSync(join(dir, name, "SKILL.md"), "utf8");
    const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
    return body || raw.trim();
  } catch {
    return null;
  }
}

/** Render the required skills as a prompt section. Empty when no requested
 *  skill exists in the tree, so callers can append unconditionally. */
export function renderSkillsBlock(names: string[]): string {
  const unique = [...new Set(names.filter(Boolean))];
  const found = unique
    .map((name) => ({ name, content: readSkillContent(name) }))
    .filter((x): x is { name: string; content: string } => !!x.content);
  if (found.length === 0) return "";
  return [
    "## REQUIRED SKILLS (inlined — apply before acting)",
    "",
    "The following factory skills are required for this stage. Their full instructions are inlined below — apply them concretely and name the skill(s) you used in your stage summary. The `<skills>` catalog in your system prompt remains available for additional on-demand skills.",
    "",
    ...found.flatMap(({ name, content }) => [`### SKILL: ${name} (pi-skills/${name}/SKILL.md)`, "", content, ""]),
  ]
    .join("\n")
    .trimEnd();
}

/**
 * base64 (single line) of a gzipped tar of the whole skills tree, or null
 * when the directory is absent, empty, or dotfiles-only. Sync on purpose:
 * buildMachineEnvFile is sync and runs per stage — a small text tar costs
 * milliseconds.
 */
export function collectSkillsB64(dir: string = skillsSourceDir()): string | null {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const hasContent = entries
    .filter((e) => !e.startsWith("."))
    .some((e) => {
      try {
        const st = statSync(join(dir, e));
        return st.isDirectory() || e.endsWith(".md");
      } catch {
        return false;
      }
    });
  if (!hasContent) return null;
  let out: string;
  try {
    out = execFileSync("bash", ["-c", `tar czf - -C ${escapeArg(dir)} . | base64 -w0`], {
      maxBuffer: MAX_B64_BYTES,
      // execFileSync's option is `timeout`: the old `timeoutMs` key was
      // silently ignored, so a wedged tar could hang every stage spawn
      timeout: 15000,
    })
      .toString()
      .trim();
  } catch (e) {
    console.error(`skills: tar of ${dir} failed (${e instanceof Error ? e.message : e}) — stages run without factory skills`);
    return null;
  }
  if (!out) return null;
  if (out.length > MAX_B64_BYTES) {
    console.error(`skills: pi-skills tar is ${out.length} base64 bytes (> ${MAX_B64_BYTES}) — not shipping it into stages`);
    return null;
  }
  return out;
}

function escapeArg(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Host-side twin of the machine channel: copy pi-skills/ into
 * $HOME/.pi/agent/skills so pi's discovery sees it in every host-side stage.
 * Only host- and compose-mode repos run stages here (compose bind-mounts
 * ~/.pi, so the sync reaches containers too); machine modes run every agent
 * stage in the lap's box and get the tree through PDF_PI_SKILLS_B64. Hash-gated like ensureHostExtension: stages re-sync
 * constantly and an unchanged tree must not churn the install. A vanished
 * or emptied tree also clears the install, so retiring a skill retires it
 * everywhere. Returns true when a payload is installed.
 */
export function syncHostSkills(target: string = join(homedir(), ".pi", "agent", "skills")): boolean {
  const signature = treeSignature(skillsSourceDir());
  if (!signature) {
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    return false;
  }
  if (existsSync(target) && treeSignature(target) === signature) return true;
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(skillsSourceDir(), target, { recursive: true });
  return true;
}

/** Stable content signature of the tree (relative paths + file bytes), or
 *  null when absent, unreadable, empty, or dotfiles-only. */
function treeSignature(dir: string): string | null {
  let files: string[];
  try {
    files = [];
    const walk = (rel: string) => {
      for (const e of readdirSync(join(dir, rel))) {
        if (e.startsWith(".")) continue;
        const r = rel ? `${rel}/${e}` : e;
        if (statSync(join(dir, r)).isDirectory()) walk(r);
        else files.push(r);
      }
    };
    walk("");
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  const h = createHash("sha256");
  for (const f of files.sort()) {
    h.update(f);
    h.update("\0");
    h.update(readFileSync(join(dir, f)));
    h.update("\0");
  }
  return h.digest("hex");
}
