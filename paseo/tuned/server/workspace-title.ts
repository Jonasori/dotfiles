import { createReadStream, type Stats } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import {
  AUTO_TITLE_MARKER,
  AUTO_TITLE_VALUE,
  CUSTOM_TITLE_MARKER,
  canUpgradeAgentTitle,
  hasAppliedMarker,
  nonEmpty,
} from "../shared/workspace-title";

const AGENT_WAIT_ATTEMPTS = 150;
const AGENT_WAIT_MS = 400;
const PAGE_LIMIT = 200;

/**
 * The subset of Paseo's plugin-facing API the title sync needs. Kept
 * structural so this module stays independent of the client package's type
 * layout and can be exercised with plain fakes.
 */
export interface TitleAgent {
  title: string | null;
  cwd: string;
  provider: string;
  persistence: {
    provider: string;
    sessionId: string;
    nativeHandle?: string;
  } | null;
  background?: boolean;
}

export interface TitleWorkspace {
  id: string;
  title?: string | null;
  metadata?: Record<string, unknown> | null;
  background?: boolean;
  archivedAt?: string | null;
}

interface Page<T> {
  entries: T[];
  pageInfo: { hasMore: boolean; nextCursor: string | null };
}

export interface PaseoTitleApi {
  agents: {
    ref(id: string): {
      refresh(): Promise<{ agent: TitleAgent } | null>;
    };
    list(options: {
      includeBackground?: boolean;
      filter: {
        workspaceId: string;
        includeBackground: boolean;
        excludeSubagents: boolean;
      };
      page: { limit: number; cursor?: string };
    }): Promise<Page<{ agent: TitleAgent }>>;
  };
  workspaces: {
    ref(id: string): {
      refresh(): Promise<TitleWorkspace | null>;
      setTitle(title: string | null): Promise<unknown>;
      setMetadata(patch: Record<string, unknown>): Promise<void>;
    };
    list(options: {
      includeBackground?: boolean;
      page: { limit: number; cursor?: string };
    }): Promise<Page<TitleWorkspace>>;
  };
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

interface ClaudeTranscriptTitles {
  customTitle: string | null;
  aiTitle: string | null;
}

/**
 * Claude's import list uses the last explicit `/rename` (`custom-title`), then
 * the last generated title (`ai-title`). Keep them separate so an explicit
 * `/rename` can replace Paseo's auto-generated default title too.
 */
async function readClaudeTranscriptTitles(filePath: string): Promise<ClaudeTranscriptTitles> {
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
  return { customTitle, aiTitle };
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

export interface TranscriptTitleInfo {
  /** Explicit `/rename` from the provider transcript, if any. */
  explicitTitle: string | null;
  /** Best transcript title (explicit rename, else generated title). */
  title: string | null;
}

export async function transcriptChatTitleInfo(agent: TitleAgent): Promise<TranscriptTitleInfo> {
  const persistence = agent.persistence;
  if (!persistence) return { explicitTitle: null, title: null };
  if (persistence.provider === "claude") {
    const file = await findClaudeTranscript(persistence.sessionId, agent.cwd);
    if (file) {
      try {
        const { customTitle, aiTitle } = await readClaudeTranscriptTitles(file);
        return { explicitTitle: customTitle, title: customTitle ?? aiTitle };
      } catch {
        /* fall back to the agent title */
      }
    }
  } else if (persistence.provider === "omp") {
    if (persistence.nativeHandle) {
      try {
        const title = await readOmpTranscriptTitle(persistence.nativeHandle);
        if (title) return { explicitTitle: null, title };
      } catch {
        /* fall back to the agent title */
      }
    }
  }
  return { explicitTitle: null, title: null };
}

export async function transcriptChatTitle(agent: TitleAgent): Promise<string | null> {
  return (await transcriptChatTitleInfo(agent)).title;
}

export async function chatTitle(agent: TitleAgent): Promise<string | null> {
  return (await transcriptChatTitle(agent)) ?? nonEmpty(agent.title);
}

async function fillWorkspaceTitle(
  workspaceRef: ReturnType<PaseoTitleApi["workspaces"]["ref"]>,
  agent: TitleAgent,
): Promise<void> {
  const { explicitTitle, title: transcriptTitle } = await transcriptChatTitleInfo(agent);
  const title = transcriptTitle ?? nonEmpty(agent.title);
  if (!title) return;

  const current = await workspaceRef.refresh().catch(() => null);
  if (!current || current.archivedAt) return;

  const existingTitle = nonEmpty(current.title);

  // Explicit `/rename` (`custom-title`) replaces Paseo's auto-generated default
  // title, but only once per distinct custom title so manual Paseo UI renames
  // made afterward stay intact.
  if (explicitTitle && current.metadata?.[CUSTOM_TITLE_MARKER] !== explicitTitle) {
    if (existingTitle !== explicitTitle) {
      await workspaceRef.setTitle(explicitTitle);
    }
    try {
      await workspaceRef.setMetadata({
        [CUSTOM_TITLE_MARKER]: explicitTitle,
        [AUTO_TITLE_MARKER]: "rename",
        [AUTO_TITLE_VALUE]: explicitTitle,
      });
    } catch {
      /* the marker only records auto-applied state */
    }
    return;
  }

  if (existingTitle) {
    if (!transcriptTitle || transcriptTitle === existingTitle) return;
    if (!canUpgradeAgentTitle(current.title, current.metadata)) return;
    await workspaceRef.setTitle(transcriptTitle);
    try {
      await workspaceRef.setMetadata({
        [AUTO_TITLE_MARKER]: "transcript",
        [AUTO_TITLE_VALUE]: transcriptTitle,
      });
    } catch {
      /* the marker only records auto-applied state */
    }
    return;
  }

  if (hasAppliedMarker(current.metadata)) return;

  const source = transcriptTitle ? "transcript" : "agent";
  await workspaceRef.setTitle(title);
  try {
    await workspaceRef.setMetadata({
      [AUTO_TITLE_MARKER]: source,
      [AUTO_TITLE_VALUE]: title,
    });
  } catch {
    /* the marker only records auto-applied state */
  }
}

async function waitForAgent(
  paseo: PaseoTitleApi,
  agentId: string,
): Promise<TitleAgent | null> {
  const agentRef = paseo.agents.ref(agentId);
  for (let attempt = 0; attempt < AGENT_WAIT_ATTEMPTS; attempt += 1) {
    try {
      const result = await agentRef.refresh();
      if (result?.agent) return result.agent;
    } catch {
      /* the agent is not registered yet while the session opens */
    }
    if (attempt + 1 < AGENT_WAIT_ATTEMPTS) {
      await delay(AGENT_WAIT_MS);
    }
  }
  return null;
}

const repairs = new Map<string, Promise<void>>();

function runRepairOnce(workspaceId: string, run: () => Promise<void>): Promise<void> {
  const existing = repairs.get(workspaceId);
  if (existing) return existing;
  const task = run().finally(() => {
    if (repairs.get(workspaceId) === task) repairs.delete(workspaceId);
  });
  repairs.set(workspaceId, task);
  return task;
}

/**
 * Gives an untitled workspace its chat title when an agent opens in it. The
 * branch fallback used by the sidebar is untouched once a workspace has a
 * title, and a workspace whose title the user cleared after an automatic fill
 * stays cleared.
 */
export function repairWorkspaceTitle(
  paseo: PaseoTitleApi,
  agentId: string,
  workspaceId: string,
): Promise<void> {
  return runRepairOnce(workspaceId, async () => {
    const workspaceRef = paseo.workspaces.ref(workspaceId);
    const workspace = await workspaceRef.refresh().catch(() => null);
    if (!workspace || workspace.archivedAt) return;

    const agent = await waitForAgent(paseo, agentId);
    if (!agent) return;
    await fillWorkspaceTitle(workspaceRef, agent);
  });
}

async function listActiveWorkspaces(paseo: PaseoTitleApi): Promise<TitleWorkspace[]> {
  const workspaces: TitleWorkspace[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await paseo.workspaces.list({
      includeBackground: false,
      page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    for (const workspace of page.entries) {
      if (workspace.background || workspace.archivedAt) {
        continue;
      }
      workspaces.push(workspace);
    }
    if (!page.pageInfo.hasMore || !page.pageInfo.nextCursor) return workspaces;
    cursor = page.pageInfo.nextCursor;
  }
}

async function listWorkspaceAgents(
  paseo: PaseoTitleApi,
  workspaceId: string,
): Promise<TitleAgent[]> {
  const agents: TitleAgent[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await paseo.agents.list({
      includeBackground: false,
      filter: { workspaceId, includeBackground: false, excludeSubagents: true },
      page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    for (const entry of page.entries) {
      if (!entry.agent.background) agents.push(entry.agent);
    }
    if (!page.pageInfo.hasMore || !page.pageInfo.nextCursor) return agents;
    cursor = page.pageInfo.nextCursor;
  }
}

/**
 * Repairs workspaces that were already untitled when the plugin started.
 * A workspace with multiple chats has no single chat title to inherit, so
 * only workspaces with exactly one visible agent are filled.
 */
export async function reconcileUntitledWorkspaceTitles(
  paseo: PaseoTitleApi,
): Promise<void> {
  for (const workspace of await listActiveWorkspaces(paseo)) {
    try {
      const agents = await listWorkspaceAgents(paseo, workspace.id);
      const [agent] = agents;
      if (!agent || agents.length !== 1) continue;
      const workspaceRef = paseo.workspaces.ref(workspace.id);
      await runRepairOnce(workspace.id, () => fillWorkspaceTitle(workspaceRef, agent));
    } catch (error) {
      console.error(`paseo-tuned: failed to title workspace ${workspace.id}`, error);
    }
  }
}
