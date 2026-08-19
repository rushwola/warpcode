import type { PermissionPolicy, ResolvedPermissionRule } from "./types.js";

/**
 * v0.5 的内置默认权限策略。
 *
 * 没有 `.warpcode/config.json` 时使用这份策略，保证 Warpcode 开箱即用且默认安全。
 */
const DEFAULT_RULES: ResolvedPermissionRule[] = [
  { tool: "read_file", behavior: "allow", source: "default" },
  { tool: "list_files", behavior: "allow", source: "default" },
  { tool: "glob", behavior: "allow", source: "default" },
  { tool: "grep", behavior: "allow", source: "default" },
  { tool: "edit_file", behavior: "confirm", source: "default" },
  { tool: "write_file", behavior: "confirm", source: "default" },
  /** v0.12：长期记忆写入会影响后续会话，默认必须确认。 */
  { tool: "write_memory", behavior: "confirm", source: "default" },
  /** v0.5 尚未实现 bash tool，但先预留权限策略位置，供 v0.6 接入。 */
  { tool: "bash", behavior: "confirm", source: "default" },
  /** v0.6.1 网络检索工具：默认需要确认，避免无授权联网和信息外泄。 */
  { tool: "web_search", behavior: "confirm", source: "default" },
  { tool: "web_fetch", behavior: "confirm", source: "default" },
  /**
   * v1.1 LSP 语义查询：虽然是只读的，但首次调用会 spawn language server 并扫描整个
   * 项目（属项目级读取），因此单独确认，不走只读工具的默认 allow。用户在卡片里确认后，
   * 配置规则可改为 allow。
   */
  { tool: "lsp", behavior: "confirm", source: "default" },
];

export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = {
  mode: "default",
  rules: DEFAULT_RULES,
};
