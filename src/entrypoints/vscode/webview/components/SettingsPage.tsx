/**
 * 设置页壳（v1.1.1 配置页统一）。
 *
 * 右上角 MCP 和 ⚙️ 两个按钮合并后，这里是唯一的设置入口。页面改为 VS Code 原生设置式的
 * 左导航 + 右内容：七个 tab（通用 / Providers / Credentials / MCP / LSP / 功能 / 配置文件），
 * 每个 tab 是 components/settings/ 下的独立组件。本壳只负责：
 *   - 渲染左侧导航（当前 tab 高亮）与右侧内容；
 *   - 顶部标题栏 + ✕ 关闭；
 *   - 把 App 持有的 mcp/lsp/uiSettings 数据透传给对应 tab。
 *
 * 各 tab 自己经 useConfigState 订阅 config_state（幂等，多 tab 挂载不会重复请求风暴——
 * 实际只有当前 tab 挂载）。密钥/auth.json 与 jsonc 分层职责见各 tab 文件头注释。
 */
import { h, type ComponentChildren } from "preact";
import type { UiSettingsPayload } from "../runtime-host.js";
import type { McpServerView } from "../../../../runtime/types.js";
import type { LspServerView, McpToolDescriptor } from "../../../../runtime/index.js";
import { GeneralTab } from "./settings/GeneralTab.js";
import { ProvidersTab } from "./settings/ProvidersTab.js";
import { CredentialsTab } from "./settings/CredentialsTab.js";
import { McpTab } from "./settings/McpTab.js";
import { LspTab } from "./settings/LspTab.js";
import { FeaturesTab } from "./settings/FeaturesTab.js";
import { ConfigFileTab } from "./settings/ConfigFileTab.js";

export type SettingsTab =
  | "general"
  | "providers"
  | "credentials"
  | "mcp"
  | "lsp"
  | "features"
  | "config-file";

type McpEntry = { server: McpServerView; tools: McpToolDescriptor[] };

type Props = {
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  uiSettings: UiSettingsPayload;
  mcpServers: McpEntry[];
  lspServers: LspServerView[];
};

const NAV_ITEMS: Array<{ id: SettingsTab; label: string; icon: string }> = [
  { id: "general", label: "通用", icon: "⚙" },
  { id: "providers", label: "Providers", icon: "🔌" },
  { id: "credentials", label: "Credentials", icon: "🔑" },
  { id: "mcp", label: "MCP", icon: "🧩" },
  { id: "lsp", label: "LSP", icon: "📡" },
  { id: "features", label: "功能", icon: "🧪" },
  { id: "config-file", label: "配置文件", icon: "📝" },
];

export function SettingsPage({ tab, onTabChange, onClose, uiSettings, mcpServers, lspServers }: Props) {
  return h("div", { class: "settings-page settings-layout" }, [
    h("div", { key: "head", class: "settings-header" }, [
      h("div", { class: "settings-title" }, "Settings"),
      h("button", {
        class: "secondary icon-btn",
        onClick: onClose,
        title: "Close settings",
      }, "✕"),
    ]),
    h("div", { key: "body", class: "settings-body-wrap" }, [
      h("nav", { key: "nav", class: "settings-nav", "aria-label": "Settings sections" },
        NAV_ITEMS.map((item) =>
          h("button", {
            key: item.id,
            class: item.id === tab ? "settings-nav-item active" : "settings-nav-item",
            onClick: () => onTabChange(item.id),
          }, [
            h("span", { key: "icon", class: "settings-nav-icon", "aria-hidden": "true" }, item.icon),
            h("span", { key: "label", class: "settings-nav-label" }, item.label),
          ]),
        ),
      ),
      h("section", { key: "content", class: "settings-content" },
        renderTab(tab, { uiSettings, mcpServers, lspServers, onTabChange }),
      ),
    ]),
  ]);
}

function renderTab(
  tab: SettingsTab,
  data: {
    uiSettings: UiSettingsPayload;
    mcpServers: McpEntry[];
    lspServers: LspServerView[];
    onTabChange: (tab: SettingsTab) => void;
  },
): ComponentChildren {
  switch (tab) {
    case "general":
      return h(GeneralTab, { settings: data.uiSettings });
    case "providers":
      return h(ProvidersTab, { onOpenCredentials: () => data.onTabChange("credentials") });
    case "credentials":
      return h(CredentialsTab, { onOpenProviders: () => data.onTabChange("providers") });
    case "mcp":
      return h(McpTab, { servers: data.mcpServers });
    case "lsp":
      return h(LspTab, { servers: data.lspServers });
    case "features":
      return h(FeaturesTab, null);
    case "config-file":
      return h(ConfigFileTab, null);
    default:
      return h(GeneralTab, { settings: data.uiSettings });
  }
}
