#!/usr/bin/env bun
/**
 * Paseo -> Claude statusline usage bridge.
 *
 * Paseo drives Claude through the Agent SDK, which loads the user's
 * ~/.claude/settings.json hooks but does not render Claude Code's TUI
 * statusline. The dotfiles hibernate hook reads the statusline's live file
 * (/tmp/claude-statusline-usage-$USER.json), so without this bridge it fails
 * open under Paseo.
 *
 * This service polls Paseo's native Claude usage report and publishes the same
 * file. It only writes when Paseo has a five_hour window, so a stale or absent
 * window cannot make the hook sleep on invented data.
 */

import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";

const { HOME, USER } = process.env;
if (!HOME || !USER) throw new Error("usage bridge: HOME and USER must be set");
const PASEO = process.env.PASEO_BIN ?? "/usr/bin/paseo";
const OUT =
  process.env.CLAUDE_USAGE_FILE ??
  `/tmp/claude-statusline-usage-${USER}.json`;
const INTERVAL_MS = Number(process.env.PASEO_USAGE_POLL_MS ?? 30_000);
const ONCE = process.argv.includes("--once");

type Window = {
  id?: string;
  usedPct?: number;
  resetsAt?: string | null;
};

type Report = {
  sourceId?: string;
  report?: {
    status?: string;
    windows?: Window[];
  };
};

function readUsage(): Promise<Report[]> {
  if (process.env.PASEO_USAGE_JSON) {
    return Promise.resolve(JSON.parse(process.env.PASEO_USAGE_JSON) as Report[]);
  }

  const { promise, resolve, reject } = Promise.withResolvers<Report[]>();
  const child = spawn(PASEO, ["usage", "ls", "--json"], {
    env: { ...process.env, HOME, PASEO_HOME: `${HOME}/.paseo` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.on("error", reject);
  child.on("close", (code) => {
    if (code !== 0) {
      reject(new Error(stderr.trim() || `paseo usage exited with ${code}`));
      return;
    }
    try {
      resolve(JSON.parse(stdout) as Report[]);
    } catch (error) {
      reject(error);
    }
  });
  return promise;
}

function writeLive(windows: Window[]): boolean {
  const window = windows.find((candidate) => candidate.id === "five_hour");
  if (!window || typeof window.usedPct !== "number") return false;

  const payload = {
    five_hour_pct: window.usedPct,
    five_hour_reset: window.resetsAt ?? "",
    ts: Math.floor(Date.now() / 1000),
    source: "paseo",
  };
  const tmp = `${OUT}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(payload), { mode: 0o644 });
  renameSync(tmp, OUT);
  return true;
}

async function tick(): Promise<void> {
  try {
    const reports = await readUsage();
    const claude = reports.find(
      (report) =>
        report.sourceId === "claude" && report.report?.status === "available",
    );
    if (claude && writeLive(claude.report?.windows ?? [])) {
      console.log(`published Claude 5h usage to ${OUT}`);
    }
  } catch (error) {
    console.error(
      `usage bridge: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

if (ONCE) {
  await tick();
  process.exit(0);
}

let stopped = false;
process.on("SIGTERM", () => {
  stopped = true;
  process.exit(0);
});
process.on("SIGINT", () => {
  stopped = true;
  process.exit(0);
});

await tick();
while (!stopped) {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, INTERVAL_MS);
  await promise;
  if (!stopped) await tick();
}
