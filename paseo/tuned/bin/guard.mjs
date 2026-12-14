#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const command = argv[0];
if (!command) {
  console.error("paseo-tuned: guard received no provider command");
  process.exit(127);
}
const args = argv.slice(1);
const importOpen = process.env.PASEO_TUNED_OPEN_REASON === "import";

function flagValues(values, flag) {
  const found = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === flag && values[index + 1] && !values[index + 1].startsWith("-")) {
      found.push(values[index + 1]);
      index += 1;
    } else if (value.startsWith(`${flag}=`)) {
      found.push(value.slice(flag.length + 1));
    }
  }
  return found;
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

const processCommands = new Map();
function commandOf(pid) {
  if (!processCommands.has(pid)) {
    const result = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    });
    processCommands.set(pid, result.status === 0 ? result.stdout.trim() : "");
  }
  return processCommands.get(pid);
}

function claudeSessionOwner(sessionId) {
  const root = process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, "sessions")
    : path.join(homedir(), ".claude", "sessions");
  let files;
  try {
    files = readdirSync(root).filter((name) => name.endsWith(".json"));
  } catch {
    return null;
  }
  for (const name of files) {
    let entry;
    try {
      entry = JSON.parse(readFileSync(path.join(root, name), "utf8"));
    } catch {
      continue;
    }
    if (String(entry.sessionId ?? "").toLowerCase() !== sessionId.toLowerCase()) continue;
    const pid = Number(entry.pid);
    if (!alive(pid)) continue;
    if (!importOpen && entry.entrypoint === "sdk-cli") continue;
    const commandText = commandOf(pid);
    if (commandText && !commandText.includes("claude")) continue;
    return {
      pid,
      label: entry.name ? `CLI "${entry.name}" (${entry.entrypoint})` : entry.entrypoint ?? "CLI",
    };
  }
  return null;
}

function openSessionPids(filePath) {
  let resolved = path.resolve(filePath);
  try {
    resolved = realpathSync(resolved);
  } catch {
    /* The provider may be opening a transcript that is not created yet. */
  }
  const result = spawnSync("lsof", ["-t", resolved], { encoding: "utf8" });
  if (result.status === 0) {
    return result.stdout
      .split(/\s+/)
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  }
  if (!result.error && result.status === 1) return [];
  // Linux fallback if lsof is unavailable.
  if (existsSync("/proc")) {
    const pids = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let fds;
      try {
        fds = readdirSync(`/proc/${entry}/fd`);
      } catch {
        continue;
      }
      for (const fd of fds) {
        try {
          if (readlinkSync(`/proc/${entry}/fd/${fd}`) === resolved) {
            pids.push(Number(entry));
            break;
          }
        } catch {
          /* fd closed while scanning */
        }
      }
    }
    return pids;
  }
  return [];
}


function ompSessionOwner(sessionPath) {
  let resolved = path.resolve(sessionPath);
  try {
    resolved = realpathSync(resolved);
  } catch {
    /* May not exist yet on a first import. */
  }
  for (const pid of openSessionPids(resolved)) {
    if (!alive(pid)) continue;
    const commandText = commandOf(pid);
    if (!importOpen && commandText.includes("--mode rpc-ui")) continue;
    return {
      pid,
      label: commandText.includes("--mode rpc-ui") ? "Paseo OMP process" : "OMP CLI",
    };
  }
  return null;
}

let owner = null;
let provider = null;
let sessionLabel = null;
const sessionPaths = flagValues(args, "--session");
if (sessionPaths.length > 0) {
  provider = "omp";
  for (const sessionPath of sessionPaths) {
    sessionLabel = sessionPath;
    owner = ompSessionOwner(sessionPath);
    if (owner) break;
  }
} else {
  const resumeIds = flagValues(args, "--resume");
  if (resumeIds.length > 0) {
    provider = "claude";
    sessionLabel = resumeIds[0];
    owner = claudeSessionOwner(resumeIds[0]);
  }
}

if (owner) {
  const mode = importOpen ? "import" : "open";
  console.error(
    `paseo-tuned: refusing to ${mode} ${provider} session ${sessionLabel} — ${owner.label} (pid ${owner.pid}) already owns it. Close that session first; Paseo must not run a second copy.`,
  );
  process.exit(78);
}

const child = spawn(command, args, { stdio: "inherit", env: process.env });
const signalNumbers = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
for (const signal of Object.keys(signalNumbers)) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}
child.on("error", (error) => {
  console.error(`paseo-tuned: failed to launch ${command}: ${error.message}`);
  process.exit(127);
});
child.on("exit", (code, signal) => {
  process.exit(signal ? 128 + (signalNumbers[signal] ?? 1) : (code ?? 1));
});
