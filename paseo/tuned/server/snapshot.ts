import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import type { UsageSnapshot } from "../shared/snapshot";

const execFileAsync = promisify(execFile);
const HOME = process.env["HOME"] ?? "/home/kalshi";
const PASEO = process.env["PASEO_CLI"] ?? "paseo";
const REFRESH_MS = 5 * 60_000;
let lastRefreshAt = 0;

const STATE_FILES = [
  ["claude", "claude-hibernate"],
  ["antigravity", "agy-hibernate"],
  ["omp", "omp-hibernate"],
] as const;

type HibernateStatusItem = {
  provider: string;
  wakeAt: number | null;
  pct: number | null;
  pid: number | null;
};

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Claude and OMP write `<wake-epoch-seconds> <pct> <pid>`; Antigravity writes
 * `<wake-epoch-seconds> <pct> <bucket> <pid>`. A dead pid means the hook was
 * killed without cleanup, so its file must not claim a sleep.
 */
function readState(provider: string, filePrefix: string): HibernateStatusItem | null {
  const user = process.env["USER"] ?? process.env["LOGNAME"] ?? "kalshi";
  try {
    const parts = readFileSync(`/tmp/${filePrefix}-${user}`, "utf8").trim().split(/\s+/);
    const wakeAt = Number(parts[0]);
    const pct = Number(parts[1]);
    const pid = Number(parts[parts.length - 1]);
    if (![wakeAt, pct, pid].every(Number.isFinite)) return null;
    if (wakeAt * 1000 <= Date.now() - 5_000) return null;
    if (!isAlive(pid)) return null;
    return { provider, wakeAt, pct, pid };
  } catch {
    return null;
  }
}

function hibernateStatus(): HibernateStatusItem[] {
  return STATE_FILES.flatMap(([provider, prefix]) => {
    const item = readState(provider, prefix);
    return item ? [item] : [];
  });
}

async function usageReports(): Promise<UsageSnapshot["reports"]> {
  const refresh = Date.now() - lastRefreshAt >= REFRESH_MS;
  const args = ["usage", "ls", "--json", ...(refresh ? ["--refresh"] : [])];
  const { stdout } = await execFileAsync(PASEO, args, {
    cwd: HOME,
    env: {
      ...process.env,
      HOME,
      PASEO_HOME: process.env["PASEO_HOME"] ?? `${HOME}/.paseo`,
    },
    timeout: 30_000,
    maxBuffer: 20_000_000,
  });
  lastRefreshAt = Date.now();
  const parsed: unknown = JSON.parse(stdout);
  return (Array.isArray(parsed) ? parsed : []) as UsageSnapshot["reports"];
}

export async function snapshot(): Promise<UsageSnapshot> {
  let reports: UsageSnapshot["reports"] = [];
  let error: string | null = null;
  try {
    reports = await usageReports();
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  return { reports, hibernate: hibernateStatus(), error };
}
