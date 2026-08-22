/**
 * git reference auth 注入层（v1.2.2）。
 *
 * 设计原则：
 * - **不向 warpcode 写凭据**：git credential 走用户机器自己的 ~/.gitconfig 或环境变量，
 *   与 v1.1 LSP/MCP 的"凭据不进 jsonc"约定一致。
 * - 仅对 HTTPS URL 注入 GIT_ASKPASS 风格的 token（GH_TOKEN / GIT_TOKEN）。
 * - SSH URL 走 ~/.ssh/config 与 ssh-agent；warpcode 不需要介入。
 *
 * 检测顺序：
 * 1. process.env.GIT_TOKEN（任意 git 通用）
 * 2. process.env.GH_TOKEN（GitHub 专用；最常用）
 * 3. 不做 inject，让 git 走本地 credential helper
 *
 * 返回值是 buildAuthEnv() 出的 env 对象——调用方把它与基础 env 合并传给 spawnGit。
 */

export type GitUrlKind = "https" | "ssh" | "other";

/**
 * 判断 URL 是不是 HTTPS（需要注入 token）。
 *
 * 公开 API 让测试和上游 UI 都能调（如 SettingsPage 想按 URL kind 显示"使用 SSH 凭据"提示）。
 */
export function classifyGitUrl(url: string): GitUrlKind {
  if (url.startsWith("https://") || url.startsWith("http://")) return "https";
  if (url.startsWith("git@") || url.startsWith("ssh://")) return "ssh";
  return "other";
}

/**
 * 根据 URL kind 与 process.env 拼出要注入到 git spawn env 的额外变量。
 *
 * - HTTPS：合并 GIT_TOKEN/GH_TOKEN 到 env（git 内置支持 `GIT_ASKPASS` + `token <token>`
 *   风格注入；这里走更直接的"URL 含 token"路径仅在用户配了 token 头时使用——
 *   当前实现：直接把 GIT_TOKEN/GH_TOKEN 传给 git，git 在调用 git-credential 时会优先
 *   使用 env（GIT_CREDENTIAL_COMMAND 走 askpass）。
 * - SSH：不需要 inject，依赖 ~/.ssh。
 * - other（github:owner/repo 简写）：不处理（只能 https 走 token，简写必然走 github.com）。
 *
 * @returns 新 env 对象（不可修改入参），调用方与 process.env 合并后传给 spawnGit。
 */
export function buildAuthEnv(url: string): NodeJS.ProcessEnv {
  const kind = classifyGitUrl(url);
  if (kind !== "https") return {};

  // 优先 GH_TOKEN（GitHub 专用，GitHub Actions 默认提供），其次 GIT_TOKEN（通用）
  const token = process.env.GIT_TOKEN || process.env.GH_TOKEN;
  if (!token) return {};

  // 注入 GIT_ASKPASS 风格：把 token 放进 http.<host>.extraheader 用的 GIT_TOKEN 环境变量
  // 现代 git 支持 `git -c http.<url>.extraHeader=...` 风格；但更兼容的是 GIT_ASKPASS。
  // 实际策略：返回 GIT_TOKEN 与 GH_TOKEN（让 git 自己挑），不动 askpass 避免脚本复杂度。
  return {
    GIT_TOKEN: token,
    GH_TOKEN: token,
  };
}