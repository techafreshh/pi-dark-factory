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
   diff touching frontend files (`.tsx/.jsx/.vue/.svelte/.html/.css`,
   `web/`, `components/`, `pages/`, …) the gate reads git refs and requires:
   - Tailwind CSS installed/configured (dependency or `@tailwind`/`@import
     "tailwindcss"` directives);
   - `docs/UI_LIBRARY.md` recording an approved library (`coss`, `efferd`,
     `beUI`, `Preline`) with a `Why:` rationale;
   - `components.json` for React/Next repos.
   Failures enter the existing repair loop with a repair text naming the shape
   of the fix. Git read errors fail closed. `ui.enabled=false` disables the
   prompt injection and all UI gates for legacy/no-frontend repos.
3. **A visual gate in verify**. On UI diffs, verify reuses `captureTour`
   (desktop 1280×720 + mobile 390×844) in the runtime product-up window —
   even when no e2e suite exists — using routes from `screens.json`, scenario
   probe/readiness URLs, issue route hints and `/`. Screenshots are stored in
   the normal evidence run and passed by path into the review prompt. Zero
   shots (browser missing, app/boot/render failure) is a `visual` GateFailure;
   `ui.visual_gate=false` is the explicit opt-out.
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
early design-foundation issue, create `components.json` + `docs/UI_LIBRARY.md`,
establish tokens/typography/app shell/navigation/IA/responsive 360px/states,
and every UI issue carries a `## UI` section naming screens/routes, component
reuse and visible acceptance. The acceptance walk also judges visible UI
quality against the PRD's design direction, not only API endpoints.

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

`test/ui-policy.test.ts` covers policy resolution, path/issue classification,
route hints, contract lines, and the git gate (missing
Tailwind/ledger/components.json fail; complete setup passes; non-UI diff
skipped; `ui.enabled=false` skips). Prompt-contract tests pin skill inlining
and UI sections in slicer/plan/implement/review/acceptance/runtime-context;
`test/verify.test.ts` / `test/tick.test.ts` cover the UI gate, visual gate with
a fake `agent-browser`, screenshot paths in review, and rejection when
`VISUAL: PASS` is missing/FAIL.
