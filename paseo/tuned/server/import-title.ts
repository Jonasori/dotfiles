import { createReadStream, type Stats } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

/**
 * The subset of the Paseo SDK the title repair needs. Kept structural so this
 * module stays independent of the client package's internal type layout.
 */
export interface ImportedAgentSnapshot {
  title: string | null;
  cwd: string;
  provider: string;
  persistence: {
    provider: string;
    sessionId: string;
    nativeHandle?: string;
  } | null;
}

export interface PaseoTitleApi {
  agents: {
    ref(id: string): {
      refresh(): Promise<{ agent: ImportedAgentSnapshot } | null>;
    };
  };
  workspaces: {
    ref(id: string): {
      refresh(): Promise<{
        id: string;
        name: string;
        title?: string | null;
        branch?: string | null;
      } | null>;
      setTitle(title: string | null): Promise<unknown>;
    };
  };
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function claudeProjectsRoot(): string {
  return path.join(
    process.env["CLAUDE_CONFIG_DIR"] ?? path.join(homedir(), ".claude"),
    "projects",
  );
}

async function findClaudeTranscript(sessionId: string, cwd: string): Promise<string | null> {
  const root = claudeProjectsRoot();
  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  const direct = path.join(root, encoded, `${sessionId}.jsonl`);
  if (await isFile(direct)) return direct;
  let entries: string[] = [];
  try {
    entries = await readdir(root);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const candidate = path.join(root, entry, `${sessionId}.jsonl`);
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Claude's import list uses the last explicit `/rename` (`custom-title`), then
 * the last generated title (`ai-title`). Match that order so the workspace gets
 * the same title the user saw before importing.
 */
async function readClaudeTranscriptTitle(filePath: string): Promise<string | null> {
  let customTitle: string | null = null;
  let aiTitle: string | null = null;
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (entry["isSidechain"] === true) continue;
      if (entry["type"] === "custom-title") {
        customTitle = nonEmpty(entry["customTitle"]) ?? customTitle;
      } else if (entry["type"] === "ai-title") {
        aiTitle = nonEmpty(entry["aiTitle"]) ?? aiTitle;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return customTitle ?? aiTitle;
}

async function readRange(filePath: string, start: number, length: number): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** OMP stores its visible chat title in `title` / `session_info` records. */
async function readOmpTranscriptTitle(filePath: string): Promise<string | null> {
  let info: Stats;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }
  const HEAD_BYTES = 64 * 1024;
  const TAIL_BYTES = 256 * 1024;
  let text: string;
  if (info.size <= HEAD_BYTES + TAIL_BYTES) {
    text = await readFile(filePath, "utf8");
  } else {
    const head = await readRange(filePath, 0, HEAD_BYTES);
    const tail = await readRange(filePath, info.size - TAIL_BYTES, TAIL_BYTES);
    text = `${head}\n${tail}`;
  }
  let title: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('"type":"title"') && !line.includes('"type":"session_info"')) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry["type"] === "title") {
      title = nonEmpty(entry["title"]) ?? title;
    } else if (entry["type"] === "session_info") {
      title = nonEmpty(entry["name"]) ?? title;
    }
  }
  return title;
}

export async function importedChatTitle(agent: ImportedAgentSnapshot): Promise<string | null> {
  const persistence = agent.persistence;
  if (persistence) {
    if (persistence.provider === "claude") {
      const file = await findClaudeTranscript(persistence.sessionId, agent.cwd);
      if (file) {
        try {
          const title = await readClaudeTranscriptTitle(file);
          if (title) return title;
        } catch {
          /* fall back to the agent title */
        }
      }
    } else if (persistence.provider === "omp") {
      if (persistence.nativeHandle) {
        try {
          const title = await readOmpTranscriptTitle(persistence.nativeHandle);
          if (title) return title;
        } catch {
          /* fall back to the agent title */
        }
      }
    }
  }
  return nonEmpty(agent.title);
}

/**
 * Imports create a fresh workspace without a title, so the sidebar falls back
 * to the branch ("main"). They also do not emit `agent.create.after`, so this
 * runs from the `agent.open.before` import hook and waits for registration.
 */
export async function fixImportedWorkspaceTitle(
  paseo: PaseoTitleApi,
  agentId: string,
  workspaceId: string,
): Promise<void> {
  const agentRef = paseo.agents.ref(agentId);
  let agent: ImportedAgentSnapshot | null = null;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const result = await agentRef.refresh();
      if (result?.agent) {
        agent = result.agent;
        break;
      }
    } catch {
      /* the agent is not registered yet while the import replays history */
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  if (!agent) return;

  const workspaceRef = paseo.workspaces.ref(workspaceId);
  const workspace = await workspaceRef.refresh().catch(() => null);
  if (!workspace) return;
  if (nonEmpty(workspace.title)) return;
  const title = await importedChatTitle(agent);
  if (!title) return;
  await workspaceRef.setTitle(title);
}
