import { describe, expect, test } from "bun:test";
import { Ledger } from "../src/ledger";
import { fleetCostCeilingReached, repoCostCeilingReached } from "../src/tick";
import type { RepoConfig } from "../src/types";

const cfg = (daily_cost_usd: number): RepoConfig =>
  ({ repo: "acme/toy", slug: "toy", limits: { daily_attempts: 60, daily_cost_usd } } as unknown as RepoConfig);

function ledgerWithCost(repo: string, cost: number): Ledger {
  const l = new Ledger(":memory:");
  l.claim(repo, 1);
  const lap = l.startLap(repo, 1);
  const s = l.startStage(repo, 1, lap, "implement", 1, "m");
  l.endStage(s, "ok", { input_tokens: 1, output_tokens: 1, cost });
  return l;
}

describe("daily cost ceilings", () => {
  test("per-repo: 0 is off; the recorded spend trips the cap", () => {
    expect(repoCostCeilingReached(cfg(0), ledgerWithCost("acme/toy", 99))).toBeNull();
    expect(repoCostCeilingReached(cfg(5), ledgerWithCost("acme/toy", 4.99))).toBeNull();
    const hit = repoCostCeilingReached(cfg(5), ledgerWithCost("acme/toy", 5));
    expect(hit).toContain("daily cost ceiling");
    expect(hit).toContain("$5.00/$5.00");
  });

  test("fleet-wide: PDF_FLEET_DAILY_COST_USD gates every repo", () => {
    const saved = process.env.PDF_FLEET_DAILY_COST_USD;
    try {
      delete process.env.PDF_FLEET_DAILY_COST_USD;
      expect(fleetCostCeilingReached(ledgerWithCost("acme/toy", 99))).toBeNull();
      process.env.PDF_FLEET_DAILY_COST_USD = "3";
      expect(fleetCostCeilingReached(ledgerWithCost("acme/toy", 2.5))).toBeNull();
      const hit = fleetCostCeilingReached(ledgerWithCost("acme/toy", 3));
      expect(hit).toContain("fleet daily cost ceiling");
    } finally {
      if (saved === undefined) delete process.env.PDF_FLEET_DAILY_COST_USD;
      else process.env.PDF_FLEET_DAILY_COST_USD = saved;
    }
  });
});
