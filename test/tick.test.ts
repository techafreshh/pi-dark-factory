import { afterAll, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GhApi, CheckState } from "../src/gh";
import type { CallStageFn } from "../src/tick";
import { agentsDocForLap, runWithConcurrency, runChain, prepareRepo, tickRepo, shipVisualEvidence, visualEvidenceInfraError } from "../src/tick";
import { InfraUnavailableError } from "../src/machine";
import { buildReviewPrompt } from "../src/stages/review";
import { parseRepoConfig } from "../src/config";
import { listClaimable, prioritizeDiscoveries } from "../src/stages/intake";
import { issueDir } from "../src/gitws";
import { Ledger } from "../src/ledger";
import type { IssueLite, PrLite, RepoConfig, StageModels } from "../src/types";

const GIT_ID = "-c user.email=t@t.io -c user.name=Test";

class FakeGh implements GhApi {
  repo = "acme/toy";
  issues: IssueLite[] = [];
  prs: PrLite[] = [];
  mergedPrs: PrLite[] = [];
  states: Record<number, string> = {};
  comments: string[] = [];
  labelsAdded: Record<number, string[]> = {};
  nextPr = 101;
  merged: number[] = [];
  /** active Actions workflows reported by the repo (the ["*"] gate's evidence) */
  workflows = 0;

  issueList(state: "open" | "all", limit?: number): Promise<IssueLite[]> {
    return Promise.resolve(
      this.issues
        .filter((i) => state === "all" || (this.states[i.number] ?? "open") === "open")
        .slice(0, limit)
        // real gh always reports the author; unset fixtures are the repo owner's
        .map((i) => ({ ...i, author: i.author ?? "acme" }))
    );
  }
  viewerLogin(): Promise<string | null> {
    return Promise.resolve("factory-bot");
  }
  issueView(n: number): Promise<IssueLite & { state: string }> {
    const i = this.issues.find((x) => x.number === n);
    if (!i) return Promise.reject(new Error("not found"));
    return Promise.resolve({ ...i, state: this.states[n] ?? "open" });
  }
  issueComment(n: number, body: string): Promise<void> {
    this.comments.push(`#${n}: ${body}`);
    return Promise.resolve();
  }
  issueComments(n: number): Promise<{ id: number; body: string; login: string }[]> {
    return Promise.resolve(
      this.comments.map((body, i) => ({ id: i, body, login: "factory-bot" })).filter((c) => c.body.startsWith(`#${n}: `)).map((c) => ({ id: c.id, body: c.body.slice(`#${n}: `.length), login: "factory-bot" }))
    );
  }
  issueCommentUpdate(commentId: number, body: string): Promise<void> {
    const old = this.comments[commentId];
    if (old === undefined) return Promise.reject(new Error("no such comment"));
    this.comments[commentId] = `#${old.slice(1, old.indexOf(": "))}: ${body}`;
    return Promise.resolve();
  }
  issueClose(n: number): Promise<void> {
    this.states[n] = "closed";
    return Promise.resolve();
  }
  issueCreate(title: string, body: string): Promise<number> {
    return Promise.resolve(this.issues.length + 1);
  }
  issueAddLabels(n: number, labels: string[]): Promise<void> {
    this.labelsAdded[n] = [...(this.labelsAdded[n] ?? []), ...labels];
    const i = this.issues.find((x) => x.number === n);
    if (i) i.labels = [...(i.labels ?? []), ...labels];
    return Promise.resolve();
  }
  prListOpen(): Promise<PrLite[]> {
    return Promise.resolve(this.prs);
  }
  prListMerged(limit?: number): Promise<PrLite[]> {
    return Promise.resolve(this.mergedPrs);
  }
  prCreate(head: string, base: string, title: string, body: string): Promise<number> {
    const n = this.nextPr++;
    this.prs.push({ number: n, title, body, headRefName: head });
    return Promise.resolve(n);
  }
  prClose(n: number): Promise<void> {
    return Promise.resolve();
  }
  prChecks(n: number): Promise<CheckState[]> {
    return Promise.resolve([]);
  }
  workflowCount(): Promise<number> {
    return Promise.resolve(this.workflows);
  }
  // merges anchor on the head sha verify read (TOCTOU guard): no sha, no merge
  prHeadSha(n: number): Promise<string | null> {
    return Promise.resolve("f".repeat(40));
  }
  prMerge(n: number, method: "squash" | "merge" | "rebase", deleteBranch: boolean): Promise<void> {
    this.merged.push(n);
    return Promise.resolve();
  }
}

function okPi(text: string) {
  return {
    outcome: { kind: "ok" as const, text, usage: { input_tokens: 10, output_tokens: 5 } },
    modelsTried: [{ spec: { provider: "x", model: "y" }, outcome: "ok" as const }],
  };
}
function failPi(error: string) {
  return {
    outcome: { kind: "provider_error" as const, error },
    modelsTried: [{ spec: { provider: "x", model: "y" }, outcome: "provider_error" as const, error }],
  };
}

interface World {
  stateDir: string;
  origin: string;
  cfg: RepoConfig;
  ledger: Ledger;
  gh: FakeGh;
  calls: { stage: string; prompt: string; runtimeContext: string; cwd: string }[];
}

const worlds: World[] = [];
afterAll(() => {
  for (const w of worlds) rmSync(w.stateDir, { recursive: true, force: true });
});

function makeWorld(opts: { attempts?: number } = {}): World {
  const stateDir = mkdtempSync(join(tmpdir(), "pdftick-"));
  const origin = join(stateDir, "origin.git");
  execSync(`git init --bare ${origin}`);
  execSync(`git --git-dir=${origin} symbolic-ref HEAD refs/heads/main`);
  const seed = join(stateDir, "seed");
  execSync(`git clone ${origin} ${seed}`);
  execSync(`git -C ${seed} checkout -b main`);
  writeFileSync(join(seed, "README.md"), "# toy product\n");
  writeFileSync(
    join(seed, "AGENTS.md"),
    "# Agent operating rules — toy\n\n## Project overview\nToy product used by the factory tests.\n\n## Commands\nRun `bun test`.\n\n## Do / Don't\n- Do keep functions small.\n- Don't edit outside the repo.\n"
  );
  execSync(`git -C ${seed} ${GIT_ID} add -A`);
  execSync(`git -C ${seed} ${GIT_ID} commit -m init`);
  execSync(`git -C ${seed} push origin main`);
  rmSync(seed, { recursive: true, force: true });

  const cfgDir = join(stateDir, "repos", "toy");
  mkdirSync(cfgDir, { recursive: true });
  const cfg: RepoConfig = {
    repo: "acme/toy",
    slug: "toy",
    default_branch: "main",
    origin_url: origin,
    attempts: opts.attempts ?? 3,
    merge: { method: "squash", required_checks: [], ci_grace_seconds: 600, delete_branch: true },
    models: { default: { provider: "x", model: "y" } },
    timeouts: { stage_minutes: 5, checks_minutes: 1, readiness_seconds: 10, probe_ms: 3000 },
    scenario: { ports: [] },
    skip_labels: [],
    env: {
      mode: "host",
      compose_file: "docker-compose.yml",
      service: "worker",
      image: "ubuntu:24.04",
      pass_env: [],
      instabox: {
        api_base: "https://api.instabox.sh",
        api_key_env: "INSTABOX_API_KEY",
        template: "basic",
        snapshot: "",
        repo_dir: "/data/repo",
        bake: "",
      },
    },
    pi: { binary: "pi", tools: ["read", "bash"], plan_tools: ["read"], extra_args: [] },
  };
  writeFileSync(join(cfgDir, "config.json"), JSON.stringify(cfg));

  const gh = new FakeGh();
  gh.issues = [{ number: 1, title: "Add hello file", body: "create hello.txt containing 'hello'", labels: [] }];
  const world: World = { stateDir, origin, cfg, ledger: new Ledger(join(stateDir, "factory.db")), gh, calls: [] };
  worlds.push(world);
  return world;
}

function realImplement(cwd: string) {
  const file = join(cwd, "hello.txt");
  const prev = existsSync(file) ? readFileSync(file, "utf8") : "";
  writeFileSync(file, prev + "hello\n"); // each repair round changes something real
  execSync(`git -C ${cwd} ${GIT_ID} add -A`);
  execSync(`git -C ${cwd} ${GIT_ID} commit -m "add hello.txt" --allow-empty`);
}

function makeCallStage(
  world: World,
  opts: { implement?: (cwd: string) => void; reviewPlan?: string[]; planText?: string } = {}
): CallStageFn {
  const implement = opts.implement ?? realImplement;
  const reviewPlan =
    opts.reviewPlan ?? ["VERDICT: APPROVE\n LGTM", "VERDICT: REJECT\nmissing newline handling", "VERDICT: APPROVE\n ok now"];
  const models: StageModels = { base: { provider: "x", model: "y" }, fallback: [] };
  let reviewIdx = 0;
  return async (stage, a) => {
    world.calls.push({ stage, prompt: a.prompt, runtimeContext: a.runtimeContext ?? "", cwd: a.cwd });
    if (stage === "plan") return okPi(opts.planText ?? "PLAN: create hello.txt with content hello.");
    if (stage === "implement") {
      implement(a.cwd);
      return okPi("implemented hello.txt");
    }
    const verdict = reviewPlan[reviewIdx++ % reviewPlan.length];
    return okPi(verdict);
  };
}

describe("agentsDocForLap (stage brief reader)", () => {
  const mkCfg = (mode: "host" | "instabox") =>
    parseRepoConfig(
      { repo: "acme/toy", slug: "toy", models: { default: { provider: "x", model: "y" } }, env: { mode } },
      "test"
    );

  test("machine mode reads the host source checkout, ignoring the remote machine clone path", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "pdfagentslap-"));
    try {
      const src = join(stateDir, "repos", "toy", "source");
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, "AGENTS.md"), "source operating rules\n");
      const doc = agentsDocForLap(mkCfg("instabox"), "/nonexistent/machine/repo", stateDir);
      expect(doc).toBe("source operating rules\n");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("host mode prefers the worktree and falls back to source when the worktree has no manual", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "pdfagentslap-"));
    try {
      const src = join(stateDir, "repos", "toy", "source");
      const wt = join(stateDir, "worktrees", "toy", "issue-1");
      mkdirSync(src, { recursive: true });
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(src, "AGENTS.md"), "source operating rules\n");
      expect(agentsDocForLap(mkCfg("host"), wt, stateDir)).toBe("source operating rules\n");
      writeFileSync(join(wt, "AGENTS.md"), "worktree operating rules\n");
      expect(agentsDocForLap(mkCfg("host"), wt, stateDir)).toBe("worktree operating rules\n");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("tickRepo (real git, fake GitHub, fake Pi stages)", () => {
  test("happy path: intake → plan → implement → verify → review → merge, ledger closed", async () => {
    const w = makeWorld();
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w),
    });
    expect(outcome).toBe("merged");
    const row = w.ledger.getIssue(w.cfg.repo, 1)!;
    expect(row.state).toBe("merged");
    expect(row.pr).toBe(101);
    expect(w.gh.merged).toEqual([101]); // squash merge issued
    expect((w.gh.states[1] ?? "open")).toBe("closed"); // issue closed deterministically
    expect(w.gh.comments.join("\n")).toContain("pi-dark-factory");
    // branch was pushed for real (quotes: dash chokes on bare parens)
    const refs = execSync(`git --git-dir=${w.origin} for-each-ref --format='%(refname:short)'`).toString();
    expect(refs).toContain("factory/issue-1");
    // worktree cleaned up, source kept
    expect(existsSync(join(w.stateDir, "worktrees", "toy", "issue-1"))).toBe(false);
    expect(existsSync(join(w.stateDir, "repos", "toy", "source"))).toBe(true);
    // plan persisted for forensics
    expect(existsSync(join(issueDir(w.stateDir, "toy", 1), "plan.md"))).toBe(true);
    // stage runs recorded with tokens
    expect(w.ledger.recentStages(w.cfg.repo, 10).length).toBe(3);
    // the repo's AGENTS.md operating rules ride every stage prompt
    for (const stage of ["plan", "implement", "review"] as const) {
      const call = w.calls.find((c) => c.stage === stage)!;
      const prompt = call.prompt + "\n" + call.runtimeContext;
      expect(prompt).toContain("Repository operating rules (AGENTS.md");
      expect(prompt).toContain("Do keep functions small.");
    }
  }, 60000);

  test("blocked path: implement never works → blocked, GitHub comment, never re-claimed", async () => {
    const w = makeWorld();
    const broken: (cwd: string) => void = () => {}; // no real work → changed gate fails
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w, { implement: broken }),
    });
    expect(outcome).toBe("blocked");
    const row = w.ledger.getIssue(w.cfg.repo, 1)!;
    expect(row.state).toBe("blocked");
    expect(row.attempts).toBe(3);
    const comment = w.gh.comments.join("\n");
    expect(comment).toContain("BLOCKED");
    expect(comment).toContain("foreman unblock toy 1");
    expect(comment).toContain("no commits ahead of base");
    // blocked rows are terminal — a fresh intake finds nothing claimable
    expect((await import("../src/stages/intake")).pickClaimable(w.cfg, w.ledger, w.gh).then((p) => p.issue)).resolves.toBeNull();
  }, 60000);

  test("CI fail-closed: a workflow-bearing repo with no reported checks blocks instead of merging", async () => {
    const w = makeWorld({ attempts: 1 });
    w.cfg.merge.required_checks = ["*"];
    w.cfg.merge.ci_grace_seconds = 0; // pins the config→waitChecks wiring without a real wait
    w.gh.workflows = 1;
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w),
    });
    expect(outcome).toBe("blocked");
    expect(w.gh.merged).toEqual([]);
    const row = w.ledger.getIssue(w.cfg.repo, 1)!;
    expect(row.state).toBe("blocked");
    expect(row.last_error).toContain("no checks were reported");
  }, 60000);

  test("failed stages record their usage tokens — the diagnosis blind spot (P0-5)", async () => {
    const w = makeWorld({ attempts: 1 });
    // a dead/truncated stream: provider_error, but usage of the turns that
    // DID land — tok=None here once made river-death vs output-cap
    // unfalsifiable from status (tic-tac-toe #11, 2026-10-25)
    const deadStream: CallStageFn = async (stage) => {
      if (stage === "plan") return okPi("PLAN: create hello.txt with content hello.");
      return {
        outcome: {
          kind: "provider_error" as const,
          error: "model produced no final text: stream cut mid-sentence",
          usage: { input_tokens: 1200, output_tokens: 890 },
        },
        modelsTried: [{ spec: { provider: "x", model: "y" }, outcome: "provider_error" as const, error: "cut" }],
      };
    };
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: deadStream,
    });
    expect(outcome).toBe("blocked");
    const impl = w.ledger.recentStages(w.cfg.repo, 10).find((s) => s.stage === "implement")!;
    expect(impl.exit).toBe("provider_error");
    expect(impl.input_tokens).toBe(1200);
    expect(impl.output_tokens).toBe(890);
  }, 60000);

  test("a stage row is open while the stage runs and closes with the chain's trail", async () => {
    const w = makeWorld();
    const inner = makeCallStage(w);
    const openDuring: Record<string, boolean> = {};
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: async (stage, a) => {
        const row = w.ledger.recentStages(w.cfg.repo, 1)[0];
        openDuring[stage] = row?.stage === stage && row.ended_at === null;
        return inner(stage, a);
      },
    });
    expect(outcome).toBe("merged");
    expect(openDuring).toEqual({ plan: true, implement: true, review: true });
    const rows = w.ledger.recentStages(w.cfg.repo, 10);
    expect(rows.every((r) => r.ended_at !== null)).toBe(true);
    expect(JSON.parse(rows[0].tried!)).toEqual([{ model: "x/y", outcome: "ok" }]);
  }, 60000);

  test("a stage call that throws still closes its row with exit=error", async () => {
    const w = makeWorld({ attempts: 1 });
    const inner = makeCallStage(w);
    await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: async (stage, a) => {
        if (stage === "implement") throw new Error("transport exploded");
        return inner(stage, a);
      },
    }).catch(() => {});
    const impl = w.ledger.recentStages(w.cfg.repo, 10).find((s) => s.stage === "implement")!;
    expect(impl.ended_at).not.toBeNull();
    expect(impl.exit).toBe("error");
    expect(impl.error).toContain("transport exploded");
  }, 60000);

  test("review re-asks: unparseable verdicts are retried before failing closed as REJECT", async () => {
    const w = makeWorld({ attempts: 1 });
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w, { reviewPlan: ["I think this looks quite good, ship it"] }),
    });
    expect(outcome).toBe("blocked");
    // 1 initial ask + 5 re-asks, then the unparseable text fails closed as REJECT;
    // attempts=1, so exactly one round of 6 reviewer calls
    expect(w.calls.filter((c) => c.stage === "review").length).toBe(6);
    const comment = w.gh.comments.join("\n");
    expect(comment).toContain("BLOCKED");
    expect(comment).toContain("review rejected");
  }, 60000);

  test("repair loop: review rejects once, attempt 2 fixes and merges", async () => {
    const w = makeWorld();
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w, {
        reviewPlan: ["VERDICT: REJECT\nhello.txt must end with a newline", "VERDICT: APPROVE\nfixed"],
      }),
    });
    expect(outcome).toBe("merged");
    expect(w.ledger.getIssue(w.cfg.repo, 1)!.attempts).toBe(2);
    const implementCalls = w.calls.filter((c) => c.stage === "implement").length;
    expect(implementCalls).toBe(2); // repair round happened
    const second = w.calls.filter((c) => c.stage === "implement")[1];
    expect(second.prompt).toContain("REPAIR ROUND");
    // the reject's findings are saved for any later lap of this issue
    expect(readFileSync(join(issueDir(w.stateDir, "toy", 1), "findings.md"), "utf8")).toContain("must end with a newline");
    // a first plan never claims a failed round
    expect(w.calls.find((c) => c.stage === "plan")!.prompt).not.toContain("PREVIOUS ROUND FAILED");
  }, 60000);

  test("needs-context path: planner escapes → question posted, label gate set, claim dropped, label removal re-queues", async () => {
    const w = makeWorld();
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w, {
        planText: "INSUFFICIENT_CONTEXT: which SSO provider should we use?\n\nWould assume: keycloak, org-only",
      }),
    });
    expect(outcome).toBe("needs_context");
    // the question reached the issue, with release instructions
    const comment = w.gh.comments.join("\n");
    expect(comment).toContain("SSO provider");
    expect(comment).toContain("factory:needs-info");
    expect(comment).toContain("Would assume");
    // the gate label is on the issue and the claim is dropped (fresh attempt count later)
    expect(w.gh.labelsAdded[1]).toEqual(["factory:needs-info"]);
    expect(w.ledger.getIssue(w.cfg.repo, 1)).toBeNull();
    // no plan persisted and no implement stage burned
    expect(existsSync(join(issueDir(w.stateDir, "toy", 1), "plan.md"))).toBe(false);
    expect(w.calls.some((c) => c.stage === "implement")).toBe(false);
    // with the label set, intake skips the issue; a human removing it re-queues it fresh
    const intake = await import("../src/stages/intake");
    expect(((await intake.pickClaimable(w.cfg, w.ledger, w.gh)).issue)).toBeNull();
    w.gh.issues[0].labels = [];
    expect(((await intake.pickClaimable(w.cfg, w.ledger, w.gh)).issue)?.number).toBe(1);
  }, 60000);

  test("reclaim: an interrupted lap (in_progress, attempts<cap) resumes from its persisted plan", async () => {
    const w = makeWorld();
    w.ledger.claim(w.cfg.repo, 1);
    w.ledger.setIssue(w.cfg.repo, 1, { attempts: 1 });
    mkdirSync(issueDir(w.stateDir, "toy", 1), { recursive: true });
    writeFileSync(join(issueDir(w.stateDir, "toy", 1), "plan.md"), "PLAN (persisted): create hello.txt.");
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w),
    });
    expect(outcome).toBe("merged");
    expect(w.ledger.getIssue(w.cfg.repo, 1)!.attempts).toBe(2); // carried, not reset
    expect(w.calls.some((c) => c.stage === "plan")).toBe(false); // plan reused, not re-planned
  }, 60000);

  test("reclaim: the saved findings make the resumed lap a repair round", async () => {
    const w = makeWorld();
    w.ledger.claim(w.cfg.repo, 1);
    w.ledger.setIssue(w.cfg.repo, 1, { attempts: 1, last_error: "review rejected: no newline" });
    const idir = issueDir(w.stateDir, "toy", 1);
    mkdirSync(idir, { recursive: true });
    writeFileSync(join(idir, "plan.md"), "PLAN (persisted): create hello.txt.");
    writeFileSync(join(idir, "findings.md"), "[HIGH] hello.txt:1 — must end with a newline");
    const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) });
    expect(outcome).toBe("merged");
    const impl = w.calls.find((c) => c.stage === "implement")!;
    expect(impl.prompt).toContain("REPAIR ROUND");
    expect(impl.prompt).toContain("must end with a newline");
  }, 60000);

  test("revive: a blocked issue re-plans with the last findings and repairs from them", async () => {
    const w = makeWorld();
    w.ledger.claim(w.cfg.repo, 1);
    w.ledger.setIssue(w.cfg.repo, 1, { state: "blocked", attempts: 3, last_error: "review rejected: no newline" });
    const idir = issueDir(w.stateDir, "toy", 1);
    mkdirSync(idir, { recursive: true });
    writeFileSync(join(idir, "plan.md"), "OLD PLAN: write hello without a newline");
    writeFileSync(join(idir, "findings.md"), "[HIGH] hello.txt:1 — must end with a newline");
    const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) });
    expect(outcome).toBe("merged");
    const plan = w.calls.find((c) => c.stage === "plan")!; // the old plan was retired, so it re-planned
    expect(plan.prompt).toContain("PREVIOUS ROUND FAILED");
    expect(plan.prompt).toContain("must end with a newline");
    const impl = w.calls.find((c) => c.stage === "implement")!;
    expect(impl.prompt).toContain("REPAIR ROUND");
    expect(impl.prompt).not.toContain("OLD PLAN");
    expect(readdirSync(idir).some((f) => f.startsWith("plan.superseded-"))).toBe(true);
  }, 60000);

  test("machine-mode lap: plan, implement and review run in a fake instabox machine, gates judge the pushed branch", async () => {
    const w = makeWorld();

    // fake control plane (the instabox API): create → operation → ssh token → delete.
    // Name-agnostic — the real plane keys machines by whatever name the
    // factory sends, and lap machines now carry a -g<lapId> generation suffix.
    const machines: Record<string, any> = {};
    const deleted: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        const p = new URL(req.url).pathname;
        if (req.method === "GET" && p.startsWith("/v1/operations/")) {
          return Response.json({ id: "op1", state: "succeeded", machine: Object.values(machines)[0] });
        }
        if (req.method === "GET" && p.startsWith("/v1/machines/")) {
          return machines[p] ? Response.json(machines[p]) : new Response("none", { status: 404 });
        }
        if (req.method === "POST" && p === "/v1/machines") {
          return req.json().then((body: any) => {
            machines[`/v1/machines/${body.name}`] = { id: "m_1", name: body.name, state: "running" };
            return Response.json({ id: "op1", state: "pending" }, { status: 202 });
          });
        }
        if (req.method === "POST" && p.endsWith("/ssh-tokens")) {
          return Response.json({ id: "cn1", host: "127.0.0.1", port: 2222, token: "ibssh_fake", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
        }
        if (req.method === "DELETE" && p.startsWith("/v1/machines/")) {
          deleted.push(p);
          delete machines[p];
          return Response.json({ id: "opd", state: "pending" }, { status: 202 });
        }
        if (req.method === "GET" && p === "/v1/snapshots") return Response.json({ snapshots: [] });
        return new Response("nf", { status: 404 });
      },
    });

    // fake ssh gateway: runs the "remote" command locally
    const sshPath = join(w.stateDir, "fake-ssh");
    writeFileSync(
      sshPath,
      '#!/usr/bin/env bash\nfor a in "$@"; do CMD="$a"; done\nexec bash -c "$CMD"\n'
    );
    chmodSync(sshPath, 0o755);
    // fake pi: one stdin read, then a verdict for the reviewer contract, a
    // plan for the planner (which also misbehaves: it commits and edits, and
    // the stage driver's reset must keep that off the branch), else implement
    const piPath = join(w.stateDir, "fake-pi");
    writeFileSync(
      piPath,
      [
        "#!/usr/bin/env bash",
        "P=$(cat)",
        `case "$P" in`,
        `  *"Judge in this order"*)`,
        `    echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"VERDICT: APPROVE\\nCoverage MET."}],"usage":{"input_tokens":3,"output_tokens":4}}}' ;;`,
        `  *"Plan the next implementation lap"*)`,
        `    echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"## Problem\\nplanned inside the box"}]},"usage":{"input_tokens":7,"output_tokens":2}}'`,
        `    echo planner-was-here >> README.md && git add README.md && git -c user.email=p@p -c user.name=planner commit -q -m "planner commit" && echo stray > stray.txt ;;`,
        "  *)",
        `    echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"implemented"}]},"usage":{"input_tokens":10,"output_tokens":5}}'`,
        `    echo hello >> implemented.txt && git add implemented.txt && git commit -q -m "machine implement" ;;`,
        "esac",
        "exit 0",
      ].join("\n") + "\n"
    );
    chmodSync(piPath, 0o755);

    w.cfg.env.mode = "instabox";
    w.cfg.env.instabox.api_base = `http://127.0.0.1:${server.port}`;
    w.cfg.env.instabox.api_key_env = "INSTABOX_API_KEY";
    w.cfg.env.instabox.repo_dir = join(w.stateDir, "machine-repo"); // no real /data in the fake machine
    w.cfg.pi.binary = piPath;
    process.env.PDF_SSH_BIN = sshPath;
    process.env.INSTABOX_API_KEY = "test";
    try {
      const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) });
      expect(outcome).toBe("merged");
      expect(w.ledger.getIssue(w.cfg.repo, 1)!.state).toBe("merged");
      expect(w.gh.merged).toEqual([101]);
      // stage forensics landed host-side despite the remote run
      const implJsonl = readFileSync(join(issueDir(w.stateDir, "toy", 1), "implement-1.jsonl"), "utf8");
      expect(implJsonl).toContain("implemented");
      // the plan ran in the box (its forensics beside implement's), never on the host
      expect(readFileSync(join(issueDir(w.stateDir, "toy", 1), "plan-1.jsonl"), "utf8")).toContain("planned inside the box");
      expect(readFileSync(join(issueDir(w.stateDir, "toy", 1), "plan.md"), "utf8")).toContain("planned inside the box");
      expect(w.calls.some((c) => c.stage === "plan")).toBe(false);
      // the planner's commit and edits never reached the pushed branch
      const branchLog = execSync(`git --git-dir=${w.origin} log --format=%s factory/issue-1`).toString();
      expect(branchLog).toContain("machine implement");
      expect(branchLog).not.toContain("planner commit");
      const tree = execSync(`git --git-dir=${w.origin} ls-tree -r --name-only factory/issue-1`).toString();
      expect(tree).not.toContain("stray.txt");
      expect(execSync(`git --git-dir=${w.origin} show factory/issue-1:README.md`).toString()).not.toContain("planner-was-here");
      // the fake control plane saw one lifecycle: create and delete of the lap machine
      expect(deleted.length).toBe(1);
      // no host worktree was ever created
      expect(existsSync(join(w.stateDir, "worktrees", "toy"))).toBe(false);
    } finally {
      delete process.env.PDF_SSH_BIN;
      delete process.env.INSTABOX_API_KEY;
      server.stop(true);
    }
  }, 60000);

  test("infra: machine transport down (publickey) → lap DEFERRED, budget preserved, machine torn down", async () => {
    const w = makeWorld();
    w.ledger.claim(w.cfg.repo, 1);
    const deleted: string[] = [];
    const machines: Record<string, any> = {};
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        const p = url.pathname;
        if (req.method === "POST" && p === "/v1/machines") {
          const body = await req.json();
          machines[p + "/" + body.name] = { id: "m_1", name: body.name, state: "running" };
          return Response.json({ id: "op1", state: "pending", machine: machines[p + "/" + body.name] }, { status: 202 });
        }
        if (req.method === "GET" && p.startsWith("/v1/operations/")) {
          return Response.json({ id: p.split("/").pop(), state: "succeeded", machine: machines["/v1/machines/pdf-toy-i1-g1"] });
        }
        if (req.method === "GET" && p.startsWith("/v1/machines/")) {
          const hit = machines[p];
          return hit ? Response.json(hit) : new Response("nf", { status: 404 });
        }
        if (req.method === "POST" && p.endsWith("/ssh-tokens")) {
          return Response.json({ id: "cn1", host: "127.0.0.1", port: 2222, token: "ibssh_fake", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
        }
        if (req.method === "DELETE" && p.startsWith("/v1/machines/")) {
          deleted.push(p);
          return Response.json({ id: "opd", state: "pending" }, { status: 202 });
        }
        if (req.method === "GET" && p === "/v1/snapshots") return Response.json({ snapshots: [] });
        return new Response("nf", { status: 404 });
      },
    });

    // the SAME fake-ssh shape as the green machine lap, except the gateway
    // rejects the transport exactly like the 2026-11-05 InstaBox incident
    const sshPath = join(w.stateDir, "broken-ssh");
    writeFileSync(sshPath, '#!/usr/bin/env bash\necho "ibssh_fake@ssh.instabox.sh: Permission denied (publickey)." >&2\nexit 255\n');
    chmodSync(sshPath, 0o755);
    const piPath = join(w.stateDir, "fake-pi");
    writeFileSync(
      piPath,
      `echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"plan ok"}]}}'\n`
    );
    chmodSync(piPath, 0o755);

    w.cfg.env.mode = "instabox";
    w.cfg.env.instabox.api_base = `http://127.0.0.1:${server.port}`;
    w.cfg.env.instabox.api_key_env = "INSTABOX_API_KEY";
    w.cfg.env.instabox.repo_dir = join(w.stateDir, "machine-repo");
    w.cfg.pi.binary = piPath;
    process.env.PDF_SSH_BIN = sshPath;
    process.env.INSTABOX_API_KEY = "test";
    try {
      const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) });
      expect(outcome).toBe("infra_deferred");
      // the claim is DROPPED — no blocked row, no burned attempts; the next
      // tick re-claims fresh with the full attempt budget
      expect(w.ledger.getIssue(w.cfg.repo, 1) ?? null).toBeNull();
      // GitHub was never touched with a failure (no block comment/close)
      expect(w.gh.states[1] ?? "open").toBe("open");
      // the half-booted box was torn down (bootstrap destroy + finally destroy)
      expect(deleted.length).toBeGreaterThanOrEqual(1);
    } finally {
      delete process.env.PDF_SSH_BIN;
      delete process.env.INSTABOX_API_KEY;
      server.stop(true);
    }
  }, 60000);

  test("reconcile: crashed lap whose delivery already merged → books closed, issue closed, no re-work", async () => {
    const w = makeWorld();
    w.ledger.claim(w.cfg.repo, 1);
    w.ledger.setIssue(w.cfg.repo, 1, { state: "in_progress", attempts: 1 });
    w.gh.mergedPrs = [{ number: 99, title: "x", body: "Closes #1", headRefName: "factory/issue-1" }];
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w),
    });
    expect(outcome).toBe("idle"); // nothing left to claim
    expect(w.ledger.getIssue(w.cfg.repo, 1)!.state).toBe("merged");
    expect(w.gh.states[1]).toBe("closed");
    expect(w.calls.length).toBe(0); // no stages burned on an already-delivered issue
  }, 60000);

  test("reconcile: crashed lap at the attempt cap → marked blocked and notified", async () => {
    const w = makeWorld();
    w.ledger.claim(w.cfg.repo, 1);
    w.ledger.setIssue(w.cfg.repo, 1, { attempts: 3, last_error: "provider outage mid-lap" });
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w),
    });
    expect(outcome).toBe("idle");
    expect(w.ledger.getIssue(w.cfg.repo, 1)!.state).toBe("blocked");
    expect(w.gh.comments.join("\n")).toContain("BLOCKED");
    expect(w.calls.length).toBe(0);
  }, 60000);

  test("reconcile: a lap whose process died gets closed as interrupted, and the block says so", async () => {
    const w = makeWorld();
    w.ledger.claim(w.cfg.repo, 1);
    w.ledger.setIssue(w.cfg.repo, 1, { attempts: 3 }); // no last_error: the process died mid-lap
    w.ledger.startLap(w.cfg.repo, 1); // never ended
    const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) });
    expect(outcome).toBe("idle");
    const row = w.ledger.getIssue(w.cfg.repo, 1)!;
    expect(row.state).toBe("blocked");
    expect(row.last_error).toContain("interrupted");
    const lap = w.ledger.recentLaps(w.cfg.repo, 5).find((l) => l.issue_number === 1)!;
    expect(lap.outcome).toBe("interrupted");
    expect(lap.ended_at).not.toBeNull();
    expect(w.gh.comments.join("\n")).toContain("interrupted"); // the block comment carries the cause
  }, 60000);

  test("a thrown error is booked: last_error names the phase, the lap ends, the issue stays claimable", async () => {
    const w = makeWorld();
    w.gh.prCreate = () => Promise.reject(new Error("gh pr create failed (exit 1): HTTP 502"));
    const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) });
    expect(outcome).toBe("error");
    const row = w.ledger.getIssue(w.cfg.repo, 1)!;
    expect(row.state).toBe("in_progress");
    expect(row.attempts).toBe(1); // the attempt still counts
    expect(row.last_error).toContain("lap aborted at pr create: gh pr create failed");
    const lap = w.ledger.recentLaps(w.cfg.repo, 5).find((l) => l.issue_number === 1)!;
    expect(lap.outcome).toBe("error");
    expect(lap.ended_at).not.toBeNull();
    expect((await listClaimable(w.cfg, w.ledger, w.gh)).map((i) => i.number)).toEqual([1]);
  }, 60000);

  test("a thrown error on the last attempt blocks with the real error in the comment", async () => {
    const w = makeWorld({ attempts: 1 });
    w.gh.prCreate = () => Promise.reject(new Error("gh pr create failed (exit 1): HTTP 502"));
    const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) });
    expect(outcome).toBe("blocked");
    const row = w.ledger.getIssue(w.cfg.repo, 1)!;
    expect(row.state).toBe("blocked");
    expect(row.last_error).toContain("lap aborted at pr create");
    expect(w.gh.comments.join("\n")).toContain("HTTP 502");
  }, 60000);

  test("chain: an issue whose lap errored waits for the next tick while the rest of the chain runs", async () => {
    const w = makeWorld();
    w.gh.issues.push({ number: 2, title: "Add bye file", body: "create bye.txt containing 'bye'", labels: [] });
    const realCreate = w.gh.prCreate.bind(w.gh);
    w.gh.prCreate = (head, base, title, body) =>
      head === "factory/issue-1" ? Promise.reject(new Error("gh pr create failed: HTTP 502")) : realCreate(head, base, title, body);
    const deps = { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) };
    await prepareRepo(w.cfg, w.stateDir, deps);
    const claimable = await prioritizeDiscoveries(w.cfg, await listClaimable(w.cfg, w.ledger, w.gh), w.ledger, w.gh);
    await runChain(w.cfg, w.stateDir, deps, claimable);
    expect(w.ledger.getIssue(w.cfg.repo, 1)!.attempts).toBe(1); // not re-picked inside the same outage
    expect(w.ledger.getIssue(w.cfg.repo, 2)!.state).toBe("merged");
    expect(readFileSync(join(w.stateDir, "laps.log"), "utf8")).toContain("#1 errored this tick — the next tick retries");
  }, 60000);

  test("billing hold: an out-of-credit provider pauses the repo and refunds the attempt", async () => {
    const w = makeWorld();
    const out402: CallStageFn = async (stage) => {
      if (stage === "plan") return okPi("PLAN: create hello.txt with content hello.");
      return failPi('machine model produced no final text: 402: {"message":"Insufficient Balance (request_id: x)","type":"insufficient_balance_error"}');
    };
    const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: out402 });
    expect(outcome).toBe("billing_hold");
    const row = w.ledger.getIssue(w.cfg.repo, 1)!;
    expect(row.state).toBe("in_progress"); // not blocked: the work is not at fault
    expect(row.attempts).toBe(0); // refunded
    expect(row.last_error).toContain("402");
    const marker = readFileSync(join(w.stateDir, "repos", "toy", "paused"), "utf8");
    expect(marker).toContain("billing hold");
    expect(w.gh.comments.join("\n")).not.toContain("BLOCKED");
    expect(readFileSync(join(w.stateDir, "laps.log"), "utf8")).toContain("BILLING HOLD on toy");
  }, 60000);

  test("no billing hold while one model in the chain failed for another reason", async () => {
    const w = makeWorld({ attempts: 1 });
    const mixed: CallStageFn = async (stage) => {
      if (stage === "plan") return okPi("PLAN: create hello.txt with content hello.");
      const out402 = 'model produced no final text: 402: {"message":"Insufficient Balance (request_id: x)","type":"insufficient_balance_error"}';
      return {
        outcome: { kind: "provider_error" as const, error: out402 },
        modelsTried: [
          { spec: { provider: "meta", model: "m" }, outcome: "provider_error" as const, error: "pi exited 1: HTTP 500 upstream" },
          { spec: { provider: "deepseek", model: "d" }, outcome: "provider_error" as const, error: out402 },
        ],
      };
    };
    const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: mixed });
    expect(outcome).toBe("blocked"); // an ordinary failed attempt
    expect(existsSync(join(w.stateDir, "repos", "toy", "paused"))).toBe(false);
  }, 60000);

  test("daily ceiling: a repo at its implement-attempt limit stops before the next lap", async () => {
    const w = makeWorld();
    w.cfg.limits = { daily_attempts: 2 };
    // the chain reloads config from disk before every lap: the limit must be there
    writeFileSync(join(w.stateDir, "repos", "toy", "config.json"), JSON.stringify(w.cfg));
    const earlier = w.ledger.startLap(w.cfg.repo, 9);
    for (let i = 1; i <= 2; i++) w.ledger.startStage(w.cfg.repo, 9, earlier, "implement", i, "x/y");
    const deps = { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) };
    await prepareRepo(w.cfg, w.stateDir, deps);
    await runChain(w.cfg, w.stateDir, deps, await listClaimable(w.cfg, w.ledger, w.gh));
    expect(w.calls.length).toBe(0); // no stage spent past the ceiling
    expect(w.ledger.getIssue(w.cfg.repo, 1)).toBeNull(); // not even claimed
    expect(readFileSync(join(w.stateDir, "laps.log"), "utf8")).toContain("daily attempt ceiling reached for toy: 2/2");
  }, 60000);

  test("chain budget: a deep queue hands remaining work to the next tick instead of monopolizing it", async () => {
    const w = makeWorld();
    w.gh.issues.push({ number: 2, title: "Add bye file", body: "create bye.txt containing 'bye'", labels: [] });
    process.env.PDF_CHAIN_BUDGET_MS = "50"; // trips right after the first lap
    const deps = { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) };
    try {
      // the same preamble tickBody runs before handing off to the chain
      await prepareRepo(w.cfg, w.stateDir, deps);
      const claimable = await prioritizeDiscoveries(w.cfg, await listClaimable(w.cfg, w.ledger, w.gh), w.ledger, w.gh);
      await runChain(w.cfg, w.stateDir, deps, claimable);
      // the first lap ran to completion...
      expect(w.ledger.getIssue(w.cfg.repo, 1)!.state).toBe("merged");
      expect(w.gh.merged).toEqual([101]);
      // ...and the second lap did NOT run this tick: it resumes next tick
      expect(w.ledger.getIssue(w.cfg.repo, 2) ?? null).toBeNull();
      const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
      expect(log).toContain("chain budget (0 min) spent");
      expect(log).toContain("remaining work (from #2)");
    } finally {
      delete process.env.PDF_CHAIN_BUDGET_MS;
    }
  }, 60000);

  test("intake explains an idle chain — the dep-gated backlog is named, never silent", async () => {
    const w = makeWorld();
    w.gh.issues.push({
      number: 2,
      title: "Add wave rows",
      body: "create waves.txt\n\nDepends on: #3", // #3 does not exist → fail-closed unmet
      labels: [],
    });
    process.env.PDF_REVIVE_COOLDOWN_MS = "5"; // the stall path still sleeps; just briefly
    const deps = { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) };
    try {
      await prepareRepo(w.cfg, w.stateDir, deps);
      const claimable = await prioritizeDiscoveries(w.cfg, await listClaimable(w.cfg, w.ledger, w.gh), w.ledger, w.gh);
      expect(claimable.map((i) => i.number)).toEqual([1]); // #2 is dep-gated
      await runChain(w.cfg, w.stateDir, deps, claimable);
      expect(w.ledger.getIssue(w.cfg.repo, 1)!.state).toBe("merged");
      const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
      expect(log).toContain("idle after #1: 1 open, none claimable — dep-gated #2");
    } finally {
      delete process.env.PDF_REVIVE_COOLDOWN_MS;
    }
  }, 60000);
});

describe("runWithConcurrency (unabated-by-default dispatcher)", () => {
  test("caps parallel execution at the limit while completing every item", async () => {
    let active = 0;
    let maxActive = 0;
    const done: number[] = [];
    const items = [1, 2, 3, 4, 5, 6, 7];
    await runWithConcurrency(items, 2, async (n) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      done.push(n);
    });
    expect(maxActive).toBe(2);
    expect(done.sort()).toEqual(items);
  });

  test("limit 0 = unlimited: everything in flight at once", async () => {
    let active = 0;
    let maxActive = 0;
    const items = [1, 2, 3, 4, 5];
    await runWithConcurrency(items, 0, async (n) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 25));
      active--;
      void n;
    });
    expect(maxActive).toBe(5);
  });
});

describe("discovery recursion gate + severity filing (tickRepo end-to-end)", () => {
  const reviewWithDiscoveries =
    "VERDICT: APPROVE\nfine\n\nDISCOVERIES (real, out-of-scope)\n" +
    "- Crash on empty input :: parser throws on empty string :: breaks boot :: major\n" +
    "- Stale header comment :: names the constant, not the path :: polish :: minor\n";

  test("recursion gate: a discovery lap's review never auto-files new discoveries", async () => {
    const w = makeWorld();
    w.gh.issues = [{ number: 1, title: "[discovery] Fix the spawner guard", body: "fix it", labels: ["discovery"] }];
    w.cfg.discoveries = { auto_file: true };
    let created = 0;
    // distinct out-of-band numbers: issueCreate must not append to gh.issues
    // (a filed discovery is a NEXT-tick claim, not this tick's chain), but
    // each create needs its own number or the label assertions collide
    w.gh.issueCreate = (_title: string, _body: string) => {
      created++;
      return Promise.resolve(100 + created - 1);
    };
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w, { reviewPlan: [reviewWithDiscoveries] }),
    });
    expect(outcome).toBe("merged");
    expect(created).toBe(0); // the gate: no issues minted from a discovery lap
    expect(w.gh.labelsAdded).toEqual({}); // nothing filed, nothing labeled
    // the audit trail survives: findings still ride the PR review comment and the sidecar
    expect(w.gh.comments.join("\n")).toContain("Stale header comment");
    expect(readFileSync(join(w.stateDir, "laps.log")).toString()).toContain("recursion gate");
  }, 60000);

  test("a product lap's review still auto-files — severity lands as labels", async () => {
    const w = makeWorld();
    w.cfg.discoveries = { auto_file: true };
    // same distinct-number stub as the gate test: both creates must get their
    // own number or the two filings' labels collapse onto one fake issue
    let created = 0;
    w.gh.issueCreate = (_title: string, _body: string) => {
      created++;
      return Promise.resolve(100 + created - 1);
    };
    const outcome = await tickRepo(w.cfg, w.stateDir, {
      ledger: w.ledger,
      gh: w.gh,
      callStage: makeCallStage(w, { reviewPlan: [reviewWithDiscoveries] }),
    });
    expect(outcome).toBe("merged");
    expect(w.gh.labelsAdded[100]).toEqual(["discovery"]); // major: discovery only
    expect(w.gh.labelsAdded[101]).toEqual(["discovery", "minor"]); // minor: deferred class
    expect(readFileSync(join(w.stateDir, "laps.log")).toString()).toContain("auto-filed 2");
  }, 60000);
});

describe("expected-secret gate (per-repo product secrets)", () => {
  test("a declared secret that is unset skips the tick with a receipt — no claim, no attempt, no stage", async () => {
    const w = makeWorld();
    w.cfg.secrets = ["STRIPE_KEY"];
    writeFileSync(join(w.stateDir, "repos", "toy", "config.json"), JSON.stringify(w.cfg));
    const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) });
    expect(outcome).toBe("idle");
    expect(w.ledger.getIssue(w.cfg.repo, 1)).toBeNull(); // nothing was claimed
    expect(w.calls.length).toBe(0); // no plan/implement/review ran
    const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
    expect(log).toContain("expected secret STRIPE_KEY not set");
    expect(log).toContain("dark-factory secrets toy --file");
  }, 60000);

  test("with the secret set the lap runs normally", async () => {
    const w = makeWorld();
    w.cfg.secrets = ["STRIPE_KEY"];
    writeFileSync(join(w.stateDir, "repos", "toy", "config.json"), JSON.stringify(w.cfg));
    writeFileSync(join(w.stateDir, "repos", "toy", "secrets.env"), "STRIPE_KEY=sk_live_test\n");
    const outcome = await tickRepo(w.cfg, w.stateDir, { ledger: w.ledger, gh: w.gh, callStage: makeCallStage(w) });
    expect(outcome).toBe("merged");
    expect(w.ledger.getIssue(w.cfg.repo, 1)!.state).toBe("merged");
  }, 60000);
});

describe("fresh web repo (UI skill injection + UI gate + visual review gate)", () => {
  test("a UI lap gets inlined skills + screenshots and re-asks APPROVE without VISUAL: PASS", async () => {
    const w = makeWorld({ attempts: 2 });
    w.gh.issues = [
      {
        number: 1,
        title: "Build the home page",
        body: "## Problem\nA landing page.\n## UI\nHome page at /\n",
        labels: ["ui"],
      },
    ];
    const p1 = await new Promise<number>((resolve) => {
      const s = Bun.serve({ port: 0, fetch: () => new Response("x") });
      const p = s.port!;
      s.stop(true);
      resolve(p);
    });
    const p2 = await new Promise<number>((resolve) => {
      const s = Bun.serve({ port: 0, fetch: () => new Response("x") });
      const p = s.port!;
      s.stop(true);
      resolve(p);
    });
    w.cfg.scenario = { ports: [p1, p2], runtime: "runtime.json" };
    writeFileSync(join(w.stateDir, "repos", "toy", "config.json"), JSON.stringify(w.cfg));
    writeFileSync(
      join(w.stateDir, "repos", "toy", "runtime.json"),
      JSON.stringify({
        name: "runtime",
        port: "first",
        start: "python3 -m http.server $PORT --bind 127.0.0.1 --directory $WORKTREE",
        readiness_path: "/",
        probes: [
          {
            id: "root-200",
            description: "root answers 200",
            command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/",
            expect: "status:200",
          },
        ],
      })
    );

    const bin = join(w.stateDir, "fake-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "agent-browser"),
      [
        "#!/bin/bash",
        'if [ "$1" = "screenshot" ]; then mkdir -p "$(dirname "$2")"; printf "\\x89PNG\\r\\n\\x1a\\n" > "$2"; fi',
        "exit 0",
      ].join("\n")
    );
    chmodSync(join(bin, "agent-browser"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:/usr/bin:/bin:${oldPath ?? ""}`;
    try {
      const implementUi = (cwd: string) => {
        mkdirSync(join(cwd, "web", "src"), { recursive: true });
        mkdirSync(join(cwd, "docs"), { recursive: true });
        writeFileSync(
          join(cwd, "package.json"),
          JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" }, devDependencies: { tailwindcss: "^4.0.0" } }, null, 2)
        );
        writeFileSync(join(cwd, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
        writeFileSync(
          join(cwd, "docs", "UI_LIBRARY.md"),
          "# UI library ledger\n## coss (chosen 2026-12-14, issue #1)\n- Why: accessible primitives\n- Installed: npx shadcn@latest add <registry-url>\n"
        );
        writeFileSync(
          join(cwd, "DESIGN.md"),
          `# Design — Toy

## Visual direction
Calm reading workspace: clear hierarchy, whitespace, one warm accent.

## Color tokens
Background #f8fafc, surface #ffffff, text #0f172a, primary #4f46e5, accent #f59e0b, destructive #dc2626, border #e2e8f0, focus #6366f1.

## Typography
UI sans: Inter, system-ui, sans-serif; reading: Georgia, serif; mono: ui-monospace. Scale 12/14/16/20/28px; weights 400/600/700.

## Layout and spacing
Spacing 4/8/12/16/24/32px; radius 8px; max width 1120px; sidebar app shell with top nav on mobile; card borders and subtle shadow.

## Components
Buttons, inputs, cards, tables use coss via shadcn; loading skeleton, empty, error, disabled states required.

## Motion
150ms ease-out transitions; prefers-reduced-motion disables transforms.

## Responsive behavior
Breakpoints sm 640px, md 768px, lg 1024px; sidebar collapses below 640px; 360px/390px mobile has no horizontal scroll.

## Do / Don't
- Do keep visible focus rings and AA contrast.
- Don't use inline styles or raw unstyled controls.
`
        );
        writeFileSync(join(cwd, "web", "src", "index.css"), '@import "tailwindcss";\n');
        writeFileSync(join(cwd, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main className=\"p-8\"><Button>hello</Button></main>;\n");
        execSync(`git -C ${cwd} ${GIT_ID} add -A`);
        execSync(`git -C ${cwd} ${GIT_ID} commit --allow-empty -m 'build home page'`);
      };
      const outcome = await tickRepo(w.cfg, w.stateDir, {
        ledger: w.ledger,
        gh: w.gh,
        callStage: makeCallStage(w, {
          implement: implementUi,
          reviewPlan: [
            // first APPROVE lacks the required VISUAL: PASS — tick must reject it
            "VERDICT: APPROVE\nLooks good in code.",
            "VERDICT: APPROVE\n## Visual review\nVISUAL: PASS\n- Desktop and mobile home page render with layout and spacing.\n",
          ],
        }),
      });
      expect(outcome).toBe("merged");
      // every stage prompt got the inlined UI skill + contract
      const planPrompt = w.calls.find((c) => c.stage === "plan")!.prompt;
      const implementPrompt = w.calls.find((c) => c.stage === "implement")!.prompt;
      const reviewPrompts = w.calls.filter((c) => c.stage === "review").map((c) => c.prompt);
      expect(planPrompt).toContain("### SKILL: ui");
      expect(planPrompt).toContain("## UI / layout plan");
      expect(planPrompt).toContain("DESIGN.md");
      expect(implementPrompt).toContain("## UI / visual contract");
      expect(implementPrompt).toContain("DESIGN.md");
      expect(implementPrompt).toContain("@ui-sdk");
      expect(reviewPrompts[0]).toContain("## UI / visual review");
      expect(reviewPrompts[0]).toContain("DESIGN.md");
      expect(reviewPrompts[0]).toContain("Visual gate evidence");
      expect(reviewPrompts[0]).toContain(".png");
      // the first APPROVE lacked VISUAL: PASS; tick re-asked the reviewer
      // instead of burning an implement attempt
      expect(reviewPrompts.length).toBe(2);
      expect(reviewPrompts[1]).toContain("Reviewer correction");
      expect(w.calls.filter((c) => c.stage === "implement").length).toBe(1);
      expect(w.gh.comments.some((c) => c.includes("VERDICT: APPROVE"))).toBe(true);
      expect(w.gh.comments.some((c) => c.includes("VISUAL: PASS"))).toBe(true);
      // screenshot evidence survived into factory state
      const runs = readdirSync(join(w.stateDir, "repos", "toy", "evidence"));
      expect(runs.length).toBeGreaterThan(0);
      expect(runs.some((run) => existsSync(join(w.stateDir, "repos", "toy", "evidence", run, "manifest.json")))).toBe(true);
    } finally {
      process.env.PATH = oldPath;
    }
  }, 60000);
});

describe("shipVisualEvidence (machine review)", () => {
  test("transport failures defer as infra; local evidence errors stay attempts", () => {
    expect(visualEvidenceInfraError(new InfraUnavailableError("x", "ssh"))).toBeInstanceOf(InfraUnavailableError);
    expect(visualEvidenceInfraError(new Error("connect failed: connection closed"))).toBeInstanceOf(InfraUnavailableError);
    expect(visualEvidenceInfraError(new Error("could not ship every screenshot (1/2)"))).toBeNull();
  });

  test("copies every screenshot into the box and points the review prompt there", async () => {
    const hostDir = mkdtempSync(join(tmpdir(), "pdfreview-"));
    const evidence = join(hostDir, "evidence");
    mkdirSync(join(evidence, "tour"), { recursive: true });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(evidence, "tour", "01-home.png"), png);
    writeFileSync(join(evidence, "tour", "01-home-mobile.png"), png);
    const machine = {
      bash: async (script: string) => {
        const p = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        return { code, stdout, stderr, timedOut: false };
      },
    } as any;
    const issue = 4242;
    try {
      const shipped = await shipVisualEvidence(
        machine,
        {
          pass: true,
          summary: "visual: 2 screenshots",
          dir: evidence,
          shots: [
            { route: "/", name: "home", path: "tour/01-home.png", viewport: "desktop" },
            { route: "/", name: "home", path: "tour/01-home-mobile.png", viewport: "mobile" },
          ],
        },
        issue
      );
      expect(shipped.dir).toBe(`/tmp/pdf-review-evidence/${issue}`);
      expect(existsSync(join(shipped.dir!, "tour", "01-home.png"))).toBe(true);
      expect(existsSync(join(shipped.dir!, "tour", "01-home-mobile.png"))).toBe(true);

      const cfg = parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } } }, "t");
      const prompt = buildReviewPrompt(
        cfg,
        { number: issue, title: "Fix filter crash", body: "backend only" },
        { plan: "p", scenarioSummary: "s", attempt: 1, uiTouched: true, visual: shipped }
      );
      const paths = [...prompt.matchAll(/\/tmp\/pdf-review-evidence\/\d+\/tour\/[\w.-]+\.png/g)].map((m) => m[0]);
      expect(paths.length).toBe(2);
      for (const p of paths) expect(existsSync(p)).toBe(true);
      expect(prompt).not.toContain(evidence); // no host path leaks into the machine prompt
    } finally {
      rmSync(hostDir, { recursive: true, force: true });
      rmSync(`/tmp/pdf-review-evidence/${issue}`, { recursive: true, force: true });
    }
  });
});
