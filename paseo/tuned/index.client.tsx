import type { PluginClientContext } from "@getpaseo/plugin/client";
import { UsageMatrixItem, UsageMatrixScreen } from "./client/matrix";
import { WorkflowzToggle } from "./client/workflowz";

export default function contribute(client: PluginClientContext) {
  client.addComposerItem({ id: "workflowz", Component: WorkflowzToggle });
  client.addScreen({
    id: "usage-matrix",
    title: "Usage matrix",
    Component: UsageMatrixScreen,
  });
  client.addSidebarFooterItem({
    id: "usage-matrix",
    title: "Usage matrix",
    Component: UsageMatrixItem,
  });
  return () => {};
}
