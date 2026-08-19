/**
 * MCP tab（v1.1.1 配置页统一）：MCP server 列表与连接/信任操作。
 *
 * 从原全屏 McpPanel 迁入并降级为设置页的一个 tab：去掉自带 header/返回按钮，
 * Refresh/Add 移到 tab 顶部操作行。trust/OAuth elicitation 仍留在 Chat 流内（不在本 tab）。
 *
 * 每行用 McpSourceBadge 标明来源：global-jsonc → user（~/.warpcode），
 * project-jsonc / mcp-json → project（项目级，.mcp.json 是只读生态文件）。
 * 列表数据由 App 持有并经 props 下发；切到本 tab 时主动拉一次最新快照。
 */
import { h, Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { McpServerView } from "../../../../../runtime/types.js";
import type { McpToolDescriptor } from "../../../../../runtime/index.js";
import { vscode as getApi } from "../../lib/vscode.js";

const api = getApi();

type ServerEntry = { server: McpServerView; tools: McpToolDescriptor[] };

export function McpTab({ servers }: { servers: ServerEntry[] }) {
  const [showAdd, setShowAdd] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const send = (msg: Record<string, unknown>) => api.postMessage(msg);

  // 挂载时拉一次最新列表（runtime 可能已就绪、状态有变化）。
  useEffect(() => {
    send({ type: "mcp_list" });
  }, []);

  return h("div", { class: "settings-body" }, [
    h("div", { class: "tab-toolbar" }, [
      h("button", {
        class: "secondary",
        title: "Reconnect failed servers and refresh the list",
        onClick: () => send({ type: "mcp_refresh" }),
      }, "⟳ Refresh"),
      h("button", {
        class: "secondary",
        onClick: () => setShowAdd((v) => !v),
      }, showAdd ? "Cancel" : "+ Add"),
    ]),

    showAdd
      ? h(AddServerForm, {
          onDone: () => {
            setShowAdd(false);
            // mcp.* 字段走热重载（不重建 runtime）；稍后拉取新列表。
            setTimeout(() => send({ type: "mcp_list" }), 200);
          },
        })
      : null,

    servers.length === 0 && !showAdd
      ? h("div", { class: "empty-config" },
          "No MCP servers configured. Click + Add to register one, or add a .mcp.json / mcp block to warpcode.jsonc.")
      : servers.map((entry) => {
          const s = entry.server;
          const isOpen = expanded === s.id;
          return h("div", { key: s.id, class: "mcp-server-card" }, [
            h("div", { class: "mcp-server-row" }, [
              h("span", { class: "mcp-transport-icon", title: s.transport },
                s.transport === "stdio" ? "⌨" : "🌐"),
              h("div", { class: "mcp-server-info" }, [
                h("div", { class: "mcp-server-name" }, [
                  h("strong", null, s.id),
                  h(McpSourceBadge, { source: s.source }),
                  h("span", { class: `badge mcp-status mcp-${s.status}` }, s.status),
                  s.oauth ? h("span", { class: "badge subtle" }, "oauth") : null,
                ]),
                h("div", { class: "mcp-endpoint", title: s.endpoint },
                  `${s.endpoint} · ${s.toolCount} tool${s.toolCount === 1 ? "" : "s"}`),
                s.error ? h("div", { class: "mcp-error" }, s.error) : null,
              ]),
              h("div", { class: "mcp-actions" }, actionsFor(s, send)),
            ]),
            entry.tools.length > 0
              ? h("button", {
                  class: "link-btn",
                  style: "font-size:11px;padding:2px 0",
                  onClick: () => setExpanded(isOpen ? null : s.id),
                }, isOpen ? "Hide tools" : `Show ${entry.tools.length} tools`)
              : null,
            isOpen && entry.tools.length > 0
              ? h("ul", { class: "mcp-tool-list" },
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
  ]);
}

/** MCP 来源徽标：global-jsonc=user；project-jsonc/mcp-json=project。 */
function McpSourceBadge({ source }: { source: string }) {
  if (source === "global-jsonc") return h("span", { class: "badge scope-user" }, "user");
  if (source === "mcp-json") return h("span", { class: "badge scope-project" }, ".mcp.json");
  return h("span", { class: "badge scope-project" }, "project");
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
      if (!command.trim()) { setError("Command is required"); return; }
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
    h("label", { class: "setting-label" }, "Server ID"),
    h("input", {
      class: "add-input", value: id, placeholder: "e.g. fs, linear",
      onInput: (e: Event) => setId((e.target as HTMLInputElement).value),
    }),
    h("label", { class: "setting-label" }, "Transport"),
    h("select", {
      class: "add-input", value: transport,
      onChange: (e: Event) => setTransport((e.target as HTMLSelectElement).value as "stdio" | "http"),
    }, [
      h("option", { value: "stdio" }, "stdio (local command)"),
      h("option", { value: "http" }, "HTTP (streamable)"),
    ]),
    transport === "stdio"
      ? h(Fragment, { key: "stdio-fields" }, [
          h("label", { class: "setting-label" }, "Command"),
          h("input", {
            class: "add-input", value: command, placeholder: "npx",
            onInput: (e: Event) => setCommand((e.target as HTMLInputElement).value),
          }),
          h("label", { class: "setting-label" }, "Args (space-separated)"),
          h("input", {
            class: "add-input", value: args, placeholder: "-y @modelcontextprotocol/server-filesystem /repo",
            onInput: (e: Event) => setArgs((e.target as HTMLInputElement).value),
          }),
          h("label", { class: "setting-label" }, "Env (KEY=VALUE, one per line, optional)"),
          h("textarea", {
            class: "jsonc-editor", style: "min-height:60px", value: envText,
            placeholder: "FOO=bar",
            onInput: (e: Event) => setEnvText((e.target as HTMLTextAreaElement).value),
          }),
        ])
      : h(Fragment, { key: "http-fields" }, [
          h("label", { class: "setting-label" }, "URL"),
          h("input", {
            class: "add-input", value: url, placeholder: "https://api.example.com/mcp",
            onInput: (e: Event) => setUrl((e.target as HTMLInputElement).value),
          }),
          h("label", { class: "setting-checkbox", style: "display:flex;align-items:center;gap:6px;margin-top:6px" }, [
            h("input", {
              type: "checkbox", checked: oauth,
              onChange: (e: Event) => setOauth((e.target as HTMLInputElement).checked),
            }),
            "OAuth 2.1 PKCE (authorize in browser)",
          ]),
        ]),
    error ? h("p", { class: "setting-error" }, error) : null,
    h("div", { class: "add-actions" }, [
      h("button", { onClick: submit }, "Add server"),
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
