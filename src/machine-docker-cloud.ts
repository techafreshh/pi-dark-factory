/**
 * Docker Cloud Sandboxes machine mode — the sixth exec-transport face of the
 * plan, implement and review stages.
 *
 * A lap machine is one disposable Docker Cloud Sandbox
 * (https://docs.docker.com/ai/sandboxes/cloud/) restored from the repo's
 * golden cloud snapshot and driven by the official `@docker/sandboxes` SDK.
 * There is no host KVM, no local image, and no workspace mount: the repo is
 * cloned INSIDE the sandbox, the stage driver pushes the branch, and the
 * foreman re-judges it from host git truth — exactly the shape every other
 * machine mode has.
 *
 * SDK facts this driver is built on (0.54.0):
 *   - Auth is a Docker PAT (`DOCKER_ID` + `DOCKER_PAT`, permission
 *     `sandbox:use`); the SDK exchanges it for short-lived tokens and renews
 *     them. No `sbx login` and no keyring are involved, so the lane works in
 *     a headless service or the Docker Compose install.
 *   - `snapshot.restore({displayName, launchOverrides})` creates a NEW
 *     sandbox from a ready snapshot; the returned handle has `processes`,
 *     `files`, `renewTimeout`, `setOnTimeout` and `delete`. The service
 *     deletes the sandbox when its TTL lapses, so a wedged lap cannot bill
 *     forever.
 *   - `processes.run` captures stdout/stderr and the exit code. The stage
 *     driver's three-line env/args/prompt payload is written to a sandbox
 *     file and fed to `bash -c <driver>` on stdin, so prompts and keys never
 *     enter argv or env (the `start`+stream path lost output in the first
 *     live lap).
 *   - A cloud sandbox has no host workspace. The repo clone lives at
 *     `env.docker_cloud.repo_dir` (default /home/agent/workspace/repo) and
 *     is the lap's worktree.
 */
import { Sandboxes, pat } from "@docker/sandboxes";
import { randomUUID } from "node:crypto";
import {
  STAGE_DRIVER,
  buildMachineEnvFile,
  bootstrapScriptFor,
  escapeSh,
  InfraUnavailableError,
  isInfraTransportText,
  outcomeFromRun,
  repoDirFor,
  stageShape,
  type LapMachineLike,
  type MachineStageResult,
  type ShRes,
} from "./machine";
import { execWrapper, parseWrap } from "./machine-boxd";
import { machineNameFor } from "./instabox";
import { resolveSnapshotName } from "./sharedbase";
import { buildPiArgs } from "./pi";
import type { ModelSpec, RepoConfig, StageModels, StageName } from "./types";
import { branchName } from "./stages/intake";
import { dirname } from "node:path";

const STDOUT_CAP = 4_000_000;
const STDERR_CAP = 20_000;
const DEFAULT_TTL_MINUTES = 120;
const WAIT_MS = 300_000;

/** Optional per-sandbox network policy. Cloud creation otherwise inherits the
 *  account policy (`sbx --cloud policy init ...`), which a fresh account may
 *  not have set. `PDF_DOCKER_CLOUD_NETWORK=allow-all` is the dedicated-host /
 *  first-smoke setting; `deny-all` is a hard lockdown; unset = inherit. */
export function dockerCloudNetworkPolicies(): Array<{ mode: "allowAll" | "denyAll" }> | undefined {
  const v = (process.env.PDF_DOCKER_CLOUD_NETWORK ?? "").trim().toLowerCase();
  if (v === "allow-all") return [{ mode: "allowAll" }];
  if (v === "deny-all") return [{ mode: "denyAll" }];
  return undefined;
}

/** The inline policy rides both create-from-kit and snapshot-restore inputs. */
export function withNetworkPolicies(input: any, policies: ReturnType<typeof dockerCloudNetworkPolicies>, key: "networkPolicies" | "network") {
  if (!policies) return input;
  return key === "network"
    ? { ...input, network: { ...(input.network ?? {}), policies } }
    : { ...input, networkPolicies: policies };
}

/** The narrow SDK seam. The real implementation wraps `@docker/sandboxes`;
 *  tests inject a fake built from recorded SDK shapes. Only the fields the
 *  driver reads are promised. */
export interface CloudProcessEvent {
  type: string;
  chunk?: { stream?: string; data?: Uint8Array | string };
  exited?: { exitCode?: number };
}

export interface CloudProcessConnection extends AsyncIterable<CloudProcessEvent> {
  write(value: string | Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  close(): Promise<void>;
}

export interface CloudProcess {
  name: string;
  exitCode?: number | null;
  state?: string;
  connect(input?: any, options?: any): Promise<CloudProcessConnection>;
  signal(signal: string, options?: any): Promise<any>;
  refresh?(options?: any): Promise<any>;
}

export interface CloudSandbox {
  name: string;
  displayName?: string;
  core?: any;
  delete(options?: any, call?: any): Promise<any>;
  waitUntilRunning(options?: any): Promise<any>;
  waitUntilDeleted?(options?: any): Promise<any>;
  /** re-read the resource so a later delete carries the current ETag */
  refresh?(options?: any): Promise<CloudSandbox>;
  renewTimeout?(input: { timeoutMs?: number }, options?: any): Promise<any>;
  setOnTimeout?(input: { onTimeout: "delete" | "stop" | "keep" | "restart" }, options?: any): Promise<any>;
  snapshot(input: any, options?: any): Promise<CloudSnapshot>;
  processes: {
    run(input: any, options?: any): Promise<{ exitCode: number; stdout: string; stderr: string; incomplete?: boolean }>;
    start(input: any, options?: any): Promise<CloudProcess>;
  };
  files: {
    write(path: string, content: any, options?: any): Promise<any>;
    read(path: string, options?: any): Promise<string | Uint8Array>;
    remove?(path: string, options?: any): Promise<any>;
  };
}

export interface CloudSnapshot {
  name: string;
  status?: string;
  totalSizeBytes?: string | number;
  waitUntilReady(options?: any): Promise<any>;
  restore(input: any, options?: any): Promise<CloudSandbox>;
}

export interface DockerCloudApi {
  create(input: any, options?: any): Promise<CloudSandbox>;
  getSandbox(name: string, options?: any): Promise<CloudSandbox>;
  listSandboxes(options?: any): Promise<CloudSandbox[]>;
  getSnapshot(name: string, options?: any): Promise<CloudSnapshot>;
  launchKit(name: string, input?: any, options?: any): Promise<CloudSandbox>;
  close(): Promise<void>;
}

/** Auth/host configuration is read once; the SDK client is lazy so a missing
 *  PAT surfaces as a deferred lap, not a crash while the tick is enumerating
 *  repos. */
export function dockerCloudFromEnv(): DockerCloudApi {
  const username = process.env.DOCKER_ID;
  const personalAccessToken = process.env.DOCKER_PAT;
  if (!username || !personalAccessToken)
    throw new Error(
      "DOCKER_ID and DOCKER_PAT are not set — docker-cloud repos cannot create sandboxes (put a Docker PAT with the sandbox:use permission in factoryd.env)"
    );
  const client = new Sandboxes({ auth: pat({ username, personalAccessToken }) });
  return {
    create(input, options) {
      return client.create(input, options) as unknown as Promise<CloudSandbox>;
    },
    getSandbox(name, options) {
      return client.get(name, options) as unknown as Promise<CloudSandbox>;
    },
    async listSandboxes(options) {
      return (await client.listAllSandboxes({}, options)) as unknown as CloudSandbox[];
    },
    getSnapshot(name, options) {
      return client.snapshots.get(name, options) as unknown as Promise<CloudSnapshot>;
    },
    launchKit(name, input, options) {
      return client.kits.launchAndWait(name, input, options) as unknown as Promise<CloudSandbox>;
    },
    close() {
      return client.close();
    },
  };
}

export function dockerCloudTtlMinutes(cfg: RepoConfig): number {
  const n = cfg.env.docker_cloud?.ttl_minutes;
  return Number.isFinite(n) && (n as number) > 0 ? Math.min(1440, Math.floor(n as number)) : DEFAULT_TTL_MINUTES;
}

const ttlMs = (cfg: RepoConfig) => dockerCloudTtlMinutes(cfg) * 60_000;

/** Run a script inside a cloud sandbox. Same ShRes shape as every other
 *  transport; the boxd in-box wrapper owns the deadline (rc 124), and the
 *  SDK call only detects a hung transport. */
export async function dockerCloudBash(
  sandbox: Pick<CloudSandbox, "processes">,
  script: string,
  opts: { timeoutMs?: number; env?: Record<string, string>; user?: string } = {}
): Promise<ShRes> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const nonce = Math.random().toString(36).slice(2, 8);
  const wrapped = execWrapper(Buffer.from(script, "utf8").toString("base64"), timeoutMs, nonce);
  let raw: any;
  try {
    raw = await sandbox.processes.run(
      { args: ["bash", "-c", wrapped], env: opts.env, user: opts.user },
      {
        timeoutMs: timeoutMs + 45_000,
        maxOutputBytes: STDOUT_CAP + STDERR_CAP + 100_000,
      }
    );
  } catch (e: any) {
    throw new InfraUnavailableError(`docker-cloud exec transport failure: ${String(e?.message ?? e).slice(0, 160)}`, "ssh");
  }
  const p = parseWrap(String(raw?.stdout ?? ""), nonce);
  const rawErr = typeof raw?.stderr === "string" ? raw.stderr : "";
  return {
    code: p.rc,
    stdout: p.out.slice(0, STDOUT_CAP),
    stderr: (p.err + (rawErr ? `\n${rawErr}` : "")).slice(0, STDERR_CAP),
    timedOut: p.rc === 124,
  };
}

/** The stage transport. `start` + stdin keeps prompts and keys off argv/env;
 *  `timeout` is the in-box deadline, so a dropped client connection cannot
 *  leave pi running past the stage budget. */
async function runOneStageCloud(
  sandbox: CloudSandbox,
  envFile: string,
  stage: { gates: boolean; branch: string; base: string },
  spec: ModelSpec,
  o: {
    prompt: string;
    systemPrompt: string;
    tools?: string[];
    extraArgs?: string[];
    sessionDir?: string;
    timeoutMs: number;
    session: string;
  }
): Promise<{ outcome: ReturnType<typeof outcomeFromRun>["outcome"]; raw: string }> {
  const piArgs = buildPiArgs({
    model: spec,
    tools: o.tools,
    sessionDir: o.sessionDir,
    systemPrompt: o.systemPrompt,
    extraArgs: o.extraArgs,
    prompt: "",
    cwd: "",
    binary: "pi",
  } as any);
  // the STAGE_DRIVER is the command itself here (the ssh bootstrap already
  // ran it), so stdin carries exactly the three lines it reads: env, args,
  // prompt. Including the base64 driver line made it read the wrong lines and
  // exit with no output.
  const payload =
    [
      `PDFENV ${Buffer.from(envFile, "utf8").toString("base64")}`,
      `PDFARGS ${Buffer.from(piArgs.join("\0"), "utf8").toString("base64")}`,
      `PDFPROMPT ${Buffer.from(o.prompt, "utf8").toString("base64")}`,
    ].join("\n") + "\n";
  // The `start` + stream path lost the stage output in the first live lap
  // (the process exited 0 with no chunks). Use the proven captured-exec path:
  // write the three-line payload to a sandbox file, run the driver with that
  // file on stdin, and capture stdout/stderr/exit like dockerCloudBash does.
  const nonce = Math.random().toString(36).slice(2, 8);
  const payloadPath = `/tmp/.pdf-stage-${nonce}.in`;
  const seconds = Math.max(1, Math.ceil(o.timeoutMs / 1000));
  const command = `timeout -k 10 ${seconds} bash -c ${escapeSh(STAGE_DRIVER)} < ${escapeSh(payloadPath)}`;
  try {
    // the payload carries model keys + the GitHub token in the env file
    await sandbox.files.write(payloadPath, payload, { mode: 0o600 });
  } catch (e: any) {
    throw new InfraUnavailableError(`docker-cloud stage payload write failed: ${String(e?.message ?? e).slice(0, 160)}`, "ssh");
  }
  let raw: any;
  try {
    raw = await sandbox.processes.run(
      { args: ["bash", "-c", command], session: o.session, label: o.session },
      {
        timeoutMs: o.timeoutMs + 45_000,
        maxOutputBytes: STDOUT_CAP + STDERR_CAP,
        idempotencyKey: `${o.session}-${spec.provider}-${spec.model}`,
      }
    );
  } catch (e: any) {
    throw new InfraUnavailableError(`docker-cloud stage run failed: ${String(e?.message ?? e).slice(0, 160)}`, "ssh");
  } finally {
    if (sandbox.files.remove) await sandbox.files.remove(payloadPath).catch(() => {});
  }
  const exit = Number(raw?.exitCode ?? 125);
  const res: ShRes = {
    code: exit,
    stdout: String(raw?.stdout ?? "").slice(0, STDOUT_CAP),
    stderr: String(raw?.stderr ?? "").slice(0, STDERR_CAP),
    timedOut: exit === 124,
  };
  if (raw?.incomplete)
    res.stderr = (res.stderr + "\ntruncated: output exceeded the process run capture limit").slice(0, STDERR_CAP);
  return outcomeFromRun(res, spec);
}

/** One stage with the fallback semantics of callMachineStage: provider errors
 *  advance the chain; timeouts and spawn/gate errors stop it. */
export async function callDockerCloudStage(
  sandbox: CloudSandbox,
  o: {
    models: StageModels;
    gates: boolean;
    branch: string;
    base: string;
    envFile: string;
    prompt: string;
    systemPrompt: string;
    tools?: string[];
    extraArgs?: string[];
    sessionDir?: string;
    timeoutMs: number;
    session: string;
  }
): Promise<MachineStageResult> {
  const chain = [o.models.base, ...o.models.fallback];
  const tried: MachineStageResult["modelsTried"] = [];
  let last: MachineStageResult["outcome"] = { kind: "provider_error", error: "no models configured" };
  let raw = "";
  for (const [i, spec] of chain.entries()) {
    const r = await runOneStageCloud(sandbox, o.envFile, { gates: o.gates, branch: o.branch, base: o.base }, spec, {
      ...o,
      session: `${o.session}-m${i}`,
    });
    tried.push({
      spec,
      outcome: r.outcome.kind,
      error: r.outcome.kind === "ok" ? undefined : "error" in r.outcome ? r.outcome.error : r.outcome.kind,
    });
    last = r.outcome;
    raw = r.raw;
    if (r.outcome.kind === "ok") return { outcome: r.outcome, modelsTried: tried, raw };
    if (r.outcome.kind === "timeout" || r.outcome.kind === "spawn_error") return { outcome: r.outcome, modelsTried: tried, raw };
  }
  return { outcome: last, modelsTried: tried, raw };
}

/** One cloud sandbox for one issue's lap. Mirrors the other machine drivers'
 *  surface so the lap loop never branches on the platform. */
export class DockerCloudLapMachine implements LapMachineLike {
  readonly name: string;
  private client: DockerCloudApi | null;
  private sandbox: CloudSandbox | null = null;
  private clientError: Error | null = null;

  constructor(
    private cfg: RepoConfig,
    public issue: number,
    private log: (msg: string) => void = () => {},
    gen?: number,
    private stateDir?: string,
    client?: DockerCloudApi
  ) {
    this.name = machineNameFor(cfg.slug, issue, gen);
    if (client) {
      this.client = client;
    } else {
      this.client = null;
      try {
        this.client = dockerCloudFromEnv();
      } catch (e: any) {
        // defer to ensure(): a missing PAT is a platform/auth failure that
        // must not burn the implementer's attempt budget
        this.clientError = e;
      }
    }
  }

  private api(): DockerCloudApi {
    if (this.client) return this.client;
    if (this.clientError) throw new InfraUnavailableError(`docker-cloud auth unavailable: ${this.clientError.message}`, "ssh");
    throw new InfraUnavailableError("docker-cloud client is not configured", "ssh");
  }

  private snapshotName(): string {
    const raw = (this.cfg.env.docker_cloud?.snapshot ?? "").trim();
    if (!raw)
      throw new Error(
        `no cloud snapshot configured for docker-cloud — bake the fleet base first: foreman base bake --platform docker-cloud --name <versioned-name>`
      );
    return this.stateDir ? resolveSnapshotName(this.stateDir, raw, "docker-cloud") : raw;
  }

  private isQuota(e: any): boolean {
    return (
      e?.status === 429 ||
      e?.httpStatus === 429 ||
      /quota|capacity|too many|concurrent (sandbox|machine|request)|concurrency|rate.?limit|resource.?exhausted/i.test(
        String(e?.message ?? e)
      )
    );
  }

  /** Only a missing snapshot is a repo/config error; everything else the
   *  service returns during restore is a platform failure. */
  private isNotFound(e: any): boolean {
    return e?.status === 404 || e?.httpStatus === 404 || /not.?found|404/i.test(String(e?.message ?? e));
  }

  /** Our sandbox by display name, if one exists. The SDK addresses sandboxes
   *  by RESOURCE name (`sandboxes/sbx_…`), not the display name, so a
   *  `getSandbox(this.name)` lookup can never find one. */
  private async findByDisplayName(api: DockerCloudApi): Promise<CloudSandbox | null> {
    try {
      const all = await api.listSandboxes();
      return (all ?? []).find((s: any) => s?.displayName === this.name) ?? null;
    } catch {
      return null;
    }
  }

  /** A fresh restore request key per call. The service replays an
   *  Idempotency-Key's original result (even after that sandbox was deleted),
   *  and an acceptance machine reuses its display name on every walk
   *  (`pdf-<slug>-i0-g0`): the old deterministic key made every later run
   *  within ~24h replay the deleted sandbox and fail `restore failed: notFound`.
   *  The SDK's own retries inside one call still share this key. */
  private restoreKey(): string {
    return `docker-cloud-restore-${this.name}-${randomUUID()}`;
  }

  async ensure(): Promise<CloudSandbox> {
    if (this.sandbox) return this.sandbox;
    const api = this.api();
    const snapshot = this.snapshotName();
    const ttl = ttlMs(this.cfg);
    const labels = { factory: "1", repo: this.cfg.repo, issue: String(this.issue), name: this.name };

    // a crashed earlier generation can leave the same display name behind;
    // cloud names are account-unique, so clear it before restoring
    const stale = await this.findByDisplayName(api);
    if (stale) {
      // best-effort: a transient/auth error here must not pre-empt the
      // restore (which maps platform failures to infra)
      try {
        this.log(`docker-cloud sandbox ${this.name} already exists — removing the stale one before restore`);
        await stale.delete({ force: true }, { timeoutMs: 60_000 }).catch(() => {});
        if (stale.waitUntilDeleted) await stale.waitUntilDeleted({ timeoutMs: 60_000 }).catch(() => {});
      } catch {
        // best-effort cleanup only
      }
    }

    const deadline = Date.now() + Number(process.env.PDF_SLOT_QUEUE_DEADLINE_MS ?? 10 * 60_000);
    const delay = Number(process.env.PDF_SLOT_QUEUE_DELAY_MS ?? 60_000);
    let waits = 0;
    let notFoundRetries = 0;
    for (;;) {
      // A missing snapshot is a repo/config error; a lookup 5xx/auth failure
      // and every restore/wait failure are platform failures that must defer
      // the lap, not burn an attempt.
      let snap: CloudSnapshot;
      try {
        snap = await api.getSnapshot(snapshot);
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        if (this.isNotFound(e))
          throw new Error(
            `docker-cloud snapshot "${snapshot}" was not found — bake it first: foreman base bake --platform docker-cloud --name <versioned-name>`
          );
        throw new InfraUnavailableError(`docker-cloud snapshot lookup failed: ${msg.slice(0, 180)}`, "ssh");
      }
      try {
        const launchOverrides = withNetworkPolicies({ labels: { ...labels } }, dockerCloudNetworkPolicies(), "networkPolicies");
        let restored: CloudSandbox | null = null;
        if (notFoundRetries > 0) {
          // a retry after notFound may be read-after-write lag: if the restore
          // did create the sandbox, adopt it instead of creating a second one
          // under the same display name
          restored = await this.findByDisplayName(api);
        }
        if (!restored) {
          restored = await snap.restore(
            { displayName: this.name, launchOverrides },
            { timeoutMs: WAIT_MS, idempotencyKey: this.restoreKey() }
          );
        }
        await restored.waitUntilRunning({ timeoutMs: WAIT_MS });
        // set the billing bound AFTER the restore: the snapshot's own create
        // settings do not carry a factory TTL, and a wedged lap must die.
        // renewTimeout/setOnTimeout return a NEW resource version; keep it, or
        // the lap-end delete fails with failedPrecondition on the stale ETag.
        let current = restored;
        if (restored.renewTimeout) {
          const renewed = await restored.renewTimeout({ timeoutMs: ttl }).catch((e: any) => {
            this.log(`docker-cloud TTL renewal failed (sandbox keeps its server default): ${String(e?.message ?? e).slice(0, 120)}`);
            return null;
          });
          if (renewed) current = renewed;
        }
        if (current.setOnTimeout) {
          const limited = await current.setOnTimeout({ onTimeout: "delete" }).catch(() => null);
          if (limited) current = limited;
        }
        this.sandbox = current;
        if (waits > 0) this.log(`machine-slot queue: slot freed after ${waits} wait(s) — booting ${this.name}`);
        this.log(`docker-cloud sandbox ${this.name} ready (${current.name})`);
        return current;
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        const http = e?.httpStatus ?? e?.status;
        // a read-after-write 404 right after restore (or a replayed stale
        // response) is worth one fresh request before deferring the lap
        if (this.isNotFound(e) && notFoundRetries < 2) {
          notFoundRetries++;
          this.log(
            `docker-cloud restore answered notFound (retry ${notFoundRetries}/2) — retrying with a fresh request`
          );
          await new Promise((r) => setTimeout(r, 2_000));
          continue;
        }
        if (!this.isQuota(e))
          throw new InfraUnavailableError(
            `docker-cloud restore failed: ${msg.slice(0, 180)}${http ? ` (HTTP ${http})` : ""}`,
            "ssh"
          );
        if (Date.now() + delay > deadline)
          throw new InfraUnavailableError(`machine-slot queue exhausted after ${waits} wait(s): ${msg.slice(0, 120)}`, "quota");
        waits++;
        this.log(`machine-slot queue: docker-cloud at its concurrency cap — waiting ${delay / 1000}s for a slot (wait ${waits}, attempt budget preserved)`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  async bash(script: string, opts: { timeoutMs?: number } = {}): Promise<ShRes> {
    return dockerCloudBash(await this.ensure(), script, opts);
  }

  async bootstrap(): Promise<void> {
    const env = buildMachineEnvFile(this.cfg, {
      gates: false,
      branch: branchName(this.issue),
      base: this.cfg.default_branch,
    }, undefined, this.stateDir);
    const res = await this.bash(env + "\n" + bootstrapScriptFor(this.cfg, branchName(this.issue)), { timeoutMs: 10 * 60_000 });
    if (res.code !== 0 || !res.stdout.includes("BOOTSTRAP_OK")) {
      const detail = (res.stderr.trim() || res.stdout.trim()).slice(0, 300);
      if (res.code === 125 || isInfraTransportText(detail)) {
        await this.destroy().catch(() => {});
        this.sandbox = null;
        throw new InfraUnavailableError(`docker-cloud bootstrap unavailable (exit ${res.code}): ${detail}`, "ssh");
      }
      throw new Error(`docker-cloud bootstrap failed (exit ${res.code}): ${detail}`);
    }
  }

  async callStage(
    stage: StageName,
    o: {
      models: StageModels;
      prompt: string;
      systemPrompt: string;
      tools?: string[];
      extraArgs?: string[];
      timeoutMs: number;
    }
  ): Promise<MachineStageResult & { stage: typeof stage }> {
    const shape = stageShape(stage);
    if (shape.bootstrap) await this.bootstrap();
    const envFile = buildMachineEnvFile(this.cfg, {
      gates: shape.gates,
      restore: shape.restore,
      stageName: stage,
      branch: branchName(this.issue),
      base: this.cfg.default_branch,
    }, undefined, this.stateDir);
    const sandbox = await this.ensure();
    // keep the billing bound fresh across repair rounds; the service still
    // deletes the sandbox at the end of the lap. Keep the returned handle —
    // renewTimeout changes the resource version.
    const renewed = sandbox.renewTimeout ? await sandbox.renewTimeout({ timeoutMs: ttlMs(this.cfg) }).catch(() => null) : null;
    if (renewed) this.sandbox = renewed;
    const res = await callDockerCloudStage(this.sandbox ?? sandbox, {
      models: o.models,
      gates: shape.gates,
      branch: branchName(this.issue),
      base: this.cfg.default_branch,
      envFile,
      prompt: o.prompt,
      systemPrompt: o.systemPrompt,
      tools: o.tools,
      extraArgs: o.extraArgs,
      // OUTSIDE the clone: the same session-dir rule every machine driver uses
      sessionDir: `${dirname(repoDirFor(this.cfg))}/.pdf-sessions/issue-${this.issue}`,
      timeoutMs: o.timeoutMs,
      session: `pdf-${this.name}-${stage}-${Date.now()}`,
    });
    return { ...res, stage };
  }

  /** Best-effort deletion; a lap machine is always safe to lose. The service
   *  TTL is the backstop, not the plan. */
  async destroy(): Promise<void> {
    const api = this.client;
    try {
      let target = this.sandbox ?? (api ? await this.findByDisplayName(api) : null);
      if (target) {
        // the handle can predate a renewTimeout/setOnTimeout; delete needs the
        // current ETag
        if (target.refresh) target = (await target.refresh().catch(() => target)) ?? target;
        const deleted = await target.delete({ force: true }, { timeoutMs: 60_000 });
        const waiter = (deleted ?? target).waitUntilDeleted;
        if (waiter) await waiter.call(deleted ?? target, { timeoutMs: 60_000 }).catch(() => {});
        this.log(`docker-cloud sandbox ${this.name} deleted`);
      }
    } catch (e: any) {
      this.log(`docker-cloud sandbox ${this.name} delete failed (janitor/TTL will catch it): ${String(e?.message ?? e).slice(0, 150)}`);
    } finally {
      this.sandbox = null;
      await api?.close().catch(() => {});
      this.client = null;
    }
  }
}

export function openDockerCloudLapMachine(
  cfg: RepoConfig,
  issue: number,
  log?: (msg: string) => void,
  gen?: number,
  stateDir?: string,
  client?: DockerCloudApi
): DockerCloudLapMachine {
  return new DockerCloudLapMachine(cfg, issue, log, gen, stateDir, client);
}
