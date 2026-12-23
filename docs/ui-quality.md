# UI quality — skill injection, the UI contract gate and visual review

Status: implemented 2026-12-14. Behavioral gates prove a lap's product works;
this layer proves the frontend was built as a real UI. It exists because two
repos built after the UI router shipped (`marginalia`, `prymal-farm-system`)
still came out as UI slop:

- the UI router was only advertised through Pi's native `<skills>` catalog; no
  stage prompt required opening it. Across 698 lap transcripts its `SKILL.md`
  was opened once — and that planner chose plain CSS over a library;
  `web-design-guidelines` and `transitions-dev` were never opened;
- neither repo installed Tailwind or an approved UI library, created
  `components.json`/`docs/UI_LIBRARY.md`, or was screenshot-checked per lap;
- acceptance criteria were probe-shaped (strings/comments/tokens), so
  unstyled pages, missing layout/padding, raw controls and a single 5,656-line
  `App.tsx` passed verify, review and PRD acceptance as green.

The fix has four layers:

1. **Required skills are inlined into stage prompts** (`src/skill-policy.ts`,
   `src/skills.ts`). Pi's native catalog stays as a fallback for extra
   on-demand skills; matching skills are detected deterministically:
   - UI issues: `ui`, `web-design-guidelines` (+ `agent-browser` for
     implement/review, `transitions-dev` for motion vocabulary);
   - README/docs/presentable issues: `create-readme`;
   - probe/runtime repair and scenario issues: `scenario-harness`;
   - `acceptance` stage and `[prd-gap]` planners: `prd-acceptance`
     (+ `agent-browser`);
   - code stages: `software-engineering` when the skill exists.
   The full `SKILL.md` body is embedded in a `## REQUIRED SKILLS` section, and
   each stage also gets explicit UI obligations.
2. **A deterministic UI contract gate in verify** (`src/ui-policy.ts`). For any
   diff touching frontend files (`.tsx/.jsx/.vue/.svelte/.html/.css`, EJS /
   Handlebars / Twig / Nunjucks / Liquid templates, `web/`, `components/`,
   `pages/`, `dashboard/`, client scripts under `public/js` or `static/js`, …)
   the gate reads git refs and requires:
   - Tailwind CSS installed/configured (dependency or `@tailwindcss` /
     `@import "tailwindcss"` directives);
   - `docs/UI_LIBRARY.md` recording an approved library (`coss`, `efferd`,
     `beUI`, `Preline`) with a `Why:` rationale;
   - `components.json` for React/Next repos;
   - a valid repo-root `DESIGN.md` — the project-owned, PRD-derived visual
     brief (`src/design.ts`: Visual direction, concrete Color tokens,
     Typography, Layout and spacing, Components, Motion, Responsive behavior,
     Do / Don't; no placeholders or copied brand identities). Onboarding sets
     it up with the `design` verb (drafts from the PRD with the plan model,
     validates via the same `evaluateDesignDoc` rules, `--lint` for edits);
     the onboarding flow commits it before the backlog/first lap and the gate
     is the backstop for older repos;
   - **real component usage in the changed UI files** — React/Next: at least
     one changed component/template imports or adds an approved component
     (`components/ui/`, `@coss/`, `@efferd/`, `@beui/`, `@ui-sdk/`); plain
     Tailwind: Preline markup/plugin usage (`hs-*`/`data-hs-*` classes,
     `preline/dist` or `@preline/` imports) in the changed templates/scripts;
     and no changed CSS may define a hand-rolled component layer
     (`.btn/.card/.field/.badge/.alert/.skeleton/...`) while the ledger claims
     an approved library. The ledger must describe what the code actually
     uses, not just name a library.
   Failures enter the existing repair loop with a repair text naming the shape
   of the fix. Git read errors fail closed. `ui.enabled=false` disables the
   prompt injection and all UI gates for legacy/no-frontend repos.

   **`@ui-sdk/*` additive behavior layer.** For custom composite widgets the
   approved styled library does not ship (pickers, kanban, rating/steppers,
   command palettes), React 19+ repos may add `@ui-sdk/core` + `@ui-sdk/react`
   as a headless behavior layer under their Tailwind/styled components. The
   gate requires exact-pinned versions (no `^`/`~`/`latest`) and a
   `@ui-sdk` behavior-layer record (with `Why:`) in `docs/UI_LIBRARY.md`; it
   never satisfies the approved-library ledger requirement on its own. The
   `ui` skill carries the install/docs/testing rules (bundled `llms.txt`
   docs, `@ui-sdk/core/testing`, no `npx skills` installer, no project/agent
   MCP config — use only factory-configured MCP servers).

   **MCP catalog tools (pi built-in MCP).** Pi 1.3+ ships MCP support: the
   operator configures servers once in the factory user's
   `~/.pi/agent/mcp.json` (e.g. a UI catalog MCP for search/get/install
   commands). Host/compose stages read it through the `~/.pi` bind mount;
   machine stages receive `mcp.json` + `mcp-auth.json` over the stage env
   channel and the driver materializes them under `$HOME/.pi/agent/` before
   pi starts. Stage `--tools` allowlists include `mcp__<server>__*` for every
   enabled factory server (plus `codemode`/`tool_search` when the server's
   exposure needs them), so MCP tools are available while project `.pi/mcp.json`
   cannot add unapproved servers. The runtime brief names the configured
   servers; the `ui` skill tells the agent to use catalog MCP tools for
   discovery first and still install via the CLI, read/own the landed source
   and record the pick in `docs/UI_LIBRARY.md`.
3. **A visual gate in verify**. On UI diffs, verify reuses `captureTour`
   (desktop 1280×720 + mobile 390×844) in the runtime product-up window —
   even when no e2e suite exists — using routes from `screens.json`, scenario
   probe/readiness URLs, issue route hints and `/`. Screenshots are stored in
   the normal evidence run and passed by path into the review prompt. Zero
   shots (browser missing, app/boot/render failure) is a `visual` GateFailure;
   `ui.visual_gate=false` is the explicit opt-out.
   - **Authenticated screens:** `screens.json` may be an object
     `{ "setup": "<shell commands>", "routes": [...] }` (legacy array still
     works). `setup` runs inside the tour's agent-browser session before the
     screenshots with `$BASE_URL` and `$PORT` set and the repo's declared
     product secrets (`secrets.env`, not `pass_env`) exported on both host and
     machine lanes — sign in through a dev-login route or a seeded login form
     so `/dashboard`, `/app/*` and other protected screens are captured as the
     real UI instead of the login redirect. A failing setup fails the visual
     gate with a clear note that includes the script's exit code and its
     redacted stdout/stderr tail; the acceptance walk prompt tells the agent to
     author `setup` and the authenticated routes when the product has a login.
     A walk-authored `screens.json` is validated by running its `setup` against
     the live product before it is installed: a failing setup is rejected (the
     previous factory-state file stays in place and the receipt names the
     redacted detail), so one bad tour setup cannot wedge every later visual
     gate. Never put literal credentials in `screens.json`; reference env vars.
   - The tour is still anonymous when no setup is provided — the old behavior
     is the default, not a requirement. Repos with login-gated key screens
     should author `setup` and the protected routes.
4. **The reviewer must judge the UI** (`src/stages/review.ts`, `tick.ts`).
   UI issues get inlined skills and a `## UI / visual review` contract:
   raw controls, missing layout/padding, typography/token drift, absent
   navigation/IA, monolithic page/App.tsx, horizontal scroll at 360px, missing
   loading/empty/error/disabled states, inline-style pages when Tailwind +
   library exist, missing ledger/registry updates, or mixed/paid libraries
   are HIGH findings that must reject. When screenshots were captured the
   reviewer must emit `VISUAL: PASS` or `VISUAL: FAIL`; an APPROVE without
   `VISUAL: PASS` (or with `VISUAL: FAIL`) is rejected by tick.

The plan/implement prompts and slicer encode the same contract: web projects
must install Tailwind + an approved library in the walking skeleton or an
early design-foundation issue, create `components.json` + `docs/UI_LIBRARY.md`
+ `DESIGN.md` (from the PRD design direction, or keep the onboarding-committed
brief as source of truth), establish tokens/typography/app shell/navigation/IA/
responsive 360px/states, and every UI issue carries a `## UI` section naming
screens/routes, component reuse from `DESIGN.md`/`docs/UI_LIBRARY.md` and
visible acceptance. Approved installs go through the registry CLI
(`npx shadcn@latest add @coss/<name>`, `@efferd/<block>`, `@beui/<slug>`), not
hand-fetched raw registry JSON; landing/marketing/pricing pages on React/Next
start from approved section blocks (efferd/beUI) instead of hand-composing
primitives; plain-Tailwind repos use Preline markup/plugins instead of a
custom `.btn/.card/...` CSS layer. The acceptance walk also judges visible UI
quality against the PRD's design direction and `DESIGN.md`, not only API
endpoints.

## Config

```jsonc
"ui": {
  "enabled": true,        // false = legacy escape hatch (no skills/gates)
  "enforce": true,        // deterministic Tailwind + library ledger gate
  "visual_gate": true     // desktop+mobile screenshots + VISUAL review gate
}
```

Defaults are true in `src/config.ts`; `ui` is patchable via the dashboard
settings allowlist (`opsSetConfig`, `factoryd`). A repo that cannot be gated
yet opts out explicitly, with a reason recorded next to the change.

## Tests

`test/design.test.ts` covers `evaluateDesignDoc` (valid/incomplete/placeholder),
the PRD→`DESIGN.md` prompt, generation retries and `opsDesignDraft`/lint;
`test/darkfactory-cli.test.ts` and `test/factoryd.test.ts` cover the `design`
verb/route. `test/ui-policy.test.ts` covers policy resolution, path/issue
classification, route hints, contract lines, and the git gate (missing
Tailwind/ledger/components.json/DESIGN.md fail; @ui-sdk pins/ledger rules;
complete setup passes; non-UI diff skipped; `ui.enabled=false` skips).
Prompt-contract tests pin skill inlining and UI sections in
slicer/plan/implement/review/acceptance/runtime-context; `test/verify.test.ts`
/ `test/tick.test.ts` cover the UI gate, visual gate with a fake
`agent-browser`, screenshot paths in review, and rejection when `VISUAL: PASS`
is missing/FAIL.
