/**
 * MCP elicitation 表单（v1.0，spec §16）。
 *
 * 当 MCP server 反向请求 `elicitation/create` 时，runtime 发 mcpElicitationRequested，
 * host 把规范化后的字段（string/number/boolean/enum/json）以 mcp_elicitation 消息推到
 * webview；本组件在输入区上方内联渲染表单。用户 Accept 时把 UI 字符串值按字段类型 coerce
 * 回 JSON（runtime 侧也会再 coerce 一次，这里做第一道）；Decline/Cancel 直接回传动作。
 *
 * 嵌套对象已在内核降级为 json 文本域；不尝试渲染任意深层 schema。
 */
import { h } from "preact";
import { useState } from "preact/hooks";
import type { McpElicitationRequest, McpElicitationField } from "../../../../runtime/types.js";
import { vscode as getApi } from "../lib/vscode.js";

const api = getApi();

export function McpElicitationForm({
  request,
  onClose,
}: {
  request: McpElicitationRequest;
  onClose: () => void;
}) {
  // 每个字段的 UI 字符串值（checkbox 是 boolean）。number/enum/json 都先以字符串持有，提交时 coerce。
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
    const init: Record<string, string | boolean> = {};
    for (const f of request.fields) {
      init[f.name] = f.type === "boolean" ? Boolean(f.default) : (f.default != null ? String(f.default) : "");
    }
    return init;
  });

  const set = (name: string, value: string | boolean) =>
    setValues((prev) => ({ ...prev, [name]: value }));

  const respond = (msg: Record<string, unknown>) => {
    api.postMessage(msg);
    onClose();
  };

  const accept = () => {
    const content: Record<string, unknown> = {};
    for (const f of request.fields) {
      const raw = values[f.name];
      if (f.type === "boolean") {
        content[f.name] = raw === true;
        continue;
      }
      const str = typeof raw === "string" ? raw : "";
      if (str === "" && !f.required) continue;
      if (str === "" && f.required) {
        // 必填缺失：不提交（runtime 会兜底，但这里给个视觉提示更稳妥）。
        alert(`"${f.label}" is required.`);
        return;
      }
      const coerced = coerceForField(f, str);
      if (coerced instanceof Error) {
        alert(`${f.label}: ${coerced.message}`);
        return;
      }
      content[f.name] = coerced;
    }
    respond({
      type: "mcp_elicitation_response",
      requestId: request.requestId,
      response: { action: "accept", values: content },
    });
  };

  return h("div", { class: "mcp-elicitation" }, [
    h("div", { key: "title", class: "mcp-elicitation-title" }, [
      h("strong", null, request.title),
      h("span", { class: "badge subtle", style: "margin-left:6px" }, request.serverId),
    ]),
    request.message ? h("div", { key: "msg", class: "mcp-elicitation-msg" }, request.message) : null,
    h("div", { key: "fields", class: "mcp-elicitation-fields" },
      request.fields.map((f) => renderField(f, values[f.name], (v) => set(f.name, v)))),
    h("div", { key: "actions", class: "mcp-elicitation-actions" }, [
      h("button", { key: "accept", onClick: accept }, "Submit"),
      h("button", {
        key: "decline", class: "secondary",
        onClick: () => respond({ type: "mcp_elicitation_response", requestId: request.requestId, response: { action: "decline" } }),
      }, "Decline"),
      h("button", {
        key: "cancel", class: "secondary",
        onClick: () => respond({ type: "mcp_elicitation_response", requestId: request.requestId, response: { action: "cancel" } }),
      }, "Cancel"),
    ]),
  ]);
}

function renderField(
  f: McpElicitationField,
  value: string | boolean | undefined,
  set: (v: string | boolean) => void,
) {
  const label = h("label", { class: "setting-label", for: `el-${f.name}` }, [
    f.label,
    f.required ? h("span", { style: "color:var(--error)" }, " *") : null,
  ]);
  const desc = f.description
    ? h("div", { class: "setting-note" }, f.description)
    : null;

  let control;
  if (f.type === "boolean") {
    control = h("input", {
      id: `el-${f.name}`, type: "checkbox", checked: value === true,
      onChange: (e: Event) => set((e.target as HTMLInputElement).checked),
    });
  } else if (f.type === "enum") {
    control = h("select", {
      id: `el-${f.name}`, value: typeof value === "string" ? value : "",
      onChange: (e: Event) => set((e.target as HTMLSelectElement).value),
    }, [
      h("option", { value: "" }, "—"),
      ...(f.enumValues ?? []).map((v) => h("option", { value: v }, v)),
    ]);
  } else if (f.type === "json") {
    control = h("textarea", {
      id: `el-${f.name}`, class: "jsonc-editor", style: "min-height:80px",
      value: typeof value === "string" ? value : "",
      placeholder: "{}",
      onInput: (e: Event) => set((e.target as HTMLTextAreaElement).value),
    });
  } else {
    control = h("input", {
      id: `el-${f.name}`, type: f.type === "number" ? "number" : "text",
      value: typeof value === "string" ? value : "",
      onInput: (e: Event) => set((e.target as HTMLInputElement).value),
    });
  }

  return h("div", { key: f.name, class: "mcp-elicitation-field" }, [label, control, desc]);
}

/** 把 UI 字符串按字段类型 coerce 回 JSON 值；非法时返回 Error 供提示。 */
function coerceForField(f: McpElicitationField, raw: string): unknown | Error {
  switch (f.type) {
    case "number": {
      const n = Number(raw);
      return Number.isFinite(n) ? n : new Error(`"${raw}" is not a number`);
    }
    case "json": {
      try {
        return JSON.parse(raw);
      } catch (err) {
        return new Error(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    case "enum":
    case "string":
    default:
      return raw;
  }
}
