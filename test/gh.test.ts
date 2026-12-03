import { describe, expect, test } from "bun:test";
import { activeWorkflowCount, authorLogin, labelNames, parseRepoVisibility, waitChecks } from "../src/gh";
import type { CheckState, GhApi } from "../src/gh";

describe("authorLogin (gh boundary normalization)", () => {
  test("the real gh shape — an author object — normalizes to the login", () => {
    // verbatim from `gh issue list --json number,author` (qed, gh 2.45, 2026-11-09)
    const real = { id: "MDQ6VXNlcjY3NTEyODAx", is_bot: false, login: "techafreshh", name: "Techa" };
    expect(authorLogin(real)).toBe("techafreshh");
  });

  test("string entries (test fakes) pass; anything without a login is undefined", () => {
    expect(authorLogin("acme")).toBe("acme");
    expect(authorLogin({ id: "x", name: "no login" })).toBeUndefined();
    expect(authorLogin({ login: "" })).toBeUndefined();
    expect(authorLogin(null)).toBeUndefined();
    expect(authorLogin(undefined)).toBeUndefined();
    expect(authorLogin("")).toBeUndefined();
  });
});

describe("labelNames (gh boundary normalization)", () => {
  test("the real gh shape — label objects — normalizes to names", () => {
    // verbatim from `gh issue list --json labels` (sigkill, 2026-11-01):
    // before this fix, .includes("discovery") against these objects never
    // matched, so discovery promotion, skip_labels, and needs-info were all
    // silently dead in production
    const real = [
      { id: "LA_kwDOVfFmqc8AAAADAgm0Kw", name: "discovery", description: "", color: "5319e5" },
    ];
    expect(labelNames(real)).toEqual(["discovery"]);
  });

  test("string entries (test fakes) pass through", () => {
    expect(labelNames(["discovery", "held"])).toEqual(["discovery", "held"]);
  });

  test("mixed shapes, junk, and non-arrays never explode", () => {
    expect(labelNames([{ name: "a" }, "b", { id: "no-name" }, null, 42])).toEqual(["a", "b"]);
    expect(labelNames(undefined)).toEqual([]);
    expect(labelNames("discovery")).toEqual([]);
    expect(labelNames([])).toEqual([]);
  });
});

/** Minimal gate seam: only the two methods waitChecks reads. The check states
 *  use the captured normalized vocabulary (SUCCESS/FAILURE/PENDING). */
const gateGh = (checks: CheckState[], workflows: number | (() => Promise<number>)): GhApi =>
  ({
    prChecks: async () => checks,
    workflowCount: typeof workflows === "function" ? workflows : async () => workflows,
  }) as unknown as GhApi;

describe("activeWorkflowCount (CI evidence)", () => {
  test("counts only active workflows — disabled ones can never produce a check-run", () => {
    // the wire shape is `gh api repos/<repo>/actions/workflows` (recorded
    // 2026-12-03 from scrapline): a workflows array with per-entry state
    const raw = {
      total_count: 2,
      workflows: [
        { id: 415002176, name: "ci", path: ".github/workflows/ci.yml", state: "active" },
        { id: 415002177, name: "old", path: ".github/workflows/old.yml", state: "disabled_manually" },
      ],
    };
    expect(activeWorkflowCount(raw)).toBe(1);
    expect(activeWorkflowCount({ total_count: 0, workflows: [] })).toBe(0);
  });

  test("a malformed answer throws so the gate fails closed", () => {
    expect(() => activeWorkflowCount({ total_count: 1 })).toThrow(/malformed workflow list/);
    expect(() => activeWorkflowCount(null)).toThrow(/malformed workflow list/);
  });
});

describe("waitChecks (CI gate)", () => {
  test("required_checks [] disables the gate", async () => {
    const gh = gateGh([{ name: "build", state: "FAILURE" }], 1);
    expect(await waitChecks(gh, 1, [], 60_000)).toEqual({ pass: true, detail: "no required checks configured" });
  });

  test("['*'] with no workflows passes at once — the repo genuinely has no CI", async () => {
    const gh = gateGh([], 0);
    const r = await waitChecks(gh, 1, ["*"], 60_000, { graceMs: 60_000, pollMs: 1 });
    expect(r.pass).toBe(true);
    expect(r.detail).toContain("no CI workflows");
  });

  test("['*'] with workflows and zero check-runs FAILS after the grace — no silent merge", async () => {
    // the scrapline #34 shape: a queued/cancelled run attaches no check-run,
    // so the rollup stays empty while the repo does have CI
    const gh = gateGh([], 1);
    const r = await waitChecks(gh, 1, ["*"], 60_000, { graceMs: 20, pollMs: 1 });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("no checks were reported");
    expect(r.detail).toContain("refusing to merge without CI");
  });

  test("['*'] with unreadable workflows fails closed", async () => {
    const gh = gateGh([], () => Promise.reject(new Error("rate limited")));
    const r = await waitChecks(gh, 1, ["*"], 60_000, { graceMs: 20, pollMs: 1 });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("could not be read");
  });

  test("['*'] fails fast on a reported failure", async () => {
    const gh = gateGh([{ name: "build", state: "FAILURE" }], 1);
    const r = await waitChecks(gh, 1, ["*"], 60_000, { graceMs: 60_000, pollMs: 1 });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("CI checks failed: build");
  });

  test("['*'] passes only when every reported check has settled green", async () => {
    const gh = gateGh(
      [
        { name: "build", state: "SUCCESS" },
        { name: "lint", state: "SUCCESS" },
      ],
      1
    );
    expect((await waitChecks(gh, 1, ["*"], 60_000, { graceMs: 60_000, pollMs: 1 })).pass).toBe(true);
  });

  test("a named check that never reports fails closed after the timeout", async () => {
    const gh = gateGh([], 1);
    const r = await waitChecks(gh, 1, ["build"], 20, { pollMs: 1 });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("never reported: build");
  });

  test("a named check passes when it has settled", async () => {
    const gh = gateGh([{ name: "build", state: "SUCCESS" }], 1);
    expect((await waitChecks(gh, 1, ["build"], 60_000, { pollMs: 1 })).pass).toBe(true);
  });
});

describe("parseRepoVisibility (gh boundary normalization)", () => {
  test("the captured real shape — gh 2.45.0, `gh repo view --json visibility`", () => {
    // verbatim capture: gh repo view techafreshh/pi-dark-factory --json visibility
    // (gh 2.45.0, 2026-11-14 — exactly this, no isPrivate field)
    expect(parseRepoVisibility('{"visibility":"PUBLIC"}')).toBe("PUBLIC");
    expect(parseRepoVisibility('{"visibility":"private"}')).toBe("PRIVATE"); // normalized uppercase defensively
  });
  test("unreadable answers fail through null (the publish gate then fails closed)", () => {
    expect(parseRepoVisibility("gh: rate limited")).toBeNull();
    expect(parseRepoVisibility("{}")).toBeNull();
    expect(parseRepoVisibility('{"visibility":null}')).toBeNull();
    expect(parseRepoVisibility("")).toBeNull();
  });
});
