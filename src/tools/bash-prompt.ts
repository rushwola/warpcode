/**
 * bash 工具的描述和使用教育文案。
 *
 * v0.10 Git Workflow 新增：类比 src/todo/prompt.ts 的模式，把 bash 工具的"使用手册"
 * 写在 tool description 里（而不是全局 System Prompt）。模型在看 tool schema 时注意力最集中，
 * 放在这里教育效果最好，也和 v0.9 update_todo 工具的教育位置一致。
 *
 * 设计原则：
 * - **专用工具优先**：read_file / glob / grep / edit_file / write_file / update_todo 能做的事，
 *   不要用 bash 模拟。bash 只在专用工具做不到时用（跑测试、构建、git 操作、包管理）。
 * - **风险分级透明**：告诉模型哪些命令自动放行、哪些需要确认、哪些会被拒绝，
 *   让它学会主动选择低摩擦的命令。
 * - **Git 工作流教育**：Git Safety Protocol（红线）→ Commit 步骤 → Push 步骤 → PR 步骤。
 * - **gh CLI 渐进式指引**：description 根据运行时检测结果动态拼接，装了 gh 才教 gh pr create。
 *
 * 参考 Claude Code 的 BashTool/prompt.ts 成熟实践（安全协议 + 编号步骤 + HEREDOC 示例 + 并行命令指引）。
 */

/**
 * 短描述。模型在 tool schema 列表里最先看到这段，简明说清用途。
 */
export const BASH_TOOL_SHORT_DESCRIPTION = `在工作区根目录执行 shell 命令并返回输出。专用工具做不到的事（跑测试、构建、git 操作、包管理）才用 bash。`;

/**
 * bash 工具的基础描述（始终包含，不随 capabilities 变化）。
 *
 * 讲清三件事：和专用工具的关系、风险分级与自动放行规则、通用使用规则。
 */
const BASH_BASE_DESCRIPTION = `在工作区根目录执行 shell 命令并返回输出。

重要：专用工具能做的事，优先用专用工具，不要用 bash 模拟：
- 读文件：用 read_file（不要用 cat/head/tail）
- 搜索文件名：用 glob（不要用 find）
- 搜索文件内容：用 grep（不要用 grep/rg）
- 编辑文件：用 edit_file（不要用 sed/awk）
- 写文件：用 write_file（不要用 echo > / cat <<EOF）
- 追踪多步任务进度：用 update_todo
专用工具提供更好的用户体验（diff 预览、结构化输出、权限集成）。只在专用工具做不到时才用 bash（跑测试、构建、git 操作、包管理）。

命令按风险分级处理：
- 只读命令（ls、pwd、git status、git diff、git log、git branch、npm test -- --run、tsc --noEmit 等）立即执行、无需确认，可以自由使用来查看状态。
- 工作区修改命令（git add、git commit、mv、cp、mkdir、npm install、prettier --write）需要用户确认。
- 网络/外部命令（git push、git pull、git fetch、curl、gh pr create）需要用户明确确认，bypassPermissions 模式下也不能自动放行。
- 危险命令（rm -rf /、sudo、dd、git push --force、git config --global、gh pr merge）直接拒绝。被拒绝的命令不要重试。

## 通用使用规则
- 包含空格的文件路径用双引号包裹（例如 cd "path with spaces/file.txt"）。
- 尽量不要用 \`cd\` 切换目录，改用绝对路径——工作目录已经是工作区根目录。
- 非零退出码是正常结果，不是工具调用失败——要根据输出做反应（例如修复错误、读取错误信息）。
- 可以指定可选的 timeout（毫秒，最大 600000ms / 10 分钟），默认 120000ms（2 分钟）。
- 跑多个命令时：
  - 命令互相独立、可以并行的，在一次回复里发起多个独立的 bash tool call。
  - 命令之间有依赖的，用 \`&&\` 链式串在一次调用里。
  - 不管前面是否失败都要继续的，才用 \`;\` 分隔。
- 不要在命令参数里传密钥（API key、token）——它们可能被记录到日志。`;

/**
 * Git 安全协议（始终包含）。
 *
 * 参考 Claude Code 的 Git Safety Protocol，集中列"永远不要做"的红线，
 * 比散落在步骤指引里更醒目——模型在看 description 时第一眼就看到这些禁忌。
 */
const GIT_SAFETY_PROTOCOL = `
## Git 安全协议
- 永远不要修改 git config（\`git config --global\` 直接拒绝）。
- 永远不要跑破坏性 git 命令（\`git push --force\`、\`git reset --hard\`、\`git checkout -- .\`、\`git restore .\`、\`git clean -fd\`、\`git branch -D\`），除非用户明确要求——这些命令会被拒绝或强制额外确认。
- 永远不要往 main/master/release/develop 推送——推送到保护分支会被拒绝，必须推到功能分支。
- 永远不要对 main/master 做 force push——如果用户要求，要警告风险。
- 永远不要跳过 git hooks（\`--no-verify\`、\`--no-gpg-sign\`），除非用户明确要求。
- 永远不要跑交互式 git 命令（\`git rebase -i\`、\`git add -i\`）——它们需要终端交互输入，当前环境不支持。
- 暂存文件时，优先按文件名逐个 add（\`git add file1.ts file2.ts\`），不要用 \`git add -A\` 或 \`git add .\`——后者可能误把敏感文件（.env、凭证）或大二进制文件加进去。
- 只有在用户明确要求时才创建 commit，不要主动提交。
- 关键：永远创建**新的** commit，不要用 \`--amend\` 修改上一个。如果 pre-commit hook 失败，说明 commit **没有**成功——修复问题、重新 add、再创建一个新的 commit。
- commit 完成后，用 \`git status\` 验证是否成功（不要用 echo/printf 之类的自欺欺人方式）。`;

/**
 * Commit 步骤指引（始终包含）。
 *
 * 参考 Claude Code 的分步骤流程：并行收集信息 → 分析 → 执行 → 验证，
 * 明确告诉模型哪些命令可以并行（多个 tool call）、哪些必须串行（依赖关系）。
 */
const GIT_COMMIT_GUIDE = `
## 提交改动（commit）

用户要求创建 commit 时，按以下步骤执行：

**第 1 步 — 查看状态（并行跑只读命令，全部自动放行）：**
在一次回复里并行发起多个 bash 调用：
- \`git status --short\` 查看已修改和未跟踪的文件。不要用 \`-uall\`。
- \`git diff --stat\` 看改动规模。
- \`git diff\` 看未暂存改动的具体内容。
- 如果已有暂存改动，再跑 \`git diff --cached\`。
- \`git log --oneline -5\` 看最近的 commit message，遵循仓库已有的风格。

**第 2 步 — 分析并撰写 commit message：**
- 判断改动性质（feat/fix/docs/refactor/test/chore）。
- 遵循 Conventional Commits 格式：\`<type>(<scope>): <subject>\`。
- subject 重点写"为什么改"而不是"改了什么"。
- subject 控制在 72 字符以内。
- 不要提交可能包含密钥的文件（.env、credentials.json、API key）。
- 在动手 commit 之前，把要提交的文件列表和拟定的 commit message 展示给用户看。

**第 3 步 — 暂存并提交（需要用户确认）：**
- 按文件逐个 add：\`git add <file1> <file2> ...\`
- 用 HEREDOC 传 commit message，避免 shell 引号转义地狱：
  \`\`\`
  git commit -m "$(cat <<'EOF'
  <type>(<scope>): <subject>

  <可选：正文解释为什么这么改>
  EOF
  )"
  \`\`\`
- commit 完成后跑 \`git status\` 验证。

**第 4 步 — 如果 commit 失败（例如 pre-commit hook 报错）：**
- 读取错误输出、修复问题、重新 add、创建一个**新的** commit（不要用 --amend）。`;

/**
 * Push 步骤指引（始终包含）。
 *
 * 独立于 PR 创建——先 push，再决定是否创建 PR。
 * 强调"用户没说要 push 就不要 push"，避免模型自作主张。
 */
const GIT_PUSH_GUIDE = `
## 推送改动（push）

用户要求 push 时：
1. 检查当前分支：\`git rev-parse --abbrev-ref HEAD\`（自动放行）。
   - 如果在 main/master/release/develop 上，先建议用户创建功能分支。
2. 列出将要推送的 commits：\`git log --oneline origin/<base-branch>..HEAD\`（自动放行）。
3. 把目标 remote 和分支展示给用户看。
4. 推送：\`git push -u origin <branch-name>\`（网络命令，需要确认）。
5. push 成功后，总结推送了哪些内容。

用户没有明确要求时不要 push。commit 完也不要自动 push。`;

/**
 * PR 创建指引（gh CLI 可用且已认证时追加）。
 *
 * 参考 Claude Code 的 PR 流程：并行检查 → 撰写 title/body → push + gh pr create。
 * 用 HEREDOC 传 body，避免转义问题；要求先展示给用户看再执行。
 */
const GH_PULL_REQUEST_GUIDE = `
## 创建 Pull Request（gh CLI 可用）

push 完成后，可以用 \`gh\` 创建 PR（网络命令，需要确认）：
1. 查看分支状态（并行跑只读命令）：
   - \`git status\`（自动放行）
   - \`git log <base-branch>..HEAD --oneline\`（自动放行）查看 PR 里会包含的所有 commits
2. 拟定 PR 标题（70 字符以内）和正文：
   - 标题：简要概括改动
   - 正文用以下格式：
     \`\`\`
     ## Summary
     - <要点 1>
     - <要点 2>

     ## Test plan
     - [ ] <测试步骤 1>
     - [ ] <测试步骤 2>
     \`\`\`
3. 把拟定的标题和正文展示给用户确认。
4. 用 HEREDOC 传正文，创建 PR：
   \`\`\`
   gh pr create --title "<title>" --body "$(cat <<'EOF'
   ## Summary
   ...

   ## Test plan
   ...
   EOF
   )"
   \`\`\`
5. 创建成功后，把 PR URL 返回给用户。

其他 GitHub 操作（查看 PR、查 issue、查 release）也可以用 \`gh\`。注意：\`gh pr merge\` 永远拒绝。`;

/**
 * gh 装了但没认证时追加的提示。
 *
 * 此时告诉模型：可以建议用户先 gh auth login，不要瞎调 gh pr create 报错。
 */
const GH_UNAUTHENTICATED_NOTE = `
## Pull Requests

当前环境已安装 GitHub CLI（gh）但尚未登录。push 完成后，提示用户运行
\`gh auth login\` 完成认证，之后就可以用 \`gh pr create\` 在终端直接创建 PR；
或者也可以在 GitHub 网页上手动创建 PR。`;

/**
 * gh 根本没装时追加的提示。
 *
 * 提示可以装 gh，但不强制。
 */
const GH_UNAVAILABLE_NOTE = `
## Pull Requests

当前环境未安装 GitHub CLI（gh）。push 完成后，提示用户可以：
- 从 https://cli.github.com/ 安装 gh，以后就能在终端直接创建 PR；
- 或者在 GitHub 网页上手动创建 PR。`;

/**
 * 构建 bash 工具的完整 description。
 *
 * 类比 v0.9 的 TODO_FULL_DESCRIPTION：根据 capabilities 动态拼接各段。
 * 拼接顺序：基础描述 → Git 安全协议 → Commit 指引 → Push 指引 → PR 指引（gh 条件）。
 *
 * gh 段三选一：
 * - ghCli=true 且 ghAuthenticated=true → GH_PULL_REQUEST_GUIDE（教怎么用 gh pr create）
 * - ghCli=true 但 ghAuthenticated=false → GH_UNAUTHENTICATED_NOTE（提示先 auth login）
 * - ghCli=false → GH_UNAVAILABLE_NOTE（提示可以装 gh）
 */
export function buildBashDescription(capabilities?: {
  ghCli?: boolean;
  ghAuthenticated?: boolean;
}): string {
  const parts = [
    BASH_BASE_DESCRIPTION,
    GIT_SAFETY_PROTOCOL,
    GIT_COMMIT_GUIDE,
    GIT_PUSH_GUIDE,
  ];

  if (capabilities?.ghCli) {
    parts.push(capabilities.ghAuthenticated ? GH_PULL_REQUEST_GUIDE : GH_UNAUTHENTICATED_NOTE);
  } else {
    parts.push(GH_UNAVAILABLE_NOTE);
  }

  return parts.join("\n");
}
