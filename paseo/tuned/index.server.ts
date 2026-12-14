import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fixImportedWorkspaceTitle } from "./server/import-title";
import { snapshot } from "./server/snapshot";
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
  server.handle(snapshotRpc, () => snapshot());
  server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.reason === "import" && request.workspaceId) {
      void fixImportedWorkspaceTitle(context.paseo, request.agentId, request.workspaceId).catch(
        (error) => {
          console.error("paseo-tuned: failed to title imported workspace", error);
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
  return () => {};
}
