/**
 * The browser toolchain (docs/acceptance.md) — what browser e2e needs on
 * every lane: Chromium + node 22+ + the `e2e` framework + the agent-browser
 * CLI. One canonical script per lane, kept here so the host verb and the
 * five machine bakes install THE SAME THING (a box whose Chromium cannot
 * launch fails its bake loudly, never silently mid-acceptance).
 *
 * Egress caveat: apt/browser-CDN downloads are unrestricted on instabox and
 * boxd, but Daytona Tier 1/2 and InstaVM Free egress run allowlists (package
 * managers + AI APIs) — the in-box smoke at the end of the bake is exactly
 * the check that tells you whether a platform can carry the toolchain. A
 * platform that fails it stays on curl/shell scenarios for repos on that
 * mode; host/compose repos are unaffected.
 */

import { pentheraSpec } from "./security";

/** In-box toolchain location (bake target; the suite runner symlinks its
 *  node_modules into the suite dir and points PLAYWRIGHT_BROWSERS_PATH at
 *  the browsers beside it). Mirrored by stages/acceptance.boxToolchainDir. */
export const BOX_TOOLCHAIN_DIR = "/opt/pdf-e2e";

const TOOLCHAIN_INSTALL = [
  `set -eu`,
  // apt on a fresh cloud sandbox can meet the image's own apt-daily lock;
  // wait for the lock and retry instead of failing the whole toolchain
  `APT="sudo -n env DEBIAN_FRONTEND=noninteractive"`,
  `apt_wait() { for i in 1 2 3 4 5 6; do $APT apt-get -o Acquire::LockTimeout=120 -o DPkg::Lock::Timeout=120 "$@" && return 0; sleep 10; done; return 1; }`,
  `apt_wait update || true`,
  // /opt is root-owned and the bake ssh user is non-root on instabox/boxd
  // (the lap clone block sudo-prepares /data for the same reason): create
  // the dirs with sudo and hand them to the invoking user so the installs
  // below stay unprivileged; root lanes (and no-sudo boxes) fall through to
  // plain mkdir
  `(sudo -n mkdir -p ${BOX_TOOLCHAIN_DIR} ${BOX_TOOLCHAIN_DIR}-browsers && sudo -n chown "$(id -u):$(id -g)" ${BOX_TOOLCHAIN_DIR} ${BOX_TOOLCHAIN_DIR}-browsers) || mkdir -p ${BOX_TOOLCHAIN_DIR} ${BOX_TOOLCHAIN_DIR}-browsers`,
  // a half-prepared dir (sudo mkdir ok, chown refused) would EACCES three
  // steps later inside npm — name the real cause here instead
  `[ -w ${BOX_TOOLCHAIN_DIR} ] || { echo "BROWSER_BAKE_FAILED: ${BOX_TOOLCHAIN_DIR} is not writable by $(id -u) after mkdir/chown (sudo refused?)"; exit 31; }`,
  // node 22+: the boxd base ships bun only, instavm's is bare ubuntu —
  // install node where it is missing (idempotent everywhere else)
  `if ! command -v node >/dev/null 2>&1; then`,
  `  (curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -n env DEBIAN_FRONTEND=noninteractive bash - && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs) \\`,
  `    || (sudo -n env DEBIAN_FRONTEND=noninteractive apt-get update && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs npm)`,
  `fi`,
  // chromium + its headless deps — system packages beat the Playwright
  // download where the CDN is blocked; Playwright drives a system chrome
  // just as well, so the smoke accepts either route
  // Ubuntu 24.04 renamed libasound2 -> libasound2t64; install the full
  // Playwright Chromium dependency set (the shell kit lacks libglib et al),
  // separately from the distro chromium package (noble's chromium is a snap
  // transitional package that cannot install in a container).
  `DEPS="fonts-liberation libnss3 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2"`,
  // the deps are unconditional: Playwright's Chromium needs them even when a
  // distro chromium already exists; the distro package itself is optional
  `apt_wait install -y $DEPS libasound2t64 || apt_wait install -y $DEPS libasound2 || true`,
  `(command -v chromium >/dev/null 2>&1) || apt_wait install -y chromium chromium-driver || true`,
  // the e2e toolchain: one shared project whose node_modules the suites
  // symlink (ESM import specifiers ignore NODE_PATH)
  `cd ${BOX_TOOLCHAIN_DIR}`,
  `[ -f package.json ] || echo '{"name":"pdf-e2e-toolchain","private":true,"type":"module"}' > package.json`,
  `npm install --no-audit --no-fund --silent e2e @e2e-dev/web playwright-core || npm install --no-audit --no-fund e2e @e2e-dev/web playwright-core`,
  `agent-browser --version >/dev/null 2>&1 || npm install --no-audit --no-fund --silent -g agent-browser || sudo -n env NPM_CONFIG_PREFIX=/usr/local npm install --no-audit --no-fund --silent -g agent-browser || true`,
  `agent-browser install >/dev/null 2>&1 || true`,
  // the browsers MUST land where the runner looks: ${BOX_TOOLCHAIN_DIR}-browsers
  // (a bare install defaults to ~/.cache and the gate finds nothing)
  `PLAYWRIGHT_BROWSERS_PATH=${BOX_TOOLCHAIN_DIR}-browsers node ${BOX_TOOLCHAIN_DIR}/node_modules/playwright-core/cli.js install chromium 2>&1 | tail -1 || true`,
].join("\n");

const TOOLCHAIN_SMOKE = [
  `set -eu`,
  `cd ${BOX_TOOLCHAIN_DIR}`,
  `node -e "console.log('NODE_OK', process.version)"`,
  // the bake fails loudly (exit 31) when no browser route works: a snapshot
  // without a launchable Chromium would fail every future acceptance run at
  // walk time, long after the operator believed the bake done
  `CHROME_BIN=$(command -v chromium || command -v chromium-browser || true)`,
  `SMOKE_OUT=/tmp/pdf-browser-smoke.out`,
  `: > "$SMOKE_OUT"`,
  `if [ -n "$CHROME_BIN" ]; then`,
  `  $CHROME_BIN --headless --no-sandbox --disable-gpu --dump-dom about:blank >/dev/null 2>&1 && echo CHROME_OK system >> "$SMOKE_OUT" || true`,
  `fi`,
  `if ! grep -q CHROME_OK "$SMOKE_OUT"; then`,
  `  PLAYWRIGHT_BROWSERS_PATH=${BOX_TOOLCHAIN_DIR}-browsers node -e "const { chromium } = require('playwright-core'); (async () => { const b = await chromium.launch({ headless: true, args: ['--no-sandbox'] }); await b.close(); console.log('CHROME_OK playwright'); })().catch((e) => { console.error('NO_BROWSER: ' + (e.message || e)); process.exit(31); })" >> "$SMOKE_OUT" 2>&1 || true`,
  `fi`,
  `cat "$SMOKE_OUT"`,
  `grep -q CHROME_OK "$SMOKE_OUT" || { echo "BROWSER_SMOKE_FAILED: no launchable Chromium in the box (egress or deps)"; exit 31; }`,
  `npx --no-install e2e --version`,
  `echo TOOLCHAIN_OK`,
].join("\n");

/** The script appended to every platform bake when the repo turns browser
 *  acceptance on: install, then smoke. A non-zero smoke exits the bake. */
export function browserBakeScript(): string {
  return TOOLCHAIN_INSTALL + "\n\n" + TOOLCHAIN_SMOKE;
}

/** The host-side install/verify script for `foreman host-tools` (host and
 *  compose repos run their browsers HERE). Exits non-zero when the toolchain
 *  cannot run; a missing penthera only warns (scans fail visibly later). */
export function hostToolsScript(): string {
  const TC = '"$HOME/.pdf/e2e-toolchain"';
  return [
    `set -eu`,
    `TC=${TC}`,
    `mkdir -p "$TC" "$TC-browsers"`,
    `if ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1; then`,
    `  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get update || true`,
    `  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y fonts-liberation libnss3 libatk-bridge2.0-0 libdrm2 libxkbcommon0 libgbm1 libasound2t64 || sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y fonts-liberation libnss3 libatk-bridge2.0-0 libdrm2 libxkbcommon0 libgbm1 libasound2 || true`,
    `  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y chromium chromium-driver || echo "HOSTTOOLS: system chromium not installed (the playwright download will be used)"`,
    `fi`,
    `cd "$TC"`,
    `[ -f package.json ] || echo '{"name":"pdf-e2e-toolchain","private":true,"type":"module"}' > package.json`,
    `npm install --no-audit --no-fund --silent e2e @e2e-dev/web playwright-core || npm install --no-audit --no-fund e2e @e2e-dev/web playwright-core`,
    // the browsers MUST land where the runner looks: $TC-browsers — and skip
    // the download when a previous run (or the Docker bake) already filled it
    `if ls "$TC-browsers" 2>/dev/null | grep -q "^chromium-"; then echo "HOSTTOOLS: chromium already in $TC-browsers (skipping the download)"; else PLAYWRIGHT_BROWSERS_PATH="$TC-browsers" node "$TC/node_modules/playwright-core/cli.js" install chromium 2>&1 | tail -1 || true; fi`,
    `agent-browser --version >/dev/null 2>&1 || npm install --no-audit --no-fund --silent -g agent-browser || true`,
    `agent-browser install >/dev/null 2>&1 || true`,
    `SMOKE_OUT=/tmp/pdf-hosttools-smoke.out`,
    `: > "$SMOKE_OUT"`,
    `CHROME_BIN=$(command -v chromium || command -v chromium-browser || true)`,
    `if [ -n "$CHROME_BIN" ]; then`,
    `  $CHROME_BIN --headless --no-sandbox --disable-gpu --dump-dom about:blank >/dev/null 2>&1 && echo CHROME_OK system >> "$SMOKE_OUT" || true`,
    `fi`,
    `if ! grep -q CHROME_OK "$SMOKE_OUT"; then`,
    `  PLAYWRIGHT_BROWSERS_PATH="$TC-browsers" node -e "const { chromium } = require('playwright-core'); (async () => { const b = await chromium.launch({ headless: true, args: ['--no-sandbox'] }); await b.close(); console.log('CHROME_OK playwright'); })().catch((e) => { console.error('NO_BROWSER: ' + (e.message || e)); process.exit(31); })" >> "$SMOKE_OUT" 2>&1 || true`,
    `fi`,
    `cat "$SMOKE_OUT"`,
    `grep -q CHROME_OK "$SMOKE_OUT" || { echo "HOSTTOOLS_FAILED: no launchable Chromium on the host"; exit 31; }`,
    `npx --no-install e2e --version`,
    `npx -y ${pentheraSpec()} --version 2>/dev/null || echo "HOSTTOOLS: penthera not reachable (security scans will fail until it is)"`,
    `echo HOSTTOOLS_OK`,
  ].join("\n");
}
