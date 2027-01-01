import { describe, test, expect } from "bun:test";
import {
  dockerCloudFromEnv,
  dockerCloudTtlMinutes,
  DockerCloudLapMachine,
  openDockerCloudLapMachine,
  type CloudProcess,
  type CloudProcessConnection,
  type CloudProcessEvent,
  type CloudSandbox,
  type CloudSnapshot,
  type DockerCloudApi,
} from "../src/machine-docker-cloud";
import { InfraUnavailableError } from "../src/machine";
import { loadRepoConfig } from "../src/config";
import { writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const cfgFor = (snapshot = "snap-1", ttlMinutes = 60): any => {
  const dir = mkdtempSync(join(tmpdir(), "pdf-dcloud-"));
  const p = join(dir, "config.json");
  writeFileSync(
    p,
    JSON.stringify({
      repo: "techafreshh/factory-smoke-9",
      slug: "factory-smoke-9",
      default_branch: "main",
      attempts: 3,
      models: { default: { provider: "p", model: "p/m", fallback: [] } },
      scenario: { ports: [8100, 8102] },
      env: { mode: "docker-cloud", docker_cloud: { repo_dir: "/home/agent/workspace/repo", snapshot, ttl_minutes: ttlMinutes } },
    })
  );
  return loadRepoConfig(p);
};

const CANNED_JSON = JSON.stringify({
  type: "message_end",
  message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "PI_OK" }] },
});

/** Build a fake cloud process whose stream yields the recorded SDK event
 *  shape: `{type:"chunk", chunk:{stream, data}}` then `{type:"exited",
 *  exited:{exitCode}}`. `started` captures the request and stdin. */
function fakeProcess(stdout: string, rc = 0): { proc: CloudProcess; started: any } {
  const started: any = { args: null, options: null, stdin: "", closedStdin: false, signals: [] as string[] };
  const proc: CloudProcess = {
    name: "processes/p1",
    exitCode: rc,
    state: "exited",
    async connect() {
      const events: CloudProcessEvent[] = [
        { type: "chunk", chunk: { stream: "stdout", data: stdout } },
        { type: "exited", exited: { exitCode: rc } },
      ];
      const conn: CloudProcessConnection = {
        async write(value) {
          started.stdin += typeof value === "string" ? value : Buffer.from(value).toString("utf8");
        },
        async closeStdin() {
          started.closedStdin = true;
        },
        async close() {},
        async *[Symbol.asyncIterator]() {
          for (const e of events) yield e;
        },
      };
      return conn;
    },
    async signal(signal) {
      started.signals.push(signal);
      return {};
    },
    async refresh() {
      return { exitCode: rc };
    },
  };
  return { proc, started };
}

function fakeClient(opts: { runRc?: number; runOut?: string; restoreError?: Error; restoreErrors?: Error[]; runError?: Error; stageRc?: number; snapshotError?: Error } = {}) {
  const calls: any = {
    getSnapshot: [] as string[],
    restores: [] as any[],
    runs: [] as any[],
    starts: [] as any[],
    deletes: [] as any[],
    renews: [] as any[],
    onTimeouts: [] as any[],
    closed: 0,
    getSandbox: [] as string[],
    writes: [] as { path: string; content: string }[],
  };
  const sandbox: CloudSandbox = {
    name: "sandboxes/uid-1",
    displayName: "",
    core: { labels: {} },
    async delete(o) {
      calls.deletes.push(o);
      return { name: "sandboxes/uid-1" };
    },
    async waitUntilRunning() {
      return sandbox;
    },
    async waitUntilDeleted() {},
    async renewTimeout(input) {
      calls.renews.push(input);
      return sandbox;
    },
    async setOnTimeout(input) {
      calls.onTimeouts.push(input);
      return sandbox;
    },
    async snapshot() {
      throw new Error("snapshot not used in this test");
    },
    processes: {
      async run(input, options) {
        calls.runs.push({ input, options });
        if (opts.runError) throw opts.runError;
        const cmd = String(input?.args?.[2] ?? "");
        if (cmd.includes("timeout -k 10")) {
          const rc = opts.stageRc ?? 0;
          return { exitCode: rc, stdout: `PDFRC=${rc}\n${CANNED_JSON}\n`, stderr: "", incomplete: false };
        }
        const nonce = /\.pdf-([a-z0-9]+)-\$\$/.exec(cmd)?.[1] ?? "x";
        const rc = opts.runRc ?? 0;
        const stdout = `PDFRC-${nonce}:${rc}\nPDFO-${nonce}-START\n${opts.runOut ?? "BOOTSTRAP_OK"}\nPDFO-${nonce}-END\nPDFE-${nonce}-START\n\nPDFE-${nonce}-END`;
        return { exitCode: rc, stdout, stderr: "", incomplete: false };
      },
      async start(input, options) {
        calls.starts.push({ input, options });
        const { proc, started } = fakeProcess(`PDFRC=${opts.stageRc ?? 0}\n${CANNED_JSON}\n`, opts.stageRc ?? 0);
        started.args = input;
        started.options = options;
        calls.started = started;
        return proc;
      },
    },
    files: {
      async write(path, content) {
        calls.writes.push({ path, content: String(content) });
      },
      async read() {
        return "";
      },
    },
  };
  const snapshot: CloudSnapshot = {
    name: "snapshots/uid-1",
    status: "ready",
    async waitUntilReady() {
      return snapshot;
    },
    async restore(input, options) {
      calls.restores.push({ input, options });
      const next = opts.restoreErrors?.shift();
      if (next) throw next;
      if (opts.restoreError) throw opts.restoreError;
      sandbox.displayName = input.displayName;
      return sandbox;
    },
  };
  const client: DockerCloudApi = {
    async create() {
      throw new Error("create not used");
    },
    async getSandbox(name) {
      calls.getSandbox.push(name);
      return null as any;
    },
    async listSandboxes() {
      return [sandbox];
    },
    async getSnapshot(name) {
      calls.getSnapshot.push(name);
      if (opts.snapshotError) throw opts.snapshotError;
      return snapshot;
    },
    async launchKit() {
      return sandbox;
    },
    async close() {
      calls.closed++;
    },
  };
  return { client, calls, sandbox };
}

describe("dockerCloud config", () => {
  test("ttl defaults to 120 minutes and clamps to the cloud's 24h ceiling", () => {
    expect(dockerCloudTtlMinutes(cfgFor("snap-1", 60))).toBe(60);
    const noTtl = cfgFor("snap-1", 60) as any;
    noTtl.env.docker_cloud.ttl_minutes = undefined;
    expect(dockerCloudTtlMinutes(noTtl)).toBe(120);
    noTtl.env.docker_cloud.ttl_minutes = 9999;
    expect(dockerCloudTtlMinutes(noTtl)).toBe(1440);
  });

  test("a docker-cloud repo without an explicit attempt ceiling gets the cloud-priced default", () => {
    const cfg = cfgFor();
    expect(cfg.limits?.daily_attempts).toBe(10);
    const dir = mkdtempSync(join(tmpdir(), "pdf-dcloud-"));
    const p = join(dir, "config.json");
    writeFileSync(
      p,
      JSON.stringify({
        repo: "acme/app",
        models: { default: { provider: "p", model: "p/m" } },
        limits: { daily_attempts: 4 },
        env: { mode: "docker-cloud", docker_cloud: { repo_dir: "/home/agent/workspace/repo", snapshot: "x" } },
      })
    );
    expect(loadRepoConfig(p).limits?.daily_attempts).toBe(4);
  });

  test("invalid ttl is rejected at load time", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdf-dcloud-"));
    const p = join(dir, "config.json");
    writeFileSync(
      p,
      JSON.stringify({
        repo: "acme/app",
        models: { default: { provider: "p", model: "p/m" } },
        env: { mode: "docker-cloud", docker_cloud: { repo_dir: "/home/agent/workspace/repo", snapshot: "x", ttl_minutes: 0 } },
      })
    );
    expect(() => loadRepoConfig(p)).toThrow(/ttl_minutes/);
  });
});

describe("DockerCloudLapMachine", () => {
  test("ensure restores the configured snapshot once, with a delete TTL and factory labels", async () => {
    const { client, calls, sandbox } = fakeClient();
    const m = new DockerCloudLapMachine(cfgFor("snap-1", 60), 11, () => {}, 3, undefined, client);
    await m.bash("true");
    await m.bash("true");
    expect(calls.getSnapshot).toEqual(["snap-1"]);
    expect(calls.restores.length).toBe(1);
    expect(calls.restores[0].input.displayName).toBe("pdf-factory-smoke-9-i11-g3");
    expect(calls.restores[0].input.launchOverrides.labels).toMatchObject({
      factory: "1",
      repo: "techafreshh/factory-smoke-9",
      issue: "11",
      name: "pdf-factory-smoke-9-i11-g3",
    });
    expect(calls.renews).toEqual([{ timeoutMs: 60 * 60_000 }]);
    expect(calls.onTimeouts).toEqual([{ onTimeout: "delete" }]);
    expect(sandbox.displayName).toBe("pdf-factory-smoke-9-i11-g3");
  });

  test("PDF_DOCKER_CLOUD_NETWORK=allow-all rides the restore launch overrides", async () => {
    const had = process.env.PDF_DOCKER_CLOUD_NETWORK;
    process.env.PDF_DOCKER_CLOUD_NETWORK = "allow-all";
    try {
      const { client, calls } = fakeClient();
      const m = new DockerCloudLapMachine(cfgFor(), 11, () => {}, 3, undefined, client);
      await m.bash("true");
      expect(calls.restores[0].input.launchOverrides.networkPolicies).toEqual([{ mode: "allowAll" }]);
    } finally {
      if (had === undefined) delete process.env.PDF_DOCKER_CLOUD_NETWORK;
      else process.env.PDF_DOCKER_CLOUD_NETWORK = had;
    }
  });

  test("a missing snapshot is a config error; a restore failure mentioning snapshot is infra", async () => {
    const notFound: any = new Error("not found");
    notFound.httpStatus = 404;
    const missing = fakeClient({ snapshotError: notFound });
    const m1 = new DockerCloudLapMachine(cfgFor(), 11, () => {}, 3, undefined, missing.client);
    await expect(m1.bash("true")).rejects.toThrow(/was not found/);

    const restore: any = new Error("snapshot snapshots/x restore failed");
    restore.httpStatus = 500;
    const broken = fakeClient({ restoreError: restore });
    const m2 = new DockerCloudLapMachine(cfgFor(), 11, () => {}, 3, undefined, broken.client);
    await expect(m2.bash("true")).rejects.toBeInstanceOf(InfraUnavailableError);
  });

  test("restore idempotency keys are fresh across machines that reuse a display name", async () => {
    // an acceptance machine is always pdf-<slug>-i0-g0: with the old
    // deterministic key the API replayed a deleted sandbox's restore result
    // (idempotency replay) and every later run within ~24h got notFound
    const a = fakeClient();
    const b = fakeClient();
    const m1 = new DockerCloudLapMachine(cfgFor(), 11, () => {}, 3, undefined, a.client);
    const m2 = new DockerCloudLapMachine(cfgFor(), 11, () => {}, 3, undefined, b.client);
    await m1.bash("true");
    await m2.bash("true");
    const k1 = a.calls.restores[0].options.idempotencyKey;
    const k2 = b.calls.restores[0].options.idempotencyKey;
    expect(k1).toContain("docker-cloud-restore-pdf-factory-smoke-9-i11-g3-");
    expect(k2).toContain("docker-cloud-restore-pdf-factory-smoke-9-i11-g3-");
    expect(k1).not.toBe(k2);
  });

  test("a notFound restore is retried with a fresh request and succeeds", async () => {
    const notFound: any = new Error("notFound");
    notFound.httpStatus = 404;
    const logs: string[] = [];
    const { client, calls } = fakeClient({ restoreErrors: [notFound] });
    const m = new DockerCloudLapMachine(cfgFor(), 11, (l) => logs.push(l), 3, undefined, client);
    const res = await m.bash("true");
    expect(res.code).toBe(0);
    expect(calls.restores.length).toBe(2);
    expect(calls.restores[0].options.idempotencyKey).not.toBe(calls.restores[1].options.idempotencyKey);
    expect(logs.join("\n")).toContain("retry 1/2");
  });

  test("a stale sandbox with the same display name is found by listing and deleted before restore", async () => {
    // the SDK addresses sandboxes by resource name (sandboxes/sbx_…), so the
    // old getSandbox(displayName) lookup could never find a stale one
    const { client, calls, sandbox } = fakeClient();
    sandbox.displayName = "pdf-factory-smoke-9-i11-g3";
    const logs: string[] = [];
    const m = new DockerCloudLapMachine(cfgFor(), 11, (l) => logs.push(l), 3, undefined, client);
    await m.bash("true");
    expect(calls.deletes.length).toBe(1);
    expect(logs.join("\n")).toContain("already exists — removing the stale one");
    expect(calls.restores.length).toBe(1);
  });

  test("bash maps the framed exec output onto ShRes", async () => {
    const { client } = fakeClient({ runOut: "BOOTSTRAP_OK" });
    const m = new DockerCloudLapMachine(cfgFor(), 11, () => {}, 3, undefined, client);
    const res = await m.bash("echo hi", { timeoutMs: 9000 });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("BOOTSTRAP_OK");
    expect(res.timedOut).toBe(false);
  });

  test("callStage writes the three-line payload to a sandbox file and runs the driver", async () => {
    const { client, calls } = fakeClient();
    const m = new DockerCloudLapMachine(cfgFor(), 11, () => {}, 3, undefined, client);
    const r = await m.callStage("plan", {
      models: { base: { provider: "p", model: "p/m" }, fallback: [] },
      prompt: "do the thing",
      systemPrompt: "sys",
      timeoutMs: 9000,
    });
    expect(r.outcome.kind).toBe("ok");
    expect(calls.runs.length).toBe(2); // bootstrap + stage
    const stage = calls.runs.find((x: any) => String(x.input?.args?.[2] ?? "").includes("timeout -k 10"));
    expect(stage).toBeTruthy();
    const payload = calls.writes[calls.writes.length - 1]?.content ?? "";
    expect(payload).toContain("PDFENV ");
    expect(payload).toContain("PDFPROMPT ");
    expect(payload).not.toContain("do the thing"); // base64, not plaintext
    expect(payload.trim().split("\n").length).toBe(3);
  });

  test("a provider failure advances the fallback chain", async () => {
    const { client, calls } = fakeClient({ stageRc: 1 });
    const m = new DockerCloudLapMachine(cfgFor(), 11, () => {}, 3, undefined, client);
    const r = await m.callStage("implement", {
      models: { base: { provider: "p", model: "p/a" }, fallback: [{ provider: "p", model: "p/b" }] },
      prompt: "x",
      systemPrompt: "sys",
      timeoutMs: 9000,
    });
    expect(r.outcome.kind).toBe("provider_error");
    expect(r.modelsTried.map((t) => t.spec.model)).toEqual(["p/a", "p/b"]);
    expect(calls.runs.filter((x: any) => String(x.input?.args?.[2] ?? "").includes("timeout -k 10")).length).toBe(2);
  });

  test("destroy deletes the sandbox and closes the client", async () => {
    const { client, calls } = fakeClient();
    const m = new DockerCloudLapMachine(cfgFor(), 11, () => {}, 3, undefined, client);
    await m.bash("true");
    await m.destroy();
    expect(calls.deletes).toEqual([{ force: true }]);
    expect(calls.closed).toBe(1);
  });

  test("a missing Docker PAT is a typed infra failure, not an attempt burn", async () => {
    const hadId = process.env.DOCKER_ID;
    const hadPat = process.env.DOCKER_PAT;
    delete process.env.DOCKER_ID;
    delete process.env.DOCKER_PAT;
    try {
      const m = new DockerCloudLapMachine(cfgFor(), 11, () => {});
      await expect(m.bash("true")).rejects.toThrow(InfraUnavailableError);
    } finally {
      if (hadId !== undefined) process.env.DOCKER_ID = hadId;
      if (hadPat !== undefined) process.env.DOCKER_PAT = hadPat;
    }
  });

  test("the concurrency cap queues with the attempt budget preserved", async () => {
    const logs: string[] = [];
    const { client } = fakeClient();
    let first = true;
    const restore = (client.getSnapshot as any).bind(client);
    // wrap restore once to reject the first call with a 429
    const snap = await restore("snap-1");
    snap.restore = async () => {
      if (first) {
        first = false;
        const e: any = new Error("too many concurrent sandboxes");
        e.httpStatus = 429;
        throw e;
      }
      return fakeClient().sandbox;
    };
    process.env.PDF_SLOT_QUEUE_DEADLINE_MS = "1500";
    process.env.PDF_SLOT_QUEUE_DELAY_MS = "100";
    try {
      const m = new DockerCloudLapMachine(cfgFor(), 11, (s) => logs.push(s), 3, undefined, client);
      await m.bash("true").catch(() => {});
    } finally {
      delete process.env.PDF_SLOT_QUEUE_DEADLINE_MS;
      delete process.env.PDF_SLOT_QUEUE_DELAY_MS;
    }
    expect(logs.join("\n")).toContain("machine-slot queue");
  });
});

describe("dockerCloudFromEnv + dispatch", () => {
  test("refuses to build without a Docker ID and PAT", () => {
    const hadId = process.env.DOCKER_ID;
    const hadPat = process.env.DOCKER_PAT;
    delete process.env.DOCKER_ID;
    delete process.env.DOCKER_PAT;
    try {
      expect(() => dockerCloudFromEnv()).toThrow(/DOCKER_ID and DOCKER_PAT are not set/);
    } finally {
      if (hadId !== undefined) process.env.DOCKER_ID = hadId;
      if (hadPat !== undefined) process.env.DOCKER_PAT = hadPat;
    }
  });

  test("openDockerCloudLapMachine names sandboxes with the fleet convention", () => {
    const m = openDockerCloudLapMachine(cfgFor(), 11, undefined, 3, undefined, fakeClient().client);
    expect(m.name).toBe("pdf-factory-smoke-9-i11-g3");
  });
});
