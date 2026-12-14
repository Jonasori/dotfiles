import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixImportedWorkspaceTitle } from "./server/import-title";
import { snapshot } from "./server/snapshot";
import { snapshotRpc } from "./shared/snapshot";

const GUARD_PROVIDERS: Record<string, true> = { claude: true, omp: true };
const GUARD_PATH = [
  () => fileURLToPath(new URL("./bin/guard.mjs", import.meta.url)),
  () => path.join(homedir(), "dotfiles", "paseo", "tuned", "bin", "guard.mjs"),
].map((resolve) => resolve()).find((candidate) => existsSync(candidate));

export default function contribute(server: PluginServerContext) {
  server.handle(snapshotRpc, () => snapshot());
  server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.reason === "import" && request.workspaceId) {
      void fixImportedWorkspaceTitle(context.paseo, request.agentId, request.workspaceId).catch(
        (error) => {
          console.error("paseo-tuned: failed to title imported workspace", error);
        },
      );
    }
    if (!GUARD_PATH || !GUARD_PROVIDERS[request.provider]) return;
    return {
      ...request,
      env: { ...request.env, PASEO_TUNED_OPEN_REASON: request.reason },
      wrap: [GUARD_PATH],
    };
  });
  return () => {};
}
