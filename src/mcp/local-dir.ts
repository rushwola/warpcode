/**
 * `.warpcode/local/` 目录防护（spec §5.2）。
 *
 * 这个目录存放 MCP 的本机专属状态（mcp-trust.json 指纹、mcp-state.json 开关），
 * 属于"这台机器、这个用户"的数据，**绝不应该提交**——信任决定跟人走，跟仓库走会让
 * 一个被信任的恶意 server 在所有协作者机器上自动连接。
 *
 * 仓库自身的 .gitignore 通常已忽略整个 .warpcode/，但用户项目可能只提交其中的
 * warpcode.jsonc / AGENTS.md 而放开其他文件。这里在首次写 local/ 时落一个
 * `.gitignore`（内容 `*`）作为第二道防线：即使上层 .gitignore 没覆盖，git 也会
 * 忽略该目录下所有内容。写入失败不抛错——这是尽力而为的加固，不能因为写不了
 * .gitignore 就阻止信任/状态本身的写入。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * 确保 `.warpcode/local/.gitignore` 存在且忽略目录内全部内容。
 * 幂等：已存在时不重写。
 */
export function ensureLocalDirGitIgnored(localDir: string): void {
  try {
    mkdirSync(localDir, { recursive: true });
    const gitignore = join(localDir, ".gitignore");
    if (!existsSync(gitignore)) {
      writeFileSync(gitignore, "# Warpcode 本机状态（MCP 信任/开关），勿提交\n*\n", "utf8");
    }
  } catch {
    // 尽力而为：无法写 .gitignore 不影响主流程。
  }
}
