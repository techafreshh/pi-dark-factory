import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e: any) {
    if (e.code === "ESRCH") return false;
    // EPERM: alive under another user
  }
  return true;
}

function looksLikeFactory(pid: number): boolean {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    if (/foreman|pi-dark-factory|factoryd/.test(cmdline)) return true;
  } catch {
    // no /proc (non-Linux dev box) — trust liveness alone
    return true;
  }
  // the daemon runs slug ticks in-process: its cmdline can be a bare
  // "bun src/factoryd.ts" with the repo only as its CWD — and a lock it
  // holds was once stolen as "dead" because the name check missed it,
  // double-working two repos for a full afternoon (2026-10-24). CWD is the
  // second witness.
  try {
    const cwd = realpathSync(`/proc/${pid}/cwd`);
    return /pi-dark-factory/.test(cwd);
  } catch {
    return false;
  }
}

function lockAcquire(path: string): boolean {
  if (existsSync(path)) {
    const pid = parseInt(readFileSync(path, "utf8").trim(), 10);
    if (Number.isFinite(pid) && isAlive(pid) && looksLikeFactory(pid)) return false;
  }
  writeFileSync(path, `${process.pid}\n`);
  return true;
}

function lockRelease(path: string) {
  try {
    if (readFileSync(path, "utf8").trim() === String(process.pid)) rmSync(path);
  } catch {
    // absent or raced — nothing to release
  }
}

/** live AND a factory process — the liveness rule every pidfile uses, for
 *  callers holding a pid of their own (slot-lease holders, src/allocator.ts) */
export function pidAlive(pid: number): boolean {
  return Number.isFinite(pid) && pid > 0 && isAlive(pid) && looksLikeFactory(pid);
}

/**
 * Scheduler mutual exclusion via pidfile + liveness: only ONE full tick may
 * run at a time (repo-scoped ticks take only their repo's lock below).
 * systemd never overlaps the service with itself; this only guards a manual
 * `foreman tick` against the scheduled one. A dead holder's lock is
 * reclaimed, so a crashed tick can never wedge the timer forever.
 */
export function acquireTickLock(stateDir: string): boolean {
  return lockAcquire(join(stateDir, "tick.lock"));
}

export function releaseTickLock(stateDir: string) {
  lockRelease(join(stateDir, "tick.lock"));
}

/** A long verb refused because a live tick holds the repo lock. factoryd
 *  maps this to 409 (a conflict with running work, never a server fault) —
 *  the agent should wait for the tick to settle, not report a 500. */
export class RepoBusyError extends Error {}

const repoLockName = (slug: string) => `tick-${slug.replace(/[^a-z0-9-]+/g, "-")}.lock`;

/**
 * Per-repo mutual exclusion: a slug-scoped tick holds only its repo's lock,
 * so one repo's blocked-issue churn (revive rounds + their 10-min in-tick
 * cooldowns) can no longer starve manual ticks for an unrelated repo —
 * observed 2026-10-24: todos-api held the global pidfile ~1h, silently
 * skipping seven laptop ticks for tic-tac-toe. Full ticks take the global
 * lock and additionally skip any repo whose per-repo lock is held.
 */
export function acquireRepoLock(stateDir: string, slug: string): boolean {
  return lockAcquire(join(stateDir, repoLockName(slug)));
}

export function releaseRepoLock(stateDir: string, slug: string) {
  lockRelease(join(stateDir, repoLockName(slug)));
}

const bakeLockName = (key: string) => `bake-${key.replace(/[^a-z0-9-]+/g, "-")}.lock`;

/** One bake per key (a base platform or a repo slug). The child process that
 *  does the bake owns the lock, exactly like a scoped tick: the daemon only
 *  reads it before spawning, so a manual `foreman base bake` and a remote
 *  one arbitrate through the same pidfile. */
export function acquireBakeLock(stateDir: string, key: string): boolean {
  return lockAcquire(join(stateDir, bakeLockName(key)));
}

export function releaseBakeLock(stateDir: string, key: string) {
  lockRelease(join(stateDir, bakeLockName(key)));
}

/** Read-only: is a live factory process baking this key? */
export function bakeLockHeld(stateDir: string, key: string): boolean {
  try {
    const pid = parseInt(readFileSync(join(stateDir, bakeLockName(key)), "utf8").trim(), 10);
    return Number.isFinite(pid) && isAlive(pid) && looksLikeFactory(pid);
  } catch {
    return false;
  }
}

/** One model-roster mutation at a time. The daemon's model-admin routes and
 *  a manual write both serialize on this pidfile; a model change backs up
 *  and atomically replaces the same file, so two concurrent edits must not
 *  read-modify-write over each other. */
export function acquireModelLock(stateDir: string): boolean {
  return lockAcquire(join(stateDir, "models.lock"));
}

export function releaseModelLock(stateDir: string) {
  lockRelease(join(stateDir, "models.lock"));
}

/** Read-only: is a live factory process holding this repo's tick lock? The
 *  scheduler asks before it spawns a tick process, and never writes the lock
 *  itself (the child acquires it). */
export function repoLockHeld(stateDir: string, slug: string): boolean {
  try {
    const pid = parseInt(readFileSync(join(stateDir, repoLockName(slug)), "utf8").trim(), 10);
    return Number.isFinite(pid) && isAlive(pid) && looksLikeFactory(pid);
  } catch {
    return false; // no lock file
  }
}
