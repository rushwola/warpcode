/**
 * LSP tab（v1.1.1 配置页统一）：language server 总开关与逐 server 勾选。
 *
 * 从原 SettingsPage 的 LspSection 迁入。自定义 server 行用 ScopeBadge 标明来自
 * project/user 层（内置 server 被某层禁用时也能看到来源）。Add 表单仍只写 project 层，
 * 需要写到 user 层的用户可走"配置文件"tab 直接编辑全局 JSONC（与 MCP/LSP 一致，避免
 * 在添加表单里暴露作用域选择增加复杂度）。
 */
import { h } from "preact";
import { useState } from "preact/hooks";
import type { LspServerView } from "../../../../../runtime/index.js";
import { vscode as getApi } from "../../lib/vscode.js";
import { SaveNotes, useConfigState } from "./shared.js";

const api = getApi();

export function LspTab({ servers }: { servers: LspServerView[] }) {
  const { state, saved, error } = useConfigState();
  const enabled = state.features.lsp;

  const [adding, setAdding] = useState(false);
  const [formError, setFormError] = useState("");
  const [newId, setNewId] = useState("");
  const [newCommand, setNewCommand] = useState("");
  const [newExtensions, setNewExtensions] = useState("");
  const [newEnv, setNewEnv] = useState("");
  const [newInit, setNewInit] = useState("");

  const toggleMaster = () => {
    api.postMessage({ type: "update_config_field", scope: "project", path: ["features", "lsp"], value: !enabled });
  };

  // 勾选/取消内置 server：写 lsp.servers.<id>.enabled。
  const toggleBuiltin = (id: string, currentlyDisabled: boolean) => {
    api.postMessage({
      type: "update_config_field",
      scope: "project",
      path: ["lsp", "servers", id, "enabled"],
      value: currentlyDisabled ? true : false,
    });
  };

  const removeCustom = (id: string) => {
    api.postMessage({ type: "update_config_field", scope: "project", path: ["lsp", "servers", id], value: undefined });
  };

  const submitCustom = () => {
    const id = newId.trim().toLowerCase();
    if (!id) { setFormError("Server id is required."); return; }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      setFormError("Server id may only contain lowercase letters, numbers, and hyphens.");
      return;
    }
    if (servers.some((s) => s.id === id)) {
      setFormError(`Server "${id}" already exists.`);
      return;
    }
    const argv = newCommand.trim().split(/\s+/).filter(Boolean);
    if (argv.length === 0) { setFormError("Command is required."); return; }
    const extensions = newExtensions
      .split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
      .map((s) => (s.startsWith(".") ? s : "." + s));
    if (extensions.length === 0) { setFormError("At least one file extension is required (e.g. .ts)."); return; }

    const env: Record<string, string> = {};
    for (const line of newEnv.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) { setFormError(`Invalid env line: "${trimmed}" (use KEY=VALUE).`); return; }
      env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }

    let initialization: Record<string, unknown> | undefined;
    if (newInit.trim()) {
      try {
        initialization = JSON.parse(newInit);
      } catch {
        setFormError("Initialization options must be valid JSON.");
        return;
      }
    }

    setFormError("");
    const block: Record<string, unknown> = { command: argv[0], args: argv.slice(1), extensions };
    if (Object.keys(env).length > 0) block.env = env;
    if (initialization) block.initialization = initialization;
    api.postMessage({ type: "update_config_field", scope: "project", path: ["lsp", "servers", id], value: block });
    setAdding(false);
    setNewId(""); setNewCommand(""); setNewExtensions(""); setNewEnv(""); setNewInit("");
  };

  const resetForm = () => {
    setAdding(false); setFormError("");
    setNewId(""); setNewCommand(""); setNewExtensions(""); setNewEnv(""); setNewInit("");
  };

  return h("div", { class: "settings-body" }, [
    h(SaveNotes, { saved, error }),

    h("label", { class: "setting-label section-label" }, "Language servers (LSP)"),
    h("label", { class: "lsp-master-toggle" }, [
      h("input", { type: "checkbox", checked: enabled, disabled: false, onChange: toggleMaster }),
      h("span", null, "Enable language server integration (hover, definitions, references, diagnostics after edits)"),
    ]),
    h("p", { class: "setting-note" },
      "Servers start lazily when a file they handle is opened. New servers are added to project config (.warpcode/warpcode.jsonc)."),

    h("div", { class: enabled ? "lsp-server-list" : "lsp-server-list disabled" },
      servers.map((s) => {
        const isDisabled = s.status === "disabled";
        const statusBadge =
          s.status === "ready" ? h("span", { class: "badge ok" }, "ready")
          : s.status === "error" ? h("span", { class: "badge warn", title: s.error }, "error")
          : s.status === "starting" ? h("span", { class: "badge subtle" }, "idle")
          : null;
        return h("div", { key: s.id, class: "lsp-server-row" }, [
          h("label", { class: "lsp-server-label" }, [
            s.builtin
              ? h("input", {
                  type: "checkbox",
                  checked: !isDisabled,
                  disabled: !enabled,
                  onChange: () => toggleBuiltin(s.id, isDisabled),
                })
              : h("input", { type: "checkbox", checked: true, disabled: true }),
            h("span", { class: "lsp-server-name" }, s.name),
            h("code", { class: "code-inline" }, s.id),
            h(LspScopeBadge, { server: s }),
            statusBadge,
          ]),
          h("div", { class: "lsp-server-meta" }, [
            h("span", { class: "lsp-exts" }, s.extensions.join(" ")),
            s.installHint
              ? h("span", { class: "lsp-install-hint" }, [
                  h("span", { class: "lsp-install-hint-text", title: s.installHint }, s.installHint),
                  h("button", {
                    class: "copy-btn",
                    title: "Copy install command",
                    onClick: () => {
                      api.postMessage({ type: "copy_text", text: s.installHint! });
                    },
                  }, "Copy"),
                ])
              : null,
            !s.builtin
              ? h("button", {
                  class: "secondary link-btn",
                  disabled: !enabled,
                  onClick: () => removeCustom(s.id),
                }, "Remove")
              : null,
          ]),
          s.status === "error" && s.error
            ? h("pre", { class: "lsp-server-error" }, s.error)
            : null,
        ]);
      }),
    ),

    adding
      ? h("div", { class: "add-provider" }, [
          h("label", { class: "setting-label" }, "Server id (lowercase)"),
          h("input", {
            type: "text", class: "add-input", placeholder: "my-lsp", value: newId,
            onInput: (e: Event) => setNewId((e.target as HTMLInputElement).value),
          }),
          h("label", { class: "setting-label" }, "Command and arguments"),
          h("input", {
            type: "text", class: "add-input",
            placeholder: "npx -y my-language-server --stdio", value: newCommand,
            onInput: (e: Event) => setNewCommand((e.target as HTMLInputElement).value),
          }),
          h("label", { class: "setting-label" }, "File extensions (comma or space separated)"),
          h("input", {
            type: "text", class: "add-input", placeholder: ".ts, .tsx", value: newExtensions,
            onInput: (e: Event) => setNewExtensions((e.target as HTMLInputElement).value),
          }),
          h("label", { class: "setting-label" }, "Environment variables (KEY=VALUE, one per line, optional)"),
          h("textarea", {
            class: "jsonc-editor small", value: newEnv, spellcheck: false,
            onInput: (e: Event) => setNewEnv((e.target as HTMLTextAreaElement).value),
          }),
          h("label", { class: "setting-label" }, "Initialization options as JSON (optional)"),
          h("textarea", {
            class: "jsonc-editor small", value: newInit, spellcheck: false,
            placeholder: '{ "preferences": { "quoteStyle": "double" } }',
            onInput: (e: Event) => setNewInit((e.target as HTMLTextAreaElement).value),
          }),
          formError ? h("p", { class: "setting-error" }, formError) : null,
          h("div", { class: "add-actions" }, [
            h("button", { onClick: submitCustom }, "Add server"),
            h("button", { class: "secondary", onClick: resetForm }, "Cancel"),
          ]),
        ])
      : h("button", {
          class: "secondary add-provider-btn", disabled: !enabled,
          onClick: () => { setAdding(true); setFormError(""); },
        }, "+ Add custom language server"),
  ]);
}

/** LSP 来源徽标：内置未覆盖=builtin；自定义/被覆盖按 scope 显示 user/project。 */
function LspScopeBadge({ server }: { server: LspServerView }) {
  const scope = server.scope ?? (server.builtin ? "builtin" : "project");
  if (scope === "builtin") return h("span", { class: "badge subtle" }, "builtin");
  if (scope === "user") {
    return h("span", { class: server.builtin ? "badge scope-user" : "badge scope-user" },
      server.builtin ? "user override" : "user");
  }
  return h("span", { class: "badge scope-project" }, server.builtin ? "project override" : "project");
}
