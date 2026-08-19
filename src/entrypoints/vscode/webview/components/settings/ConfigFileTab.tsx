/**
 * 配置文件 tab（v1.1.1 配置页统一）：JSONC 裸编辑器（高级逃生舱）。
 *
 * 从原 SettingsPage 的 Advanced (JSONC) 模式拆出并独立成 tab：这里没有 Simple/Advanced
 * 切换——本 tab 就是纯文本编辑。可在 project（.warpcode/warpcode.jsonc，可提交）和
 * user（~/.warpcode/warpcode.jsonc，跨项目个人）两层之间切换，实时校验（带 JSON path），
 * 空文件可一键从模板生成。
 *
 * 保存后 host dispose runtime 重建（mcp.* 段热重载，不影响其他连接）。
 */
import { h } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { vscode as getApi } from "../../lib/vscode.js";
import type { HostToWebviewMessage } from "../../runtime-host.js";
import { useConfigState, type ValidationError } from "./shared.js";

const api = getApi();

export function ConfigFileTab() {
  const { state, error, setError } = useConfigState();
  const [rawText, setRawText] = useState("");
  const [rawPath, setRawPath] = useState("");
  const [rawScope, setRawScope] = useState<"project" | "global">("project");
  const [errors, setErrors] = useState<ValidationError[]>([]);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 按当前 rawScope 加载对应层级原文；只接受当前 scope 的回包，避免切换竞态。
  useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      if (msg.type === "raw_config" && msg.scope === rawScope) {
        setRawText(msg.text);
        setRawPath(msg.path);
      } else if (msg.type === "config_validation") {
        setErrors(msg.errors);
      }
    };
    window.addEventListener("message", handler);
    api.postMessage({ type: "read_raw_config", scope: rawScope });
    return () => window.removeEventListener("message", handler);
  }, [rawScope]);

  // 写操作成功后重新读取当前层级原文（新建模板后立即显示内容）。
  useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      if (event.data.type === "config_saved") {
        setErrors([]);
        api.postMessage({ type: "read_raw_config", scope: rawScope });
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [rawScope]);

  // 实时校验（防抖 300ms）。
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      api.postMessage({ type: "validate_config", text: rawText });
    }, 300);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [rawText]);

  const saveRaw = () => {
    if (errors.length > 0) { setError("Fix validation errors before saving."); return; }
    setError("");
    api.postMessage({ type: "write_raw_config", scope: rawScope, text: rawText });
  };

  const initTemplate = () => {
    api.postMessage({ type: "init_config", global: rawScope === "global", force: false });
  };

  const switchRawScope = (scope: "project" | "global") => {
    if (scope === rawScope) return;
    setRawScope(scope);
    setRawText("");
    setRawPath("");
    setErrors([]);
    setError("");
  };

  const scopeLabel = useCallback(
    (scope: "project" | "global") => (scope === "global" ? "User (global)" : "Project"),
    [],
  );

  return h("div", { class: "settings-body config-file-tab" }, [
    h("p", { class: "setting-note" },
      "直接编辑 warpcode.jsonc。project 层可提交、全队共享；user 层在 ~/.warpcode，跨项目生效且不进 git。合并顺序 catalog → user → project → env。"),

    error ? h("p", { class: "setting-error" }, error) : null,

    h("div", { class: "mode-toggle" }, [
      h("button", {
        class: rawScope === "project" ? "" : "secondary",
        onClick: () => switchRawScope("project"),
      }, "Project"),
      h("button", {
        class: rawScope === "global" ? "" : "secondary",
        onClick: () => switchRawScope("global"),
      }, "User (global)"),
    ]),

    rawScope === "global"
      ? h("p", { class: "setting-note" },
          "User config at ~/.warpcode/warpcode.jsonc applies to all projects and is not committed. Project config overrides it.")
      : null,

    h("label", { class: "setting-label" }, `Editing ${rawPath || "warpcode.jsonc"}`),
    !rawText
      ? h("div", { class: "empty-config" }, [
          h("p", null, `No ${rawScope === "global" ? "user" : "project"} config file yet.`),
          h("button", { onClick: initTemplate }, "Create from template"),
        ])
      : h("textarea", {
          class: "jsonc-editor jsonc-editor-large",
          value: rawText,
          spellcheck: false,
          onInput: (e: Event) => setRawText((e.target as HTMLTextAreaElement).value),
        }),
    errors.length > 0
      ? h("ul", { class: "validation-errors" },
          errors.map((e) => h("li", { key: e.path || e.message }, `${e.path ? e.path + ": " : ""}${e.message}`)),
        )
      : null,
    h("div", { class: "config-file-actions" }, [
      h("button", { onClick: saveRaw, disabled: errors.length > 0 || !rawText },
        `Save ${scopeLabel(rawScope).toLowerCase()} config`),
    ]),

    h("p", { class: "setting-note" }, [
      rawScope === "global" ? "User" : "Project", " config path: ",
      h("code", { class: "code-inline" },
        rawScope === "global" ? state.globalConfigPath : state.projectConfigPath || "(uncreated)"),
    ]),
  ]);
}
