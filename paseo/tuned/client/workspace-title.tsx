import {
  useAgent,
  useAgents,
  useHosts,
  usePaseo,
  useWorkspace,
  useWorkspaces,
  type AgentRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import type { PluginAgentSnapshot, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { useEffect, useMemo } from "react";
import {
  AUTO_TITLE_MARKER,
  AUTO_TITLE_VALUE,
  RENAME_SEQ_MARKER,
  extractLatestTimelineRename,
  hasAppliedMarker,
  nonEmpty,
  renameKey,
  type TimelineRenameEntry,
} from "../shared/workspace-title";

const CLIENT_GRACE_MS = 1500;
const TIMELINE_TAIL_LIMIT = 200;

const workspaceQueues = new Map<string, Promise<void>>();
const appliedUntitledWorkspaces = new Set<string>();
const checkedAgentActivity = new Map<string, string>();
const appliedRenameKeys = new Map<string, string>();

function enqueueWorkspaceTask(workspaceKey: string, task: () => Promise<void>): Promise<void> {
  const previous = workspaceQueues.get(workspaceKey) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  workspaceQueues.set(workspaceKey, next);
  void next.finally(() => {
    if (workspaceQueues.get(workspaceKey) === next) workspaceQueues.delete(workspaceKey);
  });
  return next;
}

export interface ClientTitleWorkspace {
  title?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  archivedAt?: string | null;
}

export interface ClientTitleApi {
  agents: {
    ref(agent: AgentRef): {
      timeline: {
        refetch(options?: {
          direction?: "tail" | "before" | "after";
          limit?: number;
        }): Promise<{ entries: readonly TimelineRenameEntry[] }>;
      };
    };
  };
  workspaces: {
    ref(workspace: WorkspaceRef): {
      refresh(): Promise<ClientTitleWorkspace | null>;
      setTitle(title: string | null): Promise<unknown>;
      setMetadata(patch: Record<string, string>): Promise<void>;
    };
  };
}

function isActiveWorkspace(workspace: PluginWorkspaceSnapshot): boolean {
  return !workspace.background && !workspace.archivingAt;
}

const ACTIVE_WORKSPACES_QUERY = { where: isActiveWorkspace } as const;

export function graceWaitMs(createdAt: string | null, now = Date.now()): number {
  if (!createdAt) return CLIENT_GRACE_MS;
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) return CLIENT_GRACE_MS;
  return Math.max(0, CLIENT_GRACE_MS - (now - createdMs));
}

/**
 * Syncs an explicit `/rename <title>` (or `/name <title>`) from the agent's
 * timeline onto its workspace across any connected host. Overwrites Paseo's
 * auto-generated default title when a new rename seq appears, while preserving
 * manual Paseo UI renames made afterward.
 */
export async function syncTimelineRenameToWorkspace(
  paseo: ClientTitleApi,
  workspaceRef: WorkspaceRef,
  agentRef: AgentRef,
): Promise<boolean> {
  const timeline = await paseo.agents.ref(agentRef).timeline.refetch({
    direction: "tail",
    limit: TIMELINE_TAIL_LIMIT,
  });
  const rename = extractLatestTimelineRename(timeline.entries);
  if (!rename) return false;

  const key = renameKey(agentRef.id, rename.seq);
  if (appliedRenameKeys.get(workspaceRef.key) === key) return false;

  const handle = paseo.workspaces.ref(workspaceRef);
  const current = await handle.refresh();
  if (!current || current.archivedAt) return false;
  if (current.metadata?.[RENAME_SEQ_MARKER] === key) {
    appliedRenameKeys.set(workspaceRef.key, key);
    return false;
  }

  if (nonEmpty(current.title) !== rename.title) {
    await handle.setTitle(rename.title);
  }
  appliedRenameKeys.set(workspaceRef.key, key);
  try {
    await handle.setMetadata({
      [RENAME_SEQ_MARKER]: key,
      [AUTO_TITLE_MARKER]: "rename",
      [AUTO_TITLE_VALUE]: rename.title,
    });
  } catch {
    /* older hosts may not support workspace metadata */
  }
  return true;
}

/**
 * Fills an untitled workspace (`title: null`, falling back to branch `main`)
 * from its single visible chat's `agent.title`.
 */
export async function applyClientWorkspaceTitle(
  paseo: ClientTitleApi,
  workspaceRef: WorkspaceRef,
  title: string,
): Promise<boolean> {
  const trimmed = nonEmpty(title);
  if (!trimmed) return false;

  const handle = paseo.workspaces.ref(workspaceRef);
  const current = await handle.refresh();
  if (!current || current.archivedAt) return false;
  if (nonEmpty(current.title) || hasAppliedMarker(current.metadata)) return false;

  await handle.setTitle(trimmed);
  try {
    await handle.setMetadata({
      [AUTO_TITLE_MARKER]: "agent",
      [AUTO_TITLE_VALUE]: trimmed,
    });
  } catch {
    /* older hosts may not support workspace metadata */
  }
  return true;
}

function SingleAgentWorkspaceSync({
  workspaceRef,
  agentRef,
}: {
  workspaceRef: WorkspaceRef;
  agentRef: AgentRef;
}) {
  const paseo = usePaseo();
  const agent = useAgent(agentRef, (item) => ({
    title: nonEmpty(item.title),
    activity: `${item.lastActivityAt}|${item.updatedAt}`,
  }));
  const workspace = useWorkspace(workspaceRef, (item) => ({
    title: nonEmpty(item.title),
    applied: hasAppliedMarker(item.metadata),
    createdAt: item.createdAt,
  }));

  const hasWorkspace = workspace !== null;
  const agentActivity = agent?.activity ?? null;

  // 1. Propagate `/rename <name>` from the agent timeline onto the workspace.
  useEffect(() => {
    if (!agentActivity || !hasWorkspace) return;
    if (checkedAgentActivity.get(agentRef.key) === agentActivity) return;

    void enqueueWorkspaceTask(workspaceRef.key, async () => {
      if (checkedAgentActivity.get(agentRef.key) === agentActivity) return;
      try {
        await syncTimelineRenameToWorkspace(paseo, workspaceRef, agentRef);
        checkedAgentActivity.set(agentRef.key, agentActivity);
      } catch (error) {
        console.error(`paseo-tuned: failed to sync rename for ${workspaceRef.key}`, error);
      }
    });
  }, [agentActivity, agentRef, hasWorkspace, paseo, workspaceRef]);

  // 2. Fill untitled workspaces (`title: null`, showing branch `main`) from `agent.title`.
  useEffect(() => {
    if (!agent?.title || !workspace || workspace.title || workspace.applied) return;
    if (appliedUntitledWorkspaces.has(workspaceRef.key)) return;

    let cancelled = false;
    const waitMs = graceWaitMs(workspace.createdAt);
    const title = agent.title;
    const timer = setTimeout(() => {
      if (cancelled || appliedUntitledWorkspaces.has(workspaceRef.key)) return;
      void enqueueWorkspaceTask(workspaceRef.key, async () => {
        if (appliedUntitledWorkspaces.has(workspaceRef.key)) return;
        try {
          const applied = await applyClientWorkspaceTitle(paseo, workspaceRef, title);
          if (applied) appliedUntitledWorkspaces.add(workspaceRef.key);
        } catch (error) {
          console.error(`paseo-tuned: failed to title workspace ${workspaceRef.key}`, error);
        }
      });
    }, waitMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [agent?.title, paseo, workspace, workspaceRef]);

  return null;
}

function ActiveWorkspaceSync({ workspaceRef }: { workspaceRef: WorkspaceRef }) {
  const query = useMemo(
    () => ({
      hosts: [workspaceRef.hostId] as const,
      where: (agent: PluginAgentSnapshot) =>
        agent.workspaceId === workspaceRef.id && !agent.background && !agent.parentAgentId,
    }),
    [workspaceRef.hostId, workspaceRef.id],
  );
  const agents = useAgents(query);
  if (agents.length !== 1) return null;
  const [agentRef] = agents;
  if (!agentRef) return null;
  return <SingleAgentWorkspaceSync workspaceRef={workspaceRef} agentRef={agentRef} />;
}

/**
 * Watches active workspaces across every connected host — including newly added
 * hosts that do not have `paseo-tuned` installed — to propagate `/rename`
 * commands and fill untitled workspaces from their single visible chat.
 */
export function WorkspaceTitleSync() {
  const hosts = useHosts();
  const onlineHostIds = useMemo(
    () => new Set(hosts.filter((host) => host.status === "online").map((host) => host.serverId)),
    [hosts],
  );
  const workspaces = useWorkspaces(ACTIVE_WORKSPACES_QUERY);

  return (
    <>
      {workspaces.map((ref) =>
        onlineHostIds.has(ref.hostId) ? (
          <ActiveWorkspaceSync key={ref.key} workspaceRef={ref} />
        ) : null,
      )}
    </>
  );
}
