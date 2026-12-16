<!--
Template for the repo-root AGENTS.md operating manual the factory injects
into every lap stage (plan, implement, review, acceptance).

At onboarding, draft this file from the repo + PRD (the create-rules phases:
discover the stack and layout, analyze patterns, generate the rules). Replace
every placeholder with this product's real facts; never invent commands.
Validate with `dark-factory agents <slug> --lint --file AGENTS.md`, then review
and commit it at the repo root before the backlog/first lap.

This unfilled template intentionally fails lint until the placeholders are
replaced with real repo-specific guidance. Keep the final file under 12,000
characters and link deeper docs instead of duplicating them.
-->

# Agent operating rules — TODO product name

## Project overview

TBD: what this product is, who uses it, and the one-paragraph purpose.

## Tech stack

TBD: language(s), framework(s), package manager, database, test tooling, build tooling and versions.

## Commands

TBD: replace with the repository's real commands.

```sh
# install deps
# dev / run
# build
# test
# lint / typecheck
```

## Architecture and module map

TBD: folder responsibilities, dependency direction, entrypoints that stay thin, module ownership, and the file-size budget.

## Conventions and patterns

TBD: naming, error handling, logging, state/data access, migrations, auth, API patterns — link `DESIGN.md` / `docs/UI_LIBRARY.md` rather than duplicating UI rules.

## Testing

TBD: test layout, how to run focused tests, fixtures, and what behaviour must be covered.

## Environment and secrets

TBD: required environment-variable NAMES only (never values), local setup steps, and where deeper setup notes live.

## Do / Don't

- Do: TBD
- Don't: TBD
