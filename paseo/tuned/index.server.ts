import type { PluginServerContext } from "@getpaseo/plugin/server";
import { snapshot } from "./server/snapshot";
import { snapshotRpc } from "./shared/snapshot";

export default function contribute(server: PluginServerContext) {
  server.handle(snapshotRpc, () => snapshot());
  return () => {};
}
