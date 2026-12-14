import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { UsageMatrixItem, UsageMatrixScreen } from "./client/matrix";
import { WorkflowzToggle } from "./client/workflowz";
import { WorkspaceTitleSync } from "./client/workspace-title";

function SidebarFooter(props: PluginSidebarItemProps) {
  return (
    <>
      <UsageMatrixItem {...props} />
      <WorkspaceTitleSync />
    </>
  );
}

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
    Component: SidebarFooter,
  });
  return () => {};
}
