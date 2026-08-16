/**
 * MCP 管理面板（v1.0）。
 *
 * 一个全屏页面（形态仿 SettingsPage），列出所有已声明的 MCP server：
 * 状态徽标、transport 图标、工具数，以及按状态变化的操作按钮：
 *   connected    → Disconnect / Disable / Remove / 展开查看工具
 *   pending      → Connect / Disable / Remove（runtime 未启动时的中性态，一点即懒加载并自动连接）
 *   untrusted    → Trust & Connect / This Session / Deny
 *   needs-auth   → Authenticate（走 OAuth 浏览器授权）
 *   failed       → Reconnect / Disable / Remove
 *   disabled/denied → Enable / Remove
 *
 * 新增 server 通过 update_config_field 写 warpcode.jsonc（provider 写后 dispose
 * runtime，下条消息重建 registry 生效）。删除同理。连接/信任等实时操作走 mcp_* 消息。
 *
 * 安全：列表数据来自 runtime 的脱敏视图（不含 env/headers 密钥）；表单回写由用户显式触发。
 */
import { h, Fragment } from "preact";
import { useState } from "preact/hooks";
import type { McpServerView } from "../../../../runtime/types.js";
import type { McpToolDescriptor } from "../../../../runtime/index.js";
import { vscode as getApi } from "../lib/vscode.js";

const api = getApi();

type ServerEntry = { server: McpServerView; tools: McpToolDescriptor[] };

export function McpPanel({
  servers,
  onBack,
}: {
  servers: ServerEntry[];
  onBack: () => void;
}) {
  const [showAdd, setShowAdd] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Refresh 是纯请求-响应：点击后 host 会重连 failed server 并推回 mcp_servers 快照，
  // 不需要本地 loading 状态（状态徽标会自己变成 connecting）。
  const send = (msg: Record<string, unknown>) => api.postMessage(msg);

  return h("div", { class: "settings-page" }, [
    h("div", { key: "head", class: "settings-header" }, [
      h("button", { key: "back", class: "secondary", onClick: onBack }, "← Back"),
      h("div", { key: "title", style: "font-weight:600" }, "MCP Servers"),
      h("div", { key: "spacer", style: "flex:1" }),
      h("button", {
        key: "refresh",
        class: "secondary",
        title: "Reconnect failed servers and refresh the list",
        onClick: () => send({ type: "mcp_refresh" }),
      }, "⟳ Refresh"),
      h("button", {
        key: "add",
        class: "secondary",
        onClick: () => setShowAdd((v) => !v),
      }, showAdd ? "Cancel" : "+ Add"),
    ]),
    h("div", { key: "body", class: "settings-body" }, [
      showAdd
        ? h(AddServerForm, {
            key: "form",
            onDone: () => {
              setShowAdd(false);
              // 写配置后 provider 会 dispose runtime；稍后拉取新列表（配置视图兜底）。
              setTimeout(() => send({ type: "mcp_list" }), 200);
            },
          })
        : null,
      servers.length === 0 && !showAdd
        ? h("div", { key: "empty", class: "empty-config" },
            "No MCP servers configured. Click + Add to register one, or add a .mcp.json / mcp block to warpcode.jsonc.")
        : servers.map((entry) => {
            const s = entry.server;
            const isOpen = expanded === s.id;
            return h("div", { key: s.id, class: "mcp-server-card" }, [
              h("div", { key: "row", class: "mcp-server-row" }, [
                h("span", { key: "icon", class: "mcp-transport-icon", title: s.transport },
                  s.transport === "stdio" ? "⌨" : "🌐"),
                h("div", { key: "info", class: "mcp-server-info" }, [
                  h("div", { key: "name", class: "mcp-server-name" }, [
                    h("strong", null, s.id),
                    h("span", { key: "badge", class: `badge mcp-status mcp-${s.status}` }, s.status),
                    s.oauth ? h("span", { key: "oauth", class: "badge subtle" }, "oauth") : null,
                  ]),
                  h("div", { key: "ep", class: "mcp-endpoint", title: s.endpoint },
                    `${s.endpoint} · ${s.toolCount} tool${s.toolCount === 1 ? "" : "s"}`),
                  s.error
                    ? h("div", { key: "err", class: "mcp-error" }, s.error)
                    : null,
                ]),
                h("div", { key: "actions", class: "mcp-actions" }, actionsFor(s, send)),
              ]),
              entry.tools.length > 0
                ? h("button", {
                    key: "toggle",
                    class: "link-btn",
                    style: "font-size:11px;padding:2px 0",
                    onClick: () => setExpanded(isOpen ? null : s.id),
                  }, isOpen ? "Hide tools" : `Show ${entry.tools.length} tools`)
                : null,
              isOpen && entry.tools.length > 0
                ? h("ul", { key: "tools", class: "mcp-tool-list" },
                    entry.tools.map((t) =>
                      h("li", { key: t.name }, [
                        h("code", { class: "code-inline" }, t.name),
                        t.annotations?.destructiveHint
                          ? h("span", { class: "badge warn", style: "margin-left:6px" }, "destructive")
                          : null,
                        t.description
                          ? h("span", { class: "mcp-tool-desc" }, truncate(t.description, 120))
                          : null,
                      ]),
                    ))
                : null,
            ]);
          }),
    ]),
  ]);
}

/** 按 server 状态渲染对应的操作按钮组。 */
function actionsFor(s: McpServerView, send: (msg: Record<string, unknown>) => void) {
  const btn = (label: string, onClick: () => void, opts: { danger?: boolean; primary?: boolean } = {}) =>
    h("button", {
      class: opts.primary ? "" : "secondary",
      style: opts.danger ? "border-color:var(--error);color:var(--error)" : undefined,
      onClick,
      ...(opts.danger ? { title: "This cannot be undone" } : {}),
    }, label);

  switch (s.status) {
    case "connected":
    case "connecting":
      return [
        btn("Disconnect", () => send({ type: "mcp_disconnect", id: s.id })),
        btn("Disable", () => send({ type: "mcp_disable", id: s.id })),
        btn("Remove", () => {
          if (confirm(`Remove MCP server "${s.id}"?`)) {
            send({ type: "update_config_field", scope: "project", path: ["mcp", "servers", s.id], value: undefined });
          }
        }, { danger: true }),
      ];
    case "pending":
      // runtime 未启动：server 已配置且受信，但连接尚未发起。点 Connect 会懒加载 runtime
      // （首次顺带创建未命名会话），registry.start() 随即自动连接所有受信 server。
      return [
        btn("Connect", () => send({ type: "mcp_connect", id: s.id }), { primary: true }),
        btn("Disable", () => send({ type: "mcp_disable", id: s.id })),
        btn("Remove", () => {
          if (confirm(`Remove MCP server "${s.id}"?`)) {
            send({ type: "update_config_field", scope: "project", path: ["mcp", "servers", s.id], value: undefined });
          }
        }, { danger: true }),
      ];
    case "untrusted":
      return [
        btn("Trust & Connect", () => send({ type: "mcp_trust", id: s.id, scope: "persist" }), { primary: true }),
        btn("This Session", () => send({ type: "mcp_trust", id: s.id, scope: "session" })),
        btn("Deny", () => send({ type: "mcp_deny", id: s.id }), { danger: true }),
      ];
    case "needs-auth":
      // oauth=true（显式配置或 401 带 Bearer challenge）：走 PKCE 浏览器授权。
      // 否则是纯静态头 401（配错了 Authorization / headers），没有可发现的授权服务器，
      // 弹浏览器无意义——只给 Disable/Remove，错误信息里已提示检查配置。
      return [
        ...(s.oauth
          ? [btn("Authenticate", () => send({ type: "mcp_authenticate", id: s.id }), { primary: true })]
          : []),
        btn("Disable", () => send({ type: "mcp_disable", id: s.id })),
        btn("Remove", () => {
          if (confirm(`Remove MCP server "${s.id}"?`)) {
            send({ type: "update_config_field", scope: "project", path: ["mcp", "servers", s.id], value: undefined });
          }
        }, { danger: true }),
      ];
    case "failed":
      return [
        btn("Reconnect", () => send({ type: "mcp_connect", id: s.id }), { primary: true }),
        btn("Disable", () => send({ type: "mcp_disable", id: s.id })),
        btn("Remove", () => {
          if (confirm(`Remove MCP server "${s.id}"?`)) {
            send({ type: "update_config_field", scope: "project", path: ["mcp", "servers", s.id], value: undefined });
          }
        }, { danger: true }),
      ];
    case "denied":
    case "disabled":
    default:
      return [
        btn("Enable", () => send({ type: "mcp_enable", id: s.id }), { primary: true }),
        btn("Remove", () => {
          if (confirm(`Remove MCP server "${s.id}"?`)) {
            send({ type: "update_config_field", scope: "project", path: ["mcp", "servers", s.id], value: undefined });
          }
        }, { danger: true }),
      ];
  }
}

/** 新增 server 表单：stdio（command + args + env）或 http（url + oauth）。 */
function AddServerForm({ onDone }: { onDone: () => void }) {
  const [id, setId] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [envText, setEnvText] = useState("");
  const [url, setUrl] = useState("");
  const [oauth, setOauth] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    const serverId = id.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(serverId)) {
      setError("Server id must contain only letters, numbers, _ and -");
      return;
    }
    let value: Record<string, unknown>;
    if (transport === "stdio") {
      if (!command.trim()) {
        setError("Command is required");
        return;
      }
      value = {
        transport: "stdio",
        command: command.trim(),
        args: args.split(/\s+/).filter(Boolean),
      };
      const env = parseKvLines(envText);
      if (env) value.env = env;
    } else {
      if (!/^https?:\/\//.test(url.trim())) {
        setError("URL must start with http:// or https://");
        return;
      }
      value = { transport: "http", url: url.trim() };
      if (oauth) value.oauth = {};
    }
    api.postMessage({
      type: "update_config_field",
      scope: "project",
      path: ["mcp", "servers", serverId],
      value,
    });
    onDone();
  };

  return h("div", { class: "add-provider" }, [
    h("label", { key: "idl", class: "setting-label" }, "Server ID"),
    h("input", {
      key: "id", class: "add-input", value: id, placeholder: "e.g. fs, linear",
      onInput: (e: Event) => setId((e.target as HTMLInputElement).value),
    }),
    h("label", { key: "tl", class: "setting-label" }, "Transport"),
    h("select", {
      key: "t", class: "add-input", value: transport,
      onChange: (e: Event) => setTransport((e.target as HTMLSelectElement).value as "stdio" | "http"),
    }, [
      h("option", { value: "stdio" }, "stdio (local command)"),
      h("option", { value: "http" }, "HTTP (streamable)"),
    ]),
    transport === "stdio"
      ? h(Fragment, { key: "stdio-fields" }, [
          h("label", { key: "cl", class: "setting-label" }, "Command"),
          h("input", {
            key: "c", class: "add-input", value: command, placeholder: "npx",
            onInput: (e: Event) => setCommand((e.target as HTMLInputElement).value),
          }),
          h("label", { key: "al", class: "setting-label" }, "Args (space-separated)"),
          h("input", {
            key: "a", class: "add-input", value: args, placeholder: "-y @modelcontextprotocol/server-filesystem /repo",
            onInput: (e: Event) => setArgs((e.target as HTMLInputElement).value),
          }),
          h("label", { key: "el", class: "setting-label" }, "Env (KEY=VALUE, one per line, optional)"),
          h("textarea", {
            key: "e", class: "jsonc-editor", style: "min-height:60px", value: envText,
            placeholder: "FOO=bar",
            onInput: (e: Event) => setEnvText((e.target as HTMLTextAreaElement).value),
          }),
        ])
      : h(Fragment, { key: "http-fields" }, [
          h("label", { key: "ul", class: "setting-label" }, "URL"),
          h("input", {
            key: "u", class: "add-input", value: url, placeholder: "https://api.example.com/mcp",
            onInput: (e: Event) => setUrl((e.target as HTMLInputElement).value),
          }),
          h("label", { key: "ol", class: "setting-checkbox", style: "display:flex;align-items:center;gap:6px;margin-top:6px" }, [
            h("input", {
              key: "o", type: "checkbox", checked: oauth,
              onChange: (e: Event) => setOauth((e.target as HTMLInputElement).checked),
            }),
            "OAuth 2.1 PKCE (authorize in browser)",
          ]),
        ]),
    error ? h("p", { key: "err", class: "setting-error" }, error) : null,
    h("div", { key: "actions", class: "add-actions" }, [
      h("button", { key: "save", onClick: submit }, "Add server"),
    ]),
  ]);
}

function parseKvLines(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let found = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    found = true;
  }
  return found ? out : undefined;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + "…";
}
