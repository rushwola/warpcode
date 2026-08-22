/**
 * 功能 tab（v1.1.1 新增）：feature 开关 + 默认权限模式。
 *
 * 从原 Advanced 区拆出——这些是普通用户会调的行为设置，不应藏在 JSONC 编辑器里。
 * 五个 feature 开关（memory/todo/hooks/projectInstructions/webSearch）写 features.<name>；
 * LSP 总开关不在这里（它属于 LSP tab，与逐 server 列表在一起）。
 * 默认权限模式写 permissions.defaultMode（五个值）。permissions.modes.<mode>.rules
 * 是高级规则编排，不在本 tab 表单化（需要时去配置文件 tab 手写 JSONC）。
 *
 * 所有写入都经 update_config_field（默认 project 层），host 会 dispose runtime，
 * 下一条消息以新配置重建。
 */
import { h } from "preact";
import type { PermissionMode } from "../../../../../runtime/types.js";
import { vscode as getApi } from "../../lib/vscode.js";
import { SaveNotes, useConfigState, type FeaturesState } from "./shared.js";
import { ReferenceSection } from "./ReferenceSection.js";

const api = getApi();

/** 可在 UI 切换的 feature（不含 lsp——它在 LSP tab 与逐 server 列表在一起）。 */
const FEATURES: Array<{ key: keyof FeaturesState; label: string; hint: string }> = [
  { key: "memory", label: "Auto-memory", hint: "AI 提议、用户确认的项目本地长期记忆" },
  { key: "todo", label: "Todo 任务清单", hint: "模型用 update_todo 跟踪多步任务进度" },
  { key: "hooks", label: "Hooks 生命周期扩展", hint: "执行 .warpcode/hooks.json（需信任）" },
  { key: "projectInstructions", label: "项目指令 (AGENTS.md)", hint: "自动加载仓库/父目录/全局指令" },
  { key: "webSearch", label: "网络检索", hint: "注册 web_search/web_fetch（需另配检索服务 key）" },
  // v1.2 项目导航三开关。与前五个不同：这三个热生效（host 调 ProjectNavigationService
  // 的 reloadFromConfig，不 dispose runtime），其余仍走"下一条消息生效"。
  { key: "projectIndex", label: "文件索引 (find_file)", hint: "模糊文件名查找 + frecency/mtime 排序（热生效）" },
  { key: "projectOverview", label: "项目全貌 (project_overview)", hint: "首轮静态段 + 主动查询项目类型/规模/git（热生效）" },
  { key: "lspDiagnostics", label: "LSP 诊断查询", hint: "lsp_diagnostics 工具 + 每轮 workspace 错误段（热生效）" },
  // v1.2.2 reference 跨项目挂载（实验性，默认关闭）。在 ReferenceSection 渲染管理子区。
  { key: "references", label: "References 跨项目", hint: "挂载本地路径或 git 仓库作为只读 reference（实验性）" },
];

/** 权限模式五种取值；plan 是只读模式，bypassPermissions 跳过除高危外所有确认。 */
const MODES: Array<{ value: PermissionMode; label: string; hint: string }> = [
  { value: "default", label: "Default", hint: "写操作/命令按需确认" },
  { value: "acceptEdits", label: "Accept edits", hint: "自动放行文件编辑，命令仍确认" },
  { value: "plan", label: "Plan", hint: "只读规划，不做任何改动" },
  { value: "bypassPermissions", label: "Bypass permissions", hint: "跳过确认（高危命令仍硬拒绝）" },
  { value: "dontAsk", label: "Don't ask", hint: "非只读动作一律拒绝，不弹确认" },
];

export function FeaturesTab() {
  const { state, saved, error, setError } = useConfigState();

  const toggleFeature = (key: keyof FeaturesState, value: boolean) => {
    setError("");
    api.postMessage({ type: "update_config_field", scope: "project", path: ["features", key], value });
  };

  const setMode = (mode: PermissionMode) => {
    setError("");
    api.postMessage({ type: "update_config_field", scope: "project", path: ["permissions", "defaultMode"], value: mode });
  };

  return h("div", { class: "settings-body" }, [
    h(SaveNotes, { saved, error }),

    h("section", { class: "settings-card" }, [
      h("h3", null, "功能开关"),
      h("p", { class: "setting-note" },
        "这些设置写入项目 warpcode.jsonc。前五个下一条消息生效；v1.2 项目导航三个开关即时生效（不重建会话）。"),
      ...FEATURES.map((f) =>
        h("label", { key: f.key, class: "feature-row" }, [
          h("input", {
            type: "checkbox",
            checked: state.features[f.key],
            onChange: (e: Event) => toggleFeature(f.key, (e.target as HTMLInputElement).checked),
          }),
          h("span", { class: "feature-text" }, [
            h("span", { class: "feature-label" }, f.label),
            h("span", { class: "feature-hint" }, f.hint),
          ]),
        ]),
      ),
      state.features.webSearch
        ? h("p", { class: "setting-note feature-websearch-note" },
            "网络检索已启用：请确认已在 Credentials 配置检索服务（Tavily）的 key。")
        : null,
    ]),

    h("section", { class: "settings-card" }, [
      h("h3", null, "默认权限模式"),
      h("p", { class: "setting-note" },
        "新会话启动时使用的权限模式；会话中仍可在输入框切换。项目级配置整体替换全局级（不做规则深合并）。"),
      h("div", { class: "mode-radio-group" },
        MODES.map((m) =>
          h("label", { key: m.value, class: "mode-radio" }, [
            h("input", {
              type: "radio",
              name: "default-permission-mode",
              checked: state.permissionMode === m.value,
              onChange: () => setMode(m.value),
            }),
            h("span", { class: "mode-radio-text" }, [
              h("span", { class: "mode-radio-label" }, m.label),
              h("span", { class: "mode-radio-hint" }, m.hint),
            ]),
          ]),
        ),
      ),
    ]),

    // v1.2.2 reference 管理子区（紧跟权限模式卡片下方）。开启 features.references 后
    // 显示可挂载列表 + Add/Remove/Refresh 操作；关闭时显示降级提示。
    h("section", { class: "settings-card" }, [
      h("h3", null, "References 跨项目"),
      h(ReferenceSection, null),
    ]),
  ]);
}
