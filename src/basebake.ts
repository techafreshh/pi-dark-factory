/**
 * Fleet base snapshots — the operator-side "one dev base per platform"
 * (docs/execution-modes.md, "Shared dev bases").
 *
 * A repo's golden snapshot is per-repo and enriches a base with the repo's
 * own deps. This module bakes the BASE itself: the toolchain every lap needs
 * before any repo-specific install (node, python, go, git, gh, bun, Docker
 * Engine + Compose, pi) plus the acceptance toolchain the verify gate and the
 * drain walk need (Chromium, the e2e runner, agent-browser) and the security
 * scanner (penthera). One
 * versioned snapshot per platform, stored under `shared-base.platforms.<p>`
 * in state/base-snapshot.json; repos point at the alias `shared-base` and
 * every platform resolves its own physical name.
 *
 * Seeds come from what the provider already ships, not from a bare image:
 *   instabox  template agent-browser  (Debian 13: node/python/go/rust/java/
 *             bun/docker/gh/chrome/agents — see https://instabox.sh/docs/limits)
 *   boxd      the default Ubuntu 24.04 image (node/python/go/git/chrome/agents
 *             and Docker Engine + Compose; https://boxd.sh/faq)
 *   daytona   snapshot daytona-medium (Python + Node, 2 vCPU/4 GiB/8 GiB)
 *   e2b       template base / fromBaseImage() (Debian: python/node/git/gh)
 *
 * InstaVM is deliberately not supported: its snapshot build takes an OCI
 * image and caps the build disk at 3 GiB, so a dev base does not fit there.
 *
 * The bake fails loudly (exit 31/32 markers from the in-box script) when a
 * platform cannot carry the browser (egress allowlist) or a tool install
 * fails — a base that is silently missing node is exactly the failure this
 * command exists to end.
 */
import { InstaBox, InstaBoxError, sanitizeMachinePart } from "./instabox";
import { boxdClientFromEnv, boxdBash, raceDeadline } from "./machine-boxd";
import { daytonaClientFromEnv, daytonaBash } from "./machine-daytona";
import { Template as E2bTemplate } from "e2b";
import { browserBakeScript } from "./browserbake";
import { pentheraSpec } from "./security";
import { escapeSh, machineBash } from "./machine";
import { dockerCloudBash, dockerCloudFromEnv, dockerCloudNetworkPolicies, withNetworkPolicies } from "./machine-docker-cloud";
import { readBases, setBasePlatform, SHARED_BASE_ALIAS } from "./sharedbase";
import { receipt } from "./receipts";
import { MACHINE_MODES, type MachineMode } from "./types";

export const BASE_PLATFORMS = ["instabox", "boxd", "daytona", "e2b", "docker-cloud"] as const;
export type BasePlatform = (typeof BASE_PLATFORMS)[number];

export function isBasePlatform(p: string | undefined | null): p is BasePlatform {
  return (BASE_PLATFORMS as readonly string[]).includes(p ?? "");
}

export type BaseSeedKind = "template" | "snapshot" | "image" | "kit";

export interface BaseSeed {
  kind: BaseSeedKind;
  /** empty means "the platform's default image" (boxd) or `fromBaseImage()` (e2b) */
  value: string;
  label: string;
}

/** The richest stock starting point each platform ships (see the module doc). */
export const BASE_SEEDS: Record<BasePlatform, BaseSeed> = {
  instabox: {
    kind: "template",
    value: "agent-browser",
    label: "instabox template agent-browser (Debian 13: node/python/go/rust/java/bun/docker/gh/chrome)",
  },
  boxd: {
    kind: "image",
    value: "",
    label: "boxd default image (Ubuntu 24.04: node/python/go/git/chrome; Docker Engine + Compose preinstalled)",
  },
  daytona: {
    kind: "snapshot",
    value: "daytona-medium",
    label: "daytona snapshot daytona-medium (Python + Node, 2 vCPU/4 GiB/8 GiB)",
  },
  e2b: {
    kind: "template",
    value: "base",
    label: "e2b base image (Debian: python/node/git/gh/build-essential)",
  },
  "docker-cloud": {
    kind: "kit",
    value: "shell",
    label: "Docker Cloud Sandboxes shell kit (Ubuntu: node/python/go/git/docker CLI; agent user with sudo)",
  },
};

/** Pinned so a base is reproducible; override with PDF_GO_VERSION. */
export const BASE_GO_VERSION = process.env.PDF_GO_VERSION ?? "1.27.1";

/** Pinned Node for seeds whose stock image is older than pi/e2e require. */
export const BASE_NODE_VERSION = process.env.PDF_NODE_VERSION ?? "22.23.5";

/** bash + node's npm global bin dirs cover every seed's PATH layout. */
const DEV_TOOLS_INSTALL = [
  `set -u`,
  // root on e2b/daytona lanes, non-root with sudo on instabox/boxd; a
  // no-sudo box fails the checks below instead of silently skipping installs
  `SUDO=""`,
  `if [ "$(id -u)" -ne 0 ] && sudo -n true 2>/dev/null; then SUDO="sudo -n"; fi`,
  `export DEBIAN_FRONTEND=noninteractive`,
  `apt_install() { if command -v apt-get >/dev/null 2>&1; then for i in 1 2 3 4 5; do $SUDO env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::LockTimeout=120 -o DPkg::Lock::Timeout=120 update -qq >/dev/null 2>&1 && break; sleep 10; done; for i in 1 2 3; do $SUDO env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::LockTimeout=120 -o DPkg::Lock::Timeout=120 install -y "$@" >/dev/null 2>&1 && return 0; sleep 5; done; $SUDO env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::LockTimeout=120 -o DPkg::Lock::Timeout=120 install -y "$@"; fi; }`,
  // npm globals must land on the PATH the stage shell uses. On boxd the
  // image's node is nvm-managed: a plain `npm i -g` installs into
  // /home/boxd/.nvm/.../bin, which is NOT on that PATH — the install exits 0
  // and pi/penthera are still invisible at smoke time (2026-11-25). Install
  // to /usr/local first, keep the user-level install as the no-sudo fallback,
  // and link the npm prefix's binary when the fallback is what worked.
  `install_global() {`,
  `  pkg="$1"; bin="$2"; force="\${3:-0}"`,
  `  [ "$force" != "1" ] && command -v "$bin" >/dev/null 2>&1 && return 0`,
  `  $SUDO env NPM_CONFIG_PREFIX=/usr/local npm i -g "$pkg" >/dev/null 2>&1 || npm i -g "$pkg" >/dev/null 2>&1 || true`,
  `  if ! command -v "$bin" >/dev/null 2>&1; then`,
  `    GP=$(npm prefix -g 2>/dev/null || true)`,
  `    if [ -n "$GP" ] && [ -x "$GP/bin/$bin" ]; then $SUDO ln -sf "$GP/bin/$bin" "/usr/local/bin/$bin" 2>/dev/null || true; fi`,
  `  fi`,
  `  command -v "$bin" >/dev/null 2>&1`,
  `}`,
  `for t in git curl ca-certificates jq; do command -v "$t" >/dev/null 2>&1 || apt_install "$t"; done`,
  // the browser bake below calls `sudo -n` literally; a minimal Debian image
  // (Daytona's ubuntu seed) has no sudo at all, so even root fails there
  `command -v sudo >/dev/null 2>&1 || apt_install sudo`,
  `command -v gcc >/dev/null 2>&1 || apt_install build-essential`,
  `command -v python3 >/dev/null 2>&1 || apt_install python3 python3-pip python3-venv`,
  // pi/e2e need Node 22.22.3+ or 24.8+; a major-only check left the Docker
  // Cloud shell kit's 22.22.1 in place and every e2e invocation failed at
  // bake time (2026-12-05). Install the official Node tarball under /usr/local
  // rather than NodeSource+apt: on Debian the distro `npm` package conflicts
  // with NodeSource `nodejs`, so the upgrade fails and the seed's Node 20
  // remains (daytona-medium, 2026-11-24).
  `NODE_OK=0`,
  `command -v node >/dev/null 2>&1 && NODE_OK=$(node -e 'const [a,b,c]=process.versions.node.split(".").map(Number); process.stdout.write(((a>24)||(a===24&&b>=8)||(a===22&&(b>22||(b===22&&c>=3))))?"1":"0")' 2>/dev/null || echo 0)`,
  `if [ "\${NODE_OK:-0}" != "1" ]; then`,
  `  NODE_CUR=$(node -p 'process.versions.node' 2>/dev/null || echo none)`,
  `  NARCH=$(uname -m); case "$NARCH" in aarch64|arm64) NARCH=arm64 ;; *) NARCH=x64 ;; esac`,
  `  NODE_DIR=/usr/local/lib/nodejs/node-v${BASE_NODE_VERSION}-linux-\${NARCH}`,
  `  echo "BASE_TOOLS: installing Node ${BASE_NODE_VERSION} ($NARCH, found \${NODE_CUR})"`,
  `  curl -fsSL "https://nodejs.org/dist/v${BASE_NODE_VERSION}/node-v${BASE_NODE_VERSION}-linux-\${NARCH}.tar.gz" -o /tmp/pdf-node.tgz`,
  `  $SUDO mkdir -p /usr/local/lib/nodejs`,
  `  $SUDO tar -xzf /tmp/pdf-node.tgz -C /usr/local/lib/nodejs`,
  `  $SUDO ln -sf "$NODE_DIR/bin/node" /usr/local/bin/node`,
  `  $SUDO ln -sf "$NODE_DIR/bin/npm" /usr/local/bin/npm`,
  `  $SUDO ln -sf "$NODE_DIR/bin/npx" /usr/local/bin/npx`,
  `  rm -f /tmp/pdf-node.tgz`,
  `  hash -r 2>/dev/null || true`,
  `  export NPM_CONFIG_PREFIX=/usr/local`,
  `fi`,
  `command -v npm >/dev/null 2>&1 || apt_install npm`,
  // gh: present on the instabox and e2b seeds; install from GitHub's own apt
  // repo on boxd/daytona (distro repos lag or omit it)
  `if ! command -v gh >/dev/null 2>&1; then`,
  `  if command -v apt-get >/dev/null 2>&1; then`,
  `    $SUDO mkdir -p -m 755 /etc/apt/keyrings`,
  `    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | $SUDO tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null 2>&1 || true`,
  `    $SUDO chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg 2>/dev/null || true`,
  `    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | $SUDO tee /etc/apt/sources.list.d/github-cli.list >/dev/null 2>&1 || true`,
  `    apt_install gh`,
  `  fi`,
  `fi`,
  // go: present on instabox/boxd; the official tarball is the reproducible
  // path on daytona/e2b (distro packages lag by a year)
  `if ! command -v go >/dev/null 2>&1; then`,
  `  GARCH=$(dpkg --print-architecture 2>/dev/null || echo amd64)`,
  `  case "$GARCH" in arm64) GARCH=arm64 ;; *) GARCH=amd64 ;; esac`,
  `  echo "BASE_TOOLS: installing Go ${BASE_GO_VERSION} ($GARCH)"`,
  `  curl -fsSL "https://go.dev/dl/go${BASE_GO_VERSION}.linux-\${GARCH}.tar.gz" -o /tmp/pdf-go.tgz`,
  `  $SUDO rm -rf /usr/local/go && $SUDO tar -C /usr/local -xzf /tmp/pdf-go.tgz`,
  `  $SUDO ln -sf /usr/local/go/bin/go /usr/local/bin/go`,
  `  $SUDO ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt`,
  `  rm -f /tmp/pdf-go.tgz`,
  `fi`,
  // bun: the factory's e2e toolchain and several repos use it; npm's package
  // is the simplest system-wide install, the official script the fallback
  `if ! command -v bun >/dev/null 2>&1; then`,
  `  install_global bun bun || (curl -fsSL https://bun.sh/install | bash) || true`,
  `  [ -x "$HOME/.bun/bin/bun" ] && $SUDO ln -sf "$HOME/.bun/bin/bun" /usr/local/bin/bun || true`,
  `fi`,
  // docker: every machine lane must be able to run the product's services in
  // containers (a scenario's `docker compose up` database, an agent checking
  // its product against a real dependency). The instabox template, boxd and
  // the Docker Cloud shell kit already ship it; daytona and e2b get it here.
  // get.docker.com is Docker's own installer (it enables the service where an
  // init exists); the distro package is the fallback when that host is blocked.
  `if ! command -v docker >/dev/null 2>&1; then`,
  `  echo "BASE_TOOLS: installing Docker Engine"`,
  `  (curl -fsSL https://get.docker.com | $SUDO sh) >/dev/null 2>&1 || apt_install docker.io || true`,
  `fi`,
  // compose v2 plugin: docker.io from older releases ships only the legacy binary
  `if command -v docker >/dev/null 2>&1 && ! docker compose version >/dev/null 2>&1; then`,
  `  apt_install docker-compose-v2 >/dev/null 2>&1 || apt_install docker-compose-plugin >/dev/null 2>&1 || apt_install docker-compose >/dev/null 2>&1 || true`,
  `fi`,
  // the daemon is a PROCESS: a snapshot captures disk only. Start it for the
  // smoke, and leave an idempotent starter for laps on platforms whose init
  // does not launch dockerd itself (the instabox/boxd/docker-cloud seeds do).
  `cat > /tmp/pdf-docker-up <<'PDF_DOCKER_UP'`,
  `#!/bin/sh`,
  `# start the Docker daemon if it is not already answering (idempotent).`,
  `# The lap user is not root on every lane (e2b runs as "user"), so elevate`,
  `# through passwordless sudo when it exists.`,
  `SUDO=""`,
  `if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then SUDO="sudo -n"; fi`,
  `docker info >/dev/null 2>&1 && exit 0`,
  `if command -v systemctl >/dev/null 2>&1; then $SUDO systemctl start docker >/dev/null 2>&1 || true; fi`,
  `if command -v service >/dev/null 2>&1; then $SUDO service docker start >/dev/null 2>&1 || true; fi`,
  `docker info >/dev/null 2>&1 && exit 0`,
  `if command -v dockerd >/dev/null 2>&1; then $SUDO nohup dockerd >/tmp/pdf-dockerd.log 2>&1 & fi`,
  `i=0`,
  `while [ "$i" -lt "\${PDF_DOCKER_WAIT:-30}" ]; do`,
  // a daemon started by root owns its socket root:docker; the lap user is not
  // in that group in a fresh sandbox, so hand the socket over (Docker access
  // is already root-equivalent inside a disposable single-tenant box)
  `  if [ "$(id -u)" -ne 0 ] && [ -S /var/run/docker.sock ]; then $SUDO chown "$(id -u):$(id -g)" /var/run/docker.sock 2>/dev/null || true; fi`,
  `  docker info >/dev/null 2>&1 && exit 0`,
  `  sleep 1; i=$((i+1))`,
  `done`,
  `exit 1`,
  `PDF_DOCKER_UP`,
  `if $SUDO install -m 755 /tmp/pdf-docker-up /usr/local/bin/pdf-docker-up 2>/dev/null || cp /tmp/pdf-docker-up /usr/local/bin/pdf-docker-up 2>/dev/null; then :; else echo "BASE_TOOLS: pdf-docker-up could not be installed to /usr/local/bin"; fi`,
  `rm -f /tmp/pdf-docker-up`,
  `command -v docker >/dev/null 2>&1 && { pdf-docker-up || true; }`,
  // pi itself: every machine-mode stage execs $PI_BIN, and the stage driver
  // does not ship the binary — the snapshot is the only place it can live.
  // pi >= 1.3 (built-in MCP) is the fleet floor: upgrade a seed's older pi.
  `if ! command -v pi >/dev/null 2>&1 || ! pi mcp --help >/dev/null 2>&1; then`,
  `  install_global @earendil-works/pi-coding-agent pi 1`,
  `fi`,
  // penthera: the per-merge scan runs host-side, but the base carries the
  // pinned scanner so in-box verification and a future box-side scan work
  `install_global ${escapeSh(pentheraSpec())} penthera`,
  `echo DEV_TOOLS_INSTALLED`,
].join("\n");

const DEV_TOOLS_SMOKE = [
  `set -u`,
  `fail=0`,
  `NODE_MAJ=0; command -v node >/dev/null 2>&1 && NODE_MAJ=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)`,
  `if [ "\${NODE_MAJ:-0}" -ge 22 ]; then echo "NODE_OK $(node --version)"; else echo "NODE_TOO_OLD \${NODE_MAJ:-none} (need >=22)"; fail=1; fi`,
  `python3 --version >/dev/null 2>&1 && echo "PYTHON_OK $(python3 --version 2>&1)" || { echo PYTHON_MISSING; fail=1; }`,
  `git --version >/dev/null 2>&1 && echo "GIT_OK $(git --version)" || { echo GIT_MISSING; fail=1; }`,
  `go version >/dev/null 2>&1 && echo "GO_OK $(go version)" || { echo GO_MISSING; fail=1; }`,
  `gh --version >/dev/null 2>&1 && echo "GH_OK $(gh --version | head -1)" || { echo GH_MISSING; fail=1; }`,
  `bun --version >/dev/null 2>&1 && echo "BUN_OK $(bun --version)" || { echo BUN_MISSING; fail=1; }`,
  // the binary is required; a daemon that cannot start in the bake box is a
  // platform limit (container sandboxes), not a broken base — the lap starts it
  `if command -v docker >/dev/null 2>&1; then`,
  `  if docker info >/dev/null 2>&1; then echo "DOCKER_OK $(docker --version)"; else echo "DOCKER_NO_DAEMON $(docker --version) (run pdf-docker-up in the lap)"; fi`,
  `  if docker compose version >/dev/null 2>&1; then echo "COMPOSE_OK $(docker compose version --short 2>/dev/null || echo v2)"; else echo COMPOSE_MISSING; fi`,
  `  command -v pdf-docker-up >/dev/null 2>&1 && echo PDF_DOCKER_UP_OK || echo PDF_DOCKER_UP_MISSING`,
  `else`,
  `  echo DOCKER_MISSING`,
  `  fail=1`,
  `fi`,
  `pi --version >/dev/null 2>&1 && echo "PI_OK $(pi --version 2>&1 | head -1)" || { echo PI_MISSING; fail=1; }`,
  // MCP is the fleet floor (pi >= 1.3): a base without built-in MCP cannot run
  // the factory's primary catalog/discovery path.
  `pi mcp --help >/dev/null 2>&1 && echo MCP_OK || { echo MCP_MISSING; fail=1; }`,
  `penthera --version >/dev/null 2>&1 && echo "PENTHERA_OK $(penthera --version 2>&1 | head -1)" || { echo PENTHERA_MISSING; fail=1; }`,
  `[ "$fail" -eq 0 ] || { echo "DEV_TOOLS_FAILED: a required tool did not install (see the *_MISSING markers above)"; exit 32; }`,
  `echo DEV_TOOLS_OK`,
].join("\n");

/**
 * The one script every lane runs. Installs the dev tools, then the browser
 * toolchain (Chromium + e2e + agent-browser, exit 31 when the box cannot
 * carry a browser), then checks every tool by name. Kept in one place so
 * instabox, boxd, daytona and e2b bases install THE SAME THING.
 */
export function baseBakeScript(): string {
  return DEV_TOOLS_INSTALL + "\n\n" + browserBakeScript() + "\n\n" + DEV_TOOLS_SMOKE;
}

/** Turn the in-box smoke output into the `contents` line the operator reads. */
export function summarizeBase(seed: BaseSeed, raw: string): string {
  const grab = (name: string) => {
    // machine exec output starts each marker line; E2B build logs prefix
    // theirs, so do not anchor to the line start
    const m = raw.match(new RegExp(`${name}_OK ([^\\n]+)`));
    return m?.[1]?.trim();
  };
  return [
    seed.label,
    grab("NODE") && `node ${grab("NODE")}`,
    grab("PYTHON") && grab("PYTHON"),
    grab("GO"),
    grab("GIT"),
    grab("GH"),
    grab("BUN") && `bun ${grab("BUN")}`,
    grab("DOCKER") && grab("DOCKER"),
    grab("COMPOSE") && `compose ${grab("COMPOSE")}`,
    raw.includes("DOCKER_NO_DAEMON") && "docker installed (daemon not running in the bake box)",
    grab("PI") && grab("PI"),
    grab("PENTHERA") && grab("PENTHERA"),
    "e2e toolchain + Chromium at /opt/pdf-e2e",
  ]
    .filter(Boolean)
    .join("; ");
}

export interface RepoBakeNames {
  /** alias or literal to boot from; null = the platform's first-bake seed */
  from: string | null;
  /** physical snapshot/template name to save and to write into the config */
  name: string;
  /** name differs from the configured snapshot → write it back */
  switchConfig: boolean;
}

/**
 * How a per-repo bake relates to the configured snapshot:
 *
 *   "shared-base" (an alias) → boot from that base, save `<slug>-base`, and
 *                              switch the repo to its own literal snapshot.
 *                              The fleet base keeps serving every other repo;
 *   "" (empty)               → boot the platform's first-bake seed, save
 *                              `<slug>-base` (the pre-shared-base flow);
 *   a literal                → enrich that repo-owned snapshot in place.
 *
 * The old behavior refused any alias outright, which meant a per-repo bake
 * could only start from a bare platform seed — losing pi, go, gh and the e2e
 * toolchain the shared base carries. A repo bake now layers on the base.
 *
 * The output name is guarded: an alias key, a physical snapshot owned by a
 * shared alias, or the reserved shared token is refused, so a per-repo bake
 * can never overwrite the fleet base.
 */
export function resolveRepoBakeNames(
  stateDir: string,
  slug: string,
  platform: MachineMode,
  current: string | undefined,
  opts: { from?: string; name?: string; defaultLiteral?: string } = {}
): RepoBakeNames {
  const bases = readBases(stateDir);
  const cur = (current ?? "").trim();
  const curIsDefault = !!opts.defaultLiteral && cur === opts.defaultLiteral;
  const isAlias = !!bases[cur];
  // the remote job passes these through to foreman's argv — reject a value
  // that would be read as another flag or a shell metacharacter
  const safeRef = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,120}$/;
  if (opts.name && !safeRef.test(opts.name))
    throw new Error(`output snapshot name "${opts.name}" is invalid — it must start with a letter/digit and contain no whitespace or shell metacharacters`);
  if (opts.from && !safeRef.test(opts.from))
    throw new Error(`base reference "${opts.from}" is invalid — it must start with a letter/digit and contain no whitespace or shell metacharacters`);
  if (cur === SHARED_BASE_ALIAS && !isAlias)
    throw new Error(
      platform === "instavm"
        ? `"${cur}" is not mapped and InstaVM has no shared base — clear env.instavm.snapshot to bake a per-repo snapshot, or use a literal name`
        : `"${cur}" is not mapped for ${platform} — bake the platform base first: foreman base bake --platform ${platform} --name <versioned-name>`
    );
  const from = opts.from?.trim() || cur || null;
  const name = opts.name?.trim() || (isAlias || !cur || curIsDefault ? `${sanitizeMachinePart(slug)}-base` : cur);
  if (name === SHARED_BASE_ALIAS || bases[name])
    throw new Error(`"${name}" is a base alias — a per-repo bake must save a literal snapshot name`);
  if (opts.defaultLiteral && name === opts.defaultLiteral)
    throw new Error(`"${name}" is the platform's shared default base — a per-repo bake must save its own literal name`);
  for (const [alias, e] of Object.entries(bases)) {
    const physical = e.platforms?.[platform]?.snapshot ?? e.snapshot;
    if (physical && physical === name)
      throw new Error(
        `"${name}" is the physical snapshot of base alias "${alias}" — refusing to overwrite a shared base; pick a per-repo literal name`
      );
  }
  return { from, name, switchConfig: name !== cur };
}

export interface BaseBakeResult {
  platform: BasePlatform;
  alias: string;
  snapshot: string;
  snapshotId?: string;
  seed: string;
  contents: string;
  sizeBytes?: number;
}

export interface BaseBakeOpts {
  /** versioned physical snapshot name, e.g. factory-dev-daytona-r1 */
  name: string;
  /** alias the repos point at; default shared-base */
  alias?: string;
  /** override the seed value from BASE_SEEDS */
  seed?: string;
  seedKind?: BaseSeedKind;
  onLog?: (line: string) => void;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const ALIAS_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

export function assertBaseName(name: string) {
  if (!NAME_RE.test(name))
    throw new Error(`base snapshot name "${name}" is invalid — use lowercase letters, digits and hyphens (versioned, e.g. factory-dev-daytona-r1)`);
}

export function assertBaseAlias(alias: string) {
  if (!ALIAS_RE.test(alias))
    throw new Error(`base alias "${alias}" is invalid — use lowercase letters, digits and hyphens (e.g. shared-base)`);
}

/** Refuse to overwrite an alias token as a physical name: the alias is the
 *  rollout handle and a snapshot named like one would shadow it everywhere. */
export function assertNotAlias(stateDir: string, name: string, alias = SHARED_BASE_ALIAS) {
  if (name === SHARED_BASE_ALIAS || name === alias)
    throw new Error(`"${name}" is a base alias, not a snapshot name — pick a versioned literal name (e.g. factory-dev-daytona-r1)`);
  if (readBases(stateDir)[name])
    throw new Error(`"${name}" is an existing base alias, not a snapshot name — pick a versioned literal name and flip the alias after the bake`);
}

export function seedFor(platform: BasePlatform, opts: BaseBakeOpts): BaseSeed {
  const base = BASE_SEEDS[platform];
  const value = opts.seed ?? base.value;
  const kind = opts.seedKind ?? base.kind;
  const allowed: Record<BasePlatform, BaseSeedKind[]> = {
    instabox: ["template", "snapshot"],
    boxd: ["image", "snapshot"],
    daytona: ["snapshot", "image"],
    e2b: ["template", "image"],
    "docker-cloud": ["kit"],
  };
  if (!allowed[platform].includes(kind))
    throw new Error(`base bake ${platform} cannot seed from a ${kind} — supported: ${allowed[platform].join(" | ")}`);
  if (kind === "snapshot" && !value) throw new Error(`--seed-kind snapshot needs a snapshot name`);
  if (value && (value.startsWith("-") || /\s/.test(value)))
    throw new Error(`seed "${value}" is invalid — it must not start with "-" or contain whitespace`);
  return { kind, value, label: value ? `${kind} ${value}` : base.label };
}

/**
 * Bake one platform's shared dev base and record it under the alias. The
 * platform-specific lifecycle (create, wait, exec, capture, delete) follows
 * the same rules as the per-repo bakes in ops.ts: a fresh machine, a capture
 * under a NEW versioned name (never an alias, never a running lap's base),
 * and no machine left behind.
 */
export async function opsBaseBake(stateDir: string, platform: string, opts: BaseBakeOpts): Promise<BaseBakeResult> {
  if (!isBasePlatform(platform))
    throw new Error(
      `base bake supports ${BASE_PLATFORMS.join(" | ")} (got "${platform}"). ` +
        `InstaVM is excluded: its snapshot build disk is capped at 3 GiB and cannot carry a dev base.`
    );
  const p = platform;
  assertBaseName(opts.name);
  const alias = opts.alias ?? SHARED_BASE_ALIAS;
  assertBaseAlias(alias);
  assertNotAlias(stateDir, opts.name, alias);
  const seed = seedFor(p, opts);
  const script = baseBakeScript();
  const log = (line: string) => {
    opts.onLog?.(line);
    receipt(stateDir, `base bake ${p}: ${line}`, undefined);
  };
  log(`baking ${opts.name} from ${seed.label} (alias ${alias})`);

  let result: BaseBakeResult;
  try {
    if (p === "instabox") result = await bakeInstaboxBase(stateDir, opts.name, seed, alias, script, log);
    else if (p === "boxd") result = await bakeBoxdBase(stateDir, opts.name, seed, alias, script, log);
    else if (p === "daytona") result = await bakeDaytonaBase(stateDir, opts.name, seed, alias, script, log);
    else if (p === "docker-cloud") result = await bakeDockerCloudBase(stateDir, opts.name, seed, alias, script, log);
    else result = await bakeE2bBase(stateDir, opts.name, seed, alias, script, log);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    receipt(stateDir, `base bake ${p}: FAILED — ${msg.slice(0, 400)}`, undefined);
    throw e;
  }
  receipt(stateDir, `base bake ${p}: ${result.snapshot} ready — alias ${alias} now resolves ${p} → ${result.snapshot}`, undefined);
  return result;
}

async function bakeInstaboxBase(
  stateDir: string,
  name: string,
  seed: BaseSeed,
  alias: string,
  script: string,
  log: (m: string) => void
): Promise<BaseBakeResult> {
  const ib = InstaBox.fromEnv({
    api_base: process.env.PDF_INSTABOX_API_BASE ?? "https://api.instabox.sh",
    api_key_env: "INSTABOX_API_KEY",
  });
  const snaps = await ib.listSnapshots();
  if (snaps.some((s) => s.name === name))
    throw new Error(`instabox snapshot "${name}" already exists — bake a new versioned name (e.g. ...-r2) and flip the alias`);
  const baseSnap = seed.kind === "snapshot" ? snaps.find((s) => s.name === seed.value) : undefined;
  if (seed.kind === "snapshot" && !baseSnap) throw new Error(`instabox seed snapshot "${seed.value}" not found`);
  const machineName = `pdf-base-${sanitizeMachinePart(name)}`;
  const existing = await ib.machineByName(machineName);
  if (existing) await ib.deleteMachine(machineName);
  const op = await ib.createMachine({
    name: machineName,
    templateId: seed.kind === "template" ? seed.value : undefined,
    snapshotId: baseSnap?.id,
    metadata: { factory: "1", base: name },
  });
  await ib.waitOperation(op.id);
  const machine = await ib.machineByName(machineName);
  if (!machine) throw new Error(`base bake machine ${machineName} vanished after creation`);
  try {
    const token = await ib.createSshToken(machine.id, { name: "base-bake", ttlSeconds: 8 * 3600 });
    const res = await machineBash({ host: token.host, port: token.port, user: token.token }, script, { timeoutMs: 150 * 60_000 });
    if (res.code !== 0)
      throw new Error(`base toolchain failed in the instabox machine (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 600)}`);
    log("toolchain smokes passed — saving snapshot");
    let snap;
    try {
      snap = await ib.saveSnapshot(machine.id, name, { description: `pi-dark-factory shared dev base (${seed.label})` });
    } catch (e) {
      if (e instanceof InstaBoxError && e.status === 409)
        throw new Error(`instabox snapshot "${name}" appeared while the bake ran (another bake?) — pick a new versioned name`);
      throw e;
    }
    const contents = summarizeBase(seed, res.stdout);
    setBasePlatform(stateDir, alias, "instabox", {
      snapshot: name,
      bakedAt: new Date().toISOString(),
      template: seed.label,
      contents,
    });
    return { platform: "instabox", alias, snapshot: name, snapshotId: snap.id, seed: seed.label, contents, sizeBytes: snap.rootSizeBytes };
  } finally {
    await ib.deleteMachine(machineName).catch(() => {});
  }
}

async function bakeBoxdBase(
  stateDir: string,
  name: string,
  seed: BaseSeed,
  alias: string,
  script: string,
  log: (m: string) => void
): Promise<BaseBakeResult> {
  const client = boxdClientFromEnv();
  const existing = await (client.snapshots as any).get(name).catch(() => null);
  if (existing?.name === name)
    throw new Error(`boxd snapshot "${name}" already exists — boxd re-saves version latest-only; pick a new versioned name and flip the alias`);
  const machineName = `pdf-base-${sanitizeMachinePart(name)}`;
  const stale = await (client.machines as any)
    .list({ region: "all" })
    .then((l: any) => ((l.machines ?? l) as any[]).find((m: any) => m.name === machineName) ?? null)
    .catch(() => null);
  if (stale) await (client.machines as any).delete(stale.id).catch(() => {});
  const params: any = { name: machineName, labels: { factory: "1", base: name } };
  if (seed.kind === "snapshot") params.fromSnapshot = seed.value;
  else if (seed.kind === "image" && seed.value) params.image = seed.value;
  // kind image + empty value = the boxd default Ubuntu image
  const machine = await (client.machines as any).create(params);
  try {
    await raceDeadline((client.machines as any).waitUntilReady(machine.id, { timeoutMs: 120_000 }), 150_000);
    const res = await boxdBash(client, machine.id, script, { timeoutMs: 150 * 60_000 });
    if (res.code !== 0)
      throw new Error(`base toolchain failed in the boxd machine (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 600)}`);
    log("toolchain smokes passed — capturing snapshot");
    await raceDeadline((client.snapshots as any).create(machine.id, name), 120_000);
    let snap: any = null;
    const deadline = Date.now() + Number(process.env.PDF_BOXD_SNAPSHOT_TIMEOUT_MS ?? 30 * 60_000);
    for (;;) {
      snap = await raceDeadline((client.snapshots as any).get(name), 30_000);
      if (snap?.status === "failed") throw new Error(`boxd snapshot ${name} failed platform-side`);
      if (snap?.status === "ready" && snap?.version != null) break;
      if (Date.now() > deadline) throw new Error(`boxd snapshot ${name} still pending after the deadline`);
      await new Promise((r) => setTimeout(r, Number(process.env.PDF_BOXD_SNAPSHOT_POLL_MS ?? 10_000)));
    }
    const contents = summarizeBase(seed, res.stdout);
    setBasePlatform(stateDir, alias, "boxd", {
      snapshot: name,
      bakedAt: new Date().toISOString(),
      template: seed.label,
      contents,
    });
    return { platform: "boxd", alias, snapshot: name, snapshotId: snap.id, seed: seed.label, contents, sizeBytes: snap.sizeBytes };
  } finally {
    await (client.machines as any).delete(machine.id).catch(() => {});
  }
}

async function bakeDaytonaBase(
  stateDir: string,
  name: string,
  seed: BaseSeed,
  alias: string,
  script: string,
  log: (m: string) => void
): Promise<BaseBakeResult> {
  const client = daytonaClientFromEnv();
  const page = await client.snapshot.list({ limit: 100 }).catch(() => ({ items: [] as any[] }));
  if ((page.items ?? []).some((s: any) => s.name === name))
    throw new Error(`daytona snapshot "${name}" already exists — bake a new versioned name and flip the alias`);
  const machineName = `pdf-base-${sanitizeMachinePart(name)}`;
  const stale = await client.get(machineName).catch(() => null);
  if (stale) await client.delete(stale).catch(() => {});
  const spec: any = {
    name: machineName,
    labels: { factory: "1", base: name },
    autoStopInterval: 0,
    ttlMinutes: Math.max(60, Math.floor(Number(process.env.PDF_DAYTONA_TTL_MINUTES ?? 180))),
  };
  if (seed.kind === "snapshot") spec.snapshot = seed.value;
  else if (seed.kind === "image" && seed.value) {
    spec.image = seed.value;
    // image-based Daytona sandboxes are privileged (a Docker daemon can run
    // inside; a snapshot-based one is an unprivileged container), but the
    // platform default is small. The dev toolchain + Chromium + Docker need
    // room; a snapshot seed already carries its resources.
    spec.resources = { cpu: 2, memory: 4, disk: 10 };
  }
  // an explicit image seed with no value means the provider's default dev
  // snapshot, not a registry image named "daytona-medium"
  else spec.snapshot = "daytona-medium";
  const sandbox = await client.create(spec, { timeout: 900 });
  try {
    const res = await daytonaBash(sandbox, script, { timeoutMs: 150 * 60_000 });
    if (res.code !== 0)
      throw new Error(`base toolchain failed in the daytona sandbox (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 600)}`);
    log("toolchain smokes passed — stopping the sandbox and capturing the snapshot");
    // container snapshots require a stopped sandbox
    await client.stop(sandbox);
    await sandbox.createSnapshot(name, 1800);
    const snap: any = await client.snapshot.get(name).catch(() => null);
    const contents = summarizeBase(seed, res.stdout);
    setBasePlatform(stateDir, alias, "daytona", {
      snapshot: name,
      bakedAt: new Date().toISOString(),
      template: seed.label,
      contents,
    });
    return {
      platform: "daytona",
      alias,
      snapshot: name,
      snapshotId: snap?.id,
      seed: seed.label,
      contents,
      sizeBytes: typeof snap?.size === "number" ? snap.size : undefined,
    };
  } finally {
    await client.delete(sandbox).catch(() => {});
  }
}

async function bakeE2bBase(
  stateDir: string,
  name: string,
  seed: BaseSeed,
  alias: string,
  script: string,
  log: (m: string) => void
): Promise<BaseBakeResult> {
  const Template = E2bTemplate;
  // `base` is E2B's default template; fromBaseImage() is the documented way
  // to extend it (fromTemplate is for a project/org template name)
  let t =
    seed.kind === "image"
      ? seed.value
        ? Template().fromImage(seed.value)
        : Template().fromBaseImage()
      : seed.value === "base"
        ? Template().fromBaseImage()
        : Template().fromTemplate(seed.value);
  // system installs (apt, /usr/local) run as root; the default user keeps its
  // own HOME untouched
  t = t.runCmd(script, { user: "root" });
  // the build log carries the in-box smoke markers; keep the tail for the
  // contents line and for the error when the build dies. The E2B builder
  // echoes RUN lines into its logs, so redact the factory's token like
  // ops.ts's per-repo bake does.
  const ghToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const redact = (line: string) => (ghToken ? line.split(ghToken).join("***GH_TOKEN***") : line);
  let buildLog = "";
  let info: any;
  try {
    info = await Template.build(t, name, {
      cpuCount: 2,
      memoryMB: 4096,
      onBuildLogs: (chunk: any) => {
        const line = redact(String(chunk).trimEnd());
        buildLog = (buildLog + "\n" + line).slice(-80_000);
        log(line.slice(0, 200));
      },
    });
  } catch (e) {
    throw new Error(`e2b template build failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 400)} — log tail: ${buildLog.slice(-800)}`);
  }
  // the template name is the physical id
  const contents = summarizeBase(seed, buildLog);
  setBasePlatform(stateDir, alias, "e2b", {
    snapshot: name,
    bakedAt: new Date().toISOString(),
    template: seed.label,
    contents,
  });
  return { platform: "e2b", alias, snapshot: name, snapshotId: String(info.templateId ?? name), seed: seed.label, contents };
}

/**
 * docker-cloud base bake: launch the bundled `shell` kit (Ubuntu with
 * node/python/go/git/docker CLI), run the same baseBakeScript every other
 * lane runs, snapshot the filesystem, delete the bake sandbox. No local KVM,
 * Docker build, or disk is involved — the cloud does the work and stores the
 * multi-GB snapshot; every lap restores it.
 */
async function bakeDockerCloudBase(
  stateDir: string,
  name: string,
  seed: BaseSeed,
  alias: string,
  script: string,
  log: (m: string) => void
): Promise<BaseBakeResult> {
  if (seed.kind !== "kit") throw new Error(`docker-cloud base bake needs a kit seed (got ${seed.kind})`);
  const client = dockerCloudFromEnv();
  // cloud sandbox names stay reserved for a while after deletion; a retry
  // with the same display name gets alreadyExists even though the old one is
  // gone. The snapshot keeps the versioned name; only the sandbox is unique.
  const sandboxName = `pdf-base-bake-${sanitizeMachinePart(name).slice(0, 40)}-${Date.now().toString(36).slice(-5)}`;
  let sandbox: any;
  try {
    // clear a bake sandbox a crashed earlier run left behind; the name is
    // account-unique and the restore/create below would conflict
    try {
      const stale = await client.getSandbox(sandboxName);
      await stale.delete({ force: true }, { timeoutMs: 60_000 }).catch(() => {});
      if (stale.waitUntilDeleted) await stale.waitUntilDeleted({ timeoutMs: 60_000 }).catch(() => {});
    } catch {}
    log(`launching Docker Cloud shell kit as ${sandboxName}`);
    sandbox = await client.launchKit(
      seed.value || "shell",
      withNetworkPolicies(
        {
          displayName: sandboxName,
          resources: "small",
          lifecycle: { timeoutMs: 120 * 60_000, onTimeout: "delete" },
          labels: { factory: "1", base: name },
        },
        dockerCloudNetworkPolicies(),
        "network"
      ),
      { timeoutMs: 300_000, idempotencyKey: `base-bake-${name}-${Date.now()}` }
    );
    await sandbox.waitUntilRunning({ timeoutMs: 300_000 });
    log(`shell kit ready — running the toolchain bake (this can take 15-30 min)`);
    // root guarantees the system installs (/usr/local, /opt/pdf-e2e) succeed
    // even where the shell kit's agent has no passwordless sudo; the stage
    // user later reaches the same binaries through /usr/local/bin
    const res = await dockerCloudBash(sandbox, script, { timeoutMs: 45 * 60_000, user: "root" });
    if (res.code !== 0 || !res.stdout.includes("DEV_TOOLS_OK"))
      throw new Error(
        `base toolchain failed in the Docker Cloud sandbox (exit ${res.code}): ${(res.stderr + "\n" + res.stdout).trim().slice(-2000)}`
      );
    log("toolchain smokes passed — capturing a cloud snapshot");
    const snap = await sandbox.snapshot(
      { displayName: name, description: `pi-dark-factory shared dev base (${seed.label})`, captureMode: "disk" },
      { timeoutMs: 300_000, idempotencyKey: `base-snapshot-${name}-${Date.now()}` }
    );
    await snap.waitUntilReady({ timeoutMs: 60 * 60_000 });
    const contents = summarizeBase(seed, res.stdout);
    const size = Number(snap.totalSizeBytes ?? 0);
    setBasePlatform(stateDir, alias, "docker-cloud", {
      snapshot: snap.name,
      bakedAt: new Date().toISOString(),
      template: seed.label,
      contents,
    });
    return {
      platform: "docker-cloud",
      alias,
      snapshot: snap.name,
      snapshotId: snap.name,
      seed: seed.label,
      contents,
      sizeBytes: Number.isFinite(size) && size > 0 ? size : undefined,
    };
  } finally {
    try {
      if (sandbox) {
        // the snapshot changed the resource version; refresh before deleting
        if (sandbox.refresh) sandbox = await sandbox.refresh().catch(() => sandbox);
        const deleted = await sandbox.delete({ force: true }, { timeoutMs: 60_000 }).catch(() => null);
        if ((deleted ?? sandbox).waitUntilDeleted) await (deleted ?? sandbox).waitUntilDeleted({ timeoutMs: 60_000 }).catch(() => {});
        log("bake sandbox deleted");
      }
    } catch {}
    await client.close().catch(() => {});
  }
}

/** Read-only view for `foreman base list` / operator triage. */
export function opsBaseList(stateDir: string): {
  alias: string;
  snapshot?: string;
  bakedAt?: string;
  contents?: string;
  platforms: { platform: string; snapshot: string; bakedAt?: string; contents?: string }[];
}[] {
  return Object.entries(readBases(stateDir)).map(([alias, e]) => ({
    alias,
    snapshot: e.snapshot || undefined,
    bakedAt: e.bakedAt,
    contents: e.contents,
    platforms: (e.platforms
      ? MACHINE_MODES.filter((p) => !!e.platforms![p]?.snapshot).map((p) => ({
          platform: p,
          snapshot: e.platforms![p]!.snapshot,
          bakedAt: e.platforms![p]!.bakedAt,
          contents: e.platforms![p]!.contents,
        }))
      : []),
  }));
}
