import type { PluginClientContext } from "@getpaseo/plugin/client";
import { RelaySidebarItem } from "./client/relay-panel";

export default function contribute(client: PluginClientContext) {
  return client.addSidebarFooterItem({ id: "mcp-relay", title: "MCP relay", Component: RelaySidebarItem });
}
