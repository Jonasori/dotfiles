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
  hasAppliedMarker,
  nonEmpty,
} from "../shared/workspace-title";

const CLIENT_GRACE_MS = 1500;
const inFlightWorkspaces = new Set<string>();
const appliedWorkspaces = new Set<string>();

export interface ClientTitleWorkspace {
  title?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  archivedAt?: string | null;
}

export interface ClientTitleApi {
  workspaces: {
    ref(workspace: WorkspaceRef): {
      refresh(): Promise<ClientTitleWorkspace | null>;
      setTitle(title: string | null): Promise<unknown>;
      setMetadata(patch: Record<string, string>): Promise<void>;
    };
  };
}

function isUntitledWorkspace(workspace: PluginWorkspaceSnapshot): boolean {
  return (
    !workspace.background &&
    !workspace.archivingAt &&
    !nonEmpty(workspace.title) &&
    !hasAppliedMarker(workspace.metadata)
  );
}

const UNTITLED_WORKSPACES_QUERY = { where: isUntitledWorkspace } as const;

export function graceWaitMs(createdAt: string | null, now = Date.now()): number {
  if (!createdAt) return CLIENT_GRACE_MS;
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) return CLIENT_GRACE_MS;
  return Math.max(0, CLIENT_GRACE_MS - (now - createdMs));
}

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

function SingleAgentWorkspaceTitle({
  workspaceRef,
  agentRef,
}: {
  workspaceRef: WorkspaceRef;
  agentRef: AgentRef;
}) {
  const paseo = usePaseo();
  const agentTitle = useAgent(agentRef, (agent) => nonEmpty(agent.title));
  const workspace = useWorkspace(workspaceRef, (item) => ({
    title: nonEmpty(item.title),
    applied: hasAppliedMarker(item.metadata),
    createdAt: item.createdAt,
  }));

  useEffect(() => {
    if (!agentTitle || !workspace || workspace.title || workspace.applied) return;
    if (appliedWorkspaces.has(workspaceRef.key) || inFlightWorkspaces.has(workspaceRef.key)) return;

    let cancelled = false;
    const waitMs = graceWaitMs(workspace.createdAt);
    const timer = setTimeout(() => {
      if (
        cancelled ||
        appliedWorkspaces.has(workspaceRef.key) ||
        inFlightWorkspaces.has(workspaceRef.key)
      ) {
        return;
      }
      inFlightWorkspaces.add(workspaceRef.key);
      void applyClientWorkspaceTitle(paseo, workspaceRef, agentTitle)
        .then((applied) => {
          if (applied) appliedWorkspaces.add(workspaceRef.key);
        })
        .catch((error) => {
          console.error(`paseo-tuned: failed to title workspace ${workspaceRef.key}`, error);
        })
        .finally(() => {
          inFlightWorkspaces.delete(workspaceRef.key);
        });
    }, waitMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [agentTitle, paseo, workspace, workspaceRef]);

  return null;
}

function UntitledWorkspaceTitle({ workspaceRef }: { workspaceRef: WorkspaceRef }) {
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
  return <SingleAgentWorkspaceTitle workspaceRef={workspaceRef} agentRef={agentRef} />;
}

/**
 * Watches untitled workspaces across every connected host — including newly
 * added hosts that do not have `paseo-tuned` installed — and fills the
 * workspace title from its single visible chat once one has a title.
 */
export function WorkspaceTitleSync() {
  const hosts = useHosts();
  const onlineHostIds = useMemo(
    () => new Set(hosts.filter((host) => host.status === "online").map((host) => host.serverId)),
    [hosts],
  );
  const untitledWorkspaces = useWorkspaces(UNTITLED_WORKSPACES_QUERY);

  return (
    <>
      {untitledWorkspaces.map((ref) =>
        onlineHostIds.has(ref.hostId) ? (
          <UntitledWorkspaceTitle key={ref.key} workspaceRef={ref} />
        ) : null,
      )}
    </>
  );
}
