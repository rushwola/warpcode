/**
 * LSP controller 窄接口（v1.1.1 动态开关重构）。
 *
 * 把"工具/诊断回调"与"具体的 LspManager 实例"解耦：reloadFromConfig 会用新 manager
 * 替换旧 manager（旧的被 dispose），工具不能长期捕获某个 manager 实例。改为捕获一个长
 * 生命周期的 controller，每次调用惰性 getManager()，从而在不重建 runtime 的前提下切换
 * 底层 manager、乃至在总开关关闭时返回 null（让 lsp 工具整体不可用）。
 *
 * 由 runtime 层的 LspService 实现；内核工具经此窄接口访问 manager，不感知 runtime 概念。
 */
import type { LspManager } from "./manager.js";

export interface LspController {
  /**
   * 返回当前启用的 manager；总开关关闭（features.lsp=false）时返回 null。
   * 调用方应在每次工具调用/诊断回调时重新读取，不要缓存返回值。
   */
  getManager(): LspManager | null;
  /**
   * v1.2.2：把 reference absDir 加入 manager roots（multi-root LSP workspaceFolders）。
   *
   * ReferenceNavigationService.attach() 调用；不重建已有 client——新开 client 用新
   * roots，已有 client 的 `(root, serverId)` cache key 仍命中（移除前不失效）。
   *
   * 可选实现——测试或 LSP 关闭场景下可不提供（参考 nav service 实现）。
   */
  addRoot?(absDir: string): void;
  /**
   * v1.2.2：从 manager roots 移除 reference。**不**杀 client，cache 保留。
   * detach() 后该 client 不会再被新请求命中；下次同 absDir 重新 attach 时复用同一 client。
   */
  removeRoot?(absDir: string): void;
}
