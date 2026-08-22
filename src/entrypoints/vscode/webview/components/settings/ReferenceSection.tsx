/**
 * v1.2.2 reference 设置面板子区。
 *
 * 嵌入 FeaturesTab 底部（stage §11.1 设计），不复用 LSP/MCP 的"独立 tab"模式——
 * 配置复杂度低于它们（不需要 per-server 行），子区即可。
 *
 * 功能：
 * - 拉取当前已挂载 reference 列表（通过 references_list 消息）
 * - 订阅 references_list 推送自动刷新
 * - 列表渲染：name / type / path / description / 状态徽标
 * - Add / Remove / Refresh 操作经 webview→host postMessage 转发
 */
import { h } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";

import { vscode as getApi } from "../../lib/vscode.js";
import { useConfigState } from "./shared.js";

const api = getApi();

/** reference name 必须匹配（与 src/config/types.ts REFERENCE_NAME_PATTERN 一致）。 */
const NAME_RE = /^[a-z][a-z0-9-]*$/;

type ReferenceStateView = {
  name: string;
  type: "local" | "git";
  displayPath: string;
  description: string | null;
  status:
    | "ready"
    | "loading"
    | { kind: "error"; message: string }
    | { kind: "behind"; commits: number };
  origin?: { url: string; branch: string };
};

export function ReferenceSection() {
  const { state } = useConfigState();
  const [refs, setRefs] = useState<ReferenceStateView[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [addError, setAddError] = useState("");
  const [busy, setBusy] = useState(false);

  const enabled = state.features.references;

  // 订阅 references_list + 拉取初始快照；并订阅 config_error 以显示添加失败原因。
  useEffect(() => {
    if (!enabled) return;
    api.postMessage({ type: "references_list" });
    const handler = (event: MessageEvent) => {
      const msg = event.data;
      if (msg.type === "references_list") {
        setRefs(msg.references);
      } else if (msg.type === "config_error") {
        // runtime-host 写 config 失败（schema 拒绝、文件权限等）→ 显示给用户
        setAddError(msg.message);
        setBusy(false);
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [enabled]);

  const handleAdd = useCallback(async (input: {
    name: string;
    type: "local" | "git";
    path?: string;
    url?: string;
    branch?: string;
    description?: string;
  }) => {
    setAddError("");
    setBusy(true);
    api.postMessage({ type: "references_add", payload: input });
    // 不立即关闭表单：等 referencesChanged 推送（runtime-host 在 addReference 完成后
    // emit referencesChanged → 我们收到 references_list 推送，校验新增项出现后再关闭）。
    // 兜底：如果 3s  内没收到推送，提示用户看错误。
    setTimeout(() => {
      setBusy((prev) => {
        if (prev) setAddError("保存超时，请检查 warpcode.jsonc 权限或重试");
        return false;
      });
    }, 3000);
  }, []);

  // 检测：refs 变化后清掉 busy 状态。
  useEffect(() => {
    setBusy(false);
    setShowAdd(false);
    setAddError("");
  }, [refs.length]);

  const handleRemove = useCallback((name: string) => {
    api.postMessage({ type: "references_remove", name });
  }, []);

  const handleRefresh = useCallback((name?: string) => {
    api.postMessage({ type: "references_refresh", name });
  }, []);

  if (!enabled) {
    return h(
      "div",
      { class: "reference-section disabled" },
      h("p", { class: "hint" },
        "跨项目 reference 已关闭。在上方「References」开关启用后，此处显示已挂载的 reference 列表。"),
    );
  }

  return h(
    "div",
    { class: "reference-section" },
    h("div", { class: "row" },
      h("span", { class: "label" }, "已挂载 reference"),
      h("span", { class: "spacer" }),
      h("button", { onClick: () => handleRefresh() }, "Refresh all"),
      h("button", { onClick: () => setShowAdd((v) => !v) }, showAdd ? "取消" : "+ Add"),
    ),
    showAdd && h(AddReferenceForm, { onSubmit: handleAdd, error: addError, busy }),
    refs.length === 0
      ? h("p", { class: "hint" }, "暂无 reference。点击 + Add 配置 local 路径或 git URL。")
      : h(
          "ul",
          { class: "reference-list" },
          refs.map((r) => h(ReferenceRow, { key: r.name, item: r, onRemove: handleRemove, onRefresh: handleRefresh })),
        ),
    h(
      "p",
      { class: "hint" },
      "Reference 是只读的：写工具（edit_file / write_file / bash 写）会被 PermissionGate 硬拒绝，",
      "且任何 PermissionMode（包括 bypassPermissions）都不能放行。",
    ),
  );
}

function ReferenceRow({
  item,
  onRemove,
  onRefresh,
}: {
  // ⚠️ 不要把 prop 命名 `ref`：Preact 把 `ref` 当成 DOM ref（h(Component, { ref }) 会被拦截，
  // 组件内部解构到的 ref 是 undefined，访问 .status 直接抛错）。
  item: ReferenceStateView;
  onRemove: (name: string) => void;
  onRefresh: (name?: string) => void;
}) {
  const status = formatStatus(item.status);
  return h(
    "li",
    { class: "reference-row" },
    h("div", { class: "row-main" },
      h("strong", null, item.name),
      h("span", { class: "badge subtle" }, item.type === "local" ? "local" : `git @ ${item.origin?.branch ?? "main"}`),
      h("span", { class: "status", "data-status": status.kind }, status.label),
    ),
    h("div", { class: "row-path" }, item.displayPath),
    item.description && h("div", { class: "row-desc" }, item.description),
    h("div", { class: "row-actions" },
      h("button", { onClick: () => onRefresh(item.name) }, "Refresh"),
      h("button", { class: "danger", onClick: () => onRemove(item.name) }, "Remove"),
    ),
  );
}

function AddReferenceForm({
  onSubmit,
  error,
  busy,
}: {
  onSubmit: (input: {
    name: string;
    type: "local" | "git";
    path?: string;
    url?: string;
    branch?: string;
    description?: string;
  }) => void;
  error: string;
  busy: boolean;
}) {
  const [type, setType] = useState<"local" | "git">("local");
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const [description, setDescription] = useState("");

  // client-side 校验：name 必填且匹配 NAME_RE；local 必填 path；git 必填 url。
  const trimmedName = name.trim();
  const nameValid = NAME_RE.test(trimmedName);
  const pathValid = type === "local" ? path.trim().length > 0 : url.trim().length > 0;
  const submitDisabled = busy || !nameValid || !pathValid;

  // inline 错误（与后端 schema 一致）
  const nameHint = trimmedName === "" ? "" : nameValid ? "" : "Name 必须是 kebab-case（小写字母/数字/连字符）";
  const pathHint = pathValid ? "" : (type === "local" ? "请填写 path" : "请填写 url");

  // 按钮 hover tooltip：让 disabled 按钮也能讲清"为啥不能点"。title 触发 native tooltip，
  // 即便 .hint 被滚动条挡到也能看到——避免用户误以为按钮坏了。
  const disabledReason = busy
    ? "Saving..."
    : !nameValid
      ? (trimmedName === "" ? "Name 不能为空" : nameHint)
      : !pathValid
        ? pathHint
        : "";

  const handleSubmit = (ev: Event) => {
    ev.preventDefault();
    if (submitDisabled) return;
    onSubmit({
      name: trimmedName,
      type,
      ...(type === "local" ? { path: path.trim() } : { url: url.trim(), branch: branch.trim() || "main" }),
      ...(description.trim() ? { description: description.trim() } : {}),
    });
    // 不立即清空字段——busy 期间用户看到正在保存，成功后 useEffect 会关掉表单。
    // 若保存失败（busy=true 持续 3s）→ setAddError 显示后端错误。
  };

  return h(
    "form",
    { class: "add-reference-form", onSubmit: handleSubmit },
    error && h("p", { class: "error" }, error),
    h("div", { class: "row" },
      h("label", null, "类型 "),
      h("select", { value: type, onChange: (e: Event) => setType((e.target as HTMLSelectElement).value as "local" | "git") },
        h("option", { value: "local" }, "Local path"),
        h("option", { value: "git" }, "Git URL"),
      ),
    ),
    h("div", { class: "row" },
      h("label", null, "Name "),
      h("input", { type: "text", value: name, onInput: (e: Event) => setName((e.target as HTMLInputElement).value), placeholder: "kebab-case, e.g. shared-sdk" }),
    ),
    nameHint && h("p", { class: "hint warn" }, nameHint),
    type === "local"
      ? h("div", { class: "row" },
          h("label", null, "Path "),
          h("input", { type: "text", value: path, onInput: (e: Event) => setPath((e.target as HTMLInputElement).value), placeholder: "/absolute/or/relative/path" }),
        )
      : h("div", { class: "row" },
          h("label", null, "URL "),
          h("input", { type: "text", value: url, onInput: (e: Event) => setUrl((e.target as HTMLInputElement).value), placeholder: "https://github.com/org/repo.git" }),
        ),
    pathHint && h("p", { class: "hint warn" }, pathHint),
    type === "git" && h("div", { class: "row" },
      h("label", null, "Branch "),
      h("input", { type: "text", value: branch, onInput: (e: Event) => setBranch((e.target as HTMLInputElement).value) }),
    ),
    h("div", { class: "row" },
      h("label", null, "Description "),
      h("input", { type: "text", value: description, onInput: (e: Event) => setDescription((e.target as HTMLInputElement).value), placeholder: "optional" }),
    ),
    h("button", { type: "submit", disabled: submitDisabled, title: submitDisabled ? disabledReason : "Add this reference" }, busy ? "Saving..." : "Add reference"),
  );
}

function formatStatus(s: ReferenceStateView["status"]): { kind: string; label: string } {
  if (s === "ready") return { kind: "ready", label: "✓ ready" };
  if (s === "loading") return { kind: "loading", label: "… loading" };
  if (typeof s === "object" && s.kind === "error") return { kind: "error", label: `⚠ failed: ${s.message}` };
  if (typeof s === "object" && s.kind === "behind") return { kind: "behind", label: `⟳ behind ${s.commits} commits` };
  return { kind: "unknown", label: "?" };
}