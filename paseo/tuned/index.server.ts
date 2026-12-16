import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { snapshot } from "./server/snapshot";
import { startUsageRefresh } from "./server/usage-refresh";
import {
  type PaseoTitleApi,
  reconcileUntitledWorkspaceTitles,
  repairWorkspaceTitle,
} from "./server/workspace-title";
import { snapshotRpc } from "./shared/snapshot";

const GUARD_PROVIDERS: Record<string, true> = { claude: true, omp: true };
const GUARD_PATH = path.join(
  process.env["HOME"] ?? homedir(),
  "dotfiles",
  "paseo",
  "tuned",
  "bin",
  "guard.mjs",
);
if (!existsSync(GUARD_PATH)) {
  console.error(`paseo-tuned: duplicate-session guard missing at ${GUARD_PATH}`);
}

export default function contribute(server: PluginServerContext) {
  const stopUsageRefresh = startUsageRefresh();
  let reconciliationStarted = false;
  const reconcileOnce = (paseo: PaseoTitleApi) => {
    if (reconciliationStarted) return;
    reconciliationStarted = true;
    void reconcileUntitledWorkspaceTitles(paseo).catch((error) => {
      console.error("paseo-tuned: failed to reconcile workspace titles", error);
    });
  };

  server.handle(snapshotRpc, (_, { paseo }) => {
    // The sidebar polls this request whenever Paseo is open, so it also
    // kicks the one-time repair pass for workspaces that are already untitled.
    reconcileOnce(paseo);
    return snapshot();
  });
  server.addHook("agent.open.before", async ({ request }, context) => {
    reconcileOnce(context.paseo);
    if (request.workspaceId && !request.background && request.purpose === "interactive") {
      void repairWorkspaceTitle(context.paseo, request.agentId, request.workspaceId).catch(
        (error) => {
          console.error("paseo-tuned: failed to title workspace", error);
        },
      );
    }
    if (!existsSync(GUARD_PATH) || !GUARD_PROVIDERS[request.provider]) return;
    return {
      ...request,
      env: { ...request.env, PASEO_TUNED_OPEN_REASON: request.reason },
      wrap: [GUARD_PATH],
    };
  });
  server.addHook("agent.turn.after", async ({ agent }, context) => {
    if (agent.workspaceId && !agent.background && !agent.parentAgentId) {
      void repairWorkspaceTitle(context.paseo, agent.id, agent.workspaceId).catch((error) => {
        console.error("paseo-tuned: failed to title workspace", error);
      });
    }
  });
  return () => {
    stopUsageRefresh();
  };
}
