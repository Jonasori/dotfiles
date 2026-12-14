import type { PluginServerContext } from "@getpaseo/plugin/server";
import { fixImportedWorkspaceTitle } from "./server/import-title";
import { snapshot } from "./server/snapshot";
import { snapshotRpc } from "./shared/snapshot";

export default function contribute(server: PluginServerContext) {
  server.handle(snapshotRpc, () => snapshot());
  server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.reason !== "import" || !request.workspaceId) return;
    void fixImportedWorkspaceTitle(context.paseo, request.agentId, request.workspaceId).catch(
      (error) => {
        console.error("paseo-tuned: failed to title imported workspace", error);
      },
    );
  });
  return () => {};
}
