import { readFileSync } from "node:fs";
import type { HibernateSnapshot, HibernateStatusItem } from "../shared/snapshot";

const STATE_FILES = [
  ["claude", "claude-hibernate"],
  ["antigravity", "agy-hibernate"],
  ["omp", "omp-hibernate"],
] as const;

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

export function snapshot(): Promise<HibernateSnapshot> {
  return Promise.resolve({ hibernate: hibernateStatus() });
}
