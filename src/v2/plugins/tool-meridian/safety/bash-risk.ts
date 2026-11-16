/**
 * 【α3 安全叶子·v1 搬运副本】
 * 出处：v1 src/tools/bash-risk.ts（v1.2.2 冻结）。本文件是逐字复制，只搬运、不重写——
 * v2 入口/插件不能 import src/tools/（check-boundaries 白名单只放行 llm/、workspace/、
 * shell/、config/auth/），而 v1 树还要继续作为行为 oracle 保持可编译，故不做 git mv。
 * 漂移锁：test/v2/tool-meridian/safety/bash-risk.test.ts 是 v1 同名测试的逐字移植（仅改
 * import 深度），v1 一侧改动若忘记同步，两边测试必有一边红。
 * 注意：本文件保留 v1 五级 BashRiskLevel（含 test_or_build）；α3 工具权限经消费四级
 * ToolRiskLevel，五级→四级的收窄映射发生在 bash 工具插件的 classify 包装里（M6），
 * 安全叶子本身不感知 v2 类型，以便与 v1 原文保持逐字可比。
 */

/**
 * 命令风险分类器。
 *
 * 把一条 shell 命令归到 BashRiskLevel 之一，供 PermissionGate 做差异化权限处置
 * （dangerous 默认拒绝，network_or_external 更严格确认）。
 *
 * 设计原则：
 * - **规则驱动，不调用模型**：纯字符串 / 正则匹配，零成本、确定、可测。
 * - **保守优先**：拿不准时往更高风险靠，宁可多问一次，不可漏过危险命令。
 * - **承认局限**：shell 可以用管道、`&&`、子 shell、变量展开、别名等无数方式组合或伪装，
 *   规则分类**不可能覆盖所有绕过**。目标是挡住“明显危险”和“明显联网”，不是做完备的
 *   命令解析。真正的隔离边界在未来的 OS-level sandbox（v1.1）。
 */

/**
 * bash 命令风险等级。
 *
 * 定义在 tools 域而非 permissions：它描述的是“一条 bash 命令的风险类别”，属于命令领域概念，
 * 权限系统（PermissionGate）只是消费者。这样 permissions → tools 是单向依赖，避免双向引用。
 */
export type BashRiskLevel =
  /** 只查看信息，不修改工作区或外部状态，例如 git status / pwd。 */
  | "read_only"
  /** 测试、类型检查、lint、构建等验证命令。 */
  | "test_or_build"
  /** 会修改 workspace 内文件的命令，例如格式化、eslint --fix、生成代码。 */
  | "workspace_write"
  /** 可能访问网络、安装依赖、推送远端或影响外部状态的命令。 */
  | "network_or_external"
  /** 明显危险的命令，例如删除大量文件、提权或破坏性磁盘操作。 */
  | "dangerous";

/** 破坏性、不可逆的命令模式：删大量文件、提权、磁盘级操作、git/gh 高危操作等。 */
const DANGEROUS_PATTERNS: RegExp[] = [
  /\brm\b[^|;&]*\s-[a-z]*[rf]/i, // rm -rf / rm -fr / rm -r 等递归或强制删除
  /\bsudo\b/i, // 提权
  /\bsu\b\s/i, // 切换用户
  /\bchmod\b[^|;&]*\s-R\b[^|;&]*\b777\b/i, // 递归 777
  /\bchown\b[^|;&]*\s-R\b/i, // 递归改属主
  /\bdd\b[^|;&]*\bif=/i, // dd 写盘
  /\bmkfs\b/i, // 格式化文件系统
  /\b(shutdown|reboot|halt|poweroff)\b/i, // 关机/重启
  /\b:\(\)\s*\{.*\}\s*;/, // fork bomb 雏形 :(){ :|:& };:
  />\s*\/dev\/(sd|hd|nvme|disk)/i, // 直接写裸设备

  // ─── git/gh 高危操作 ─────────────────────────────────────────────
  // force push（不挡 --force-with-lease：后者是更安全的替代，归 network force-confirm）
  // --force\b 后加 (?!-with-lease) 负向前瞻，避免把 --force-with-lease 误判为 --force；
  // -f\b 不需要负向前瞻：因为 -force-with-lease 中 f 后面紧跟 o（word char），\b 不匹配。
  /\bgit\s+push\b[^|;&]*\s--force\b(?!-with-lease)/i,
  /\bgit\s+push\b[^|;&]*\s-f\b/i,
  // 修改全局 git 配置
  /\bgit\s+config\b[^|;&]*\s--global\b/i,
  // 显式推送到保护分支（main/master/release/develop）。
  // 匹配保护分支作为 push 目标——包括 refspec 形式（src:dst，dst 是保护分支）。
  // 允许 push 和目标之间夹若干 flag（--force-with-lease、-u、--tags 等）。
  // 不匹配：git push（无参数，走 tracking 分支无法静态判定）、git push origin feature/foo。
  /\bgit\s+push(?:\s+--?[a-zA-Z-]+)*(?:\s+(?:origin|upstream))?\s+[^\s|;&]*:(main|master|release|develop)\b/i, // refspec dst 为保护分支
  /\bgit\s+push(?:\s+--?[a-zA-Z-]+)*(?:\s+(?:origin|upstream))?\s+(main|master|release|develop)\b/i, // 直接给保护分支名
  // 合并 PR（不可撤回）
  /\bgh\s+pr\s+merge\b/i,
];

/**
 * git 破坏性命令模式。
 *
 * 这些命令会丢失未提交的工作区/暂存区改动，但不像 force push 那样影响远端，
 * 所以不提升到 dangerous（硬拒绝），而是在 PermissionGate 层强制确认
 * （类似 network_or_external 的 force-confirm 逻辑）。
 *
 * 注意：它们仍然会被 WORKSPACE_WRITE_PATTERNS 命中（分类为 workspace_write），
 * 因为 bash-risk 的 5 级分类保持不变。isGitDestructiveCommand() 是 PermissionGate
 * 额外检查的叠加层，不改 BashRiskLevel 枚举。
 */
const GIT_DESTRUCTIVE_PATTERNS: RegExp[] = [
  /\bgit\s+reset\b[^|;&]*\s--hard\b/i, // 重置到某提交，丢弃工作区和暂存区
  /\bgit\s+clean\b[^|;&]*\s-[^|;&]*f/i, // git clean -f / -fd / -df，删除未跟踪文件
  // git checkout -- <path> / git checkout -- . 丢弃改动
  // 注意：[^|;&\s-] 确保 `--` 是独立 token，不会把 checkout -b 这类 flag 误判
  /\bgit\s+checkout\s+--(\s|$)/i,
  /\bgit\s+restore\b/i, // git restore / git restore --staged，恢复文件
  // 强制删除分支：-D（大写 D，区别于安全的 -d；不用 /i 以区分大小写）
  // 匹配 `git branch -D <name>`，不匹配 `git branch -d <name>`（安全删除已合并分支）
  /\bgit\s+branch\s+[^|;&-]*-D\b/,
];

/** 访问网络、安装依赖、推送远端或影响外部状态的命令模式。 */
const NETWORK_PATTERNS: RegExp[] = [
  /\b(curl|wget|nc|netcat|telnet|ssh|scp|rsync|ftp|sftp)\b/i, // 网络客户端
  // git 远端操作：push/pull/fetch/clone/ls-remote/submodule update 都会访问网络。
  // 注意：`git remote` 本身（remote -v 列表、remote add/remove 改配置）不直接联网；
  // 只有 `git remote update`（= git fetch --all 的别名）会访问网络，单独列出。
  // 用 (\s|$) 而不是 \b 做边界，避免 push 匹配到 push-cert 之类不相关子命令。
  /\bgit\s+(push|pull|fetch|clone|ls-remote)(\s|$)/i,
  /\bgit\s+submodule\s+update(\s|$)/i,
  /\bgit\s+remote\s+update(\s|$)/i,
  /\b(npm|pnpm|yarn|bun|npx)\s+(install|i|add|ci|publish|create|dlx)\b/i, // 包管理联网
  /\b(pip|pip3|poetry|uv)\s+(install|download|publish)\b/i,
  /\b(brew|apt|apt-get|yum|dnf|pacman)\s+(install|update|upgrade|add)\b/i,
  /\b(docker|kubectl)\s+(pull|push|run|build|apply)\b/i,
  // gh 写操作（创建/关闭/编辑 PR、issue、release 等，都需要网络且有外部副作用）
  /\bgh\s+(pr\s+(create|close|edit|merge|reopen|ready|review|lock|unlock)|issue\s+(create|close|edit|reopen|lock|unlock)|release\s+(create|edit|delete|publish)|repo\s+(create|fork|edit|delete|archive)|gist\s+(create|edit|delete)|api\s+|label\s+(create|edit|delete)|run\s+(cancel|rerun|watch)|workflow\s+run)\b/i,
  // gh 认证状态以外的 auth 子命令会改外部状态（login/logout/refresh）
  /\bgh\s+auth\s+(login|logout|refresh|setup-git|token)\b/i,
];

/** 会修改 workspace 内文件的写类命令模式。 */
const WORKSPACE_WRITE_PATTERNS: RegExp[] = [
  /\b(prettier|biome)\b[^|;&]*\s(--write|-w)\b/i, // 格式化写入
  /\beslint\b[^|;&]*\s--fix\b/i, // eslint 自动修
  /\b(mv|cp|mkdir|touch|ln)\b/i, // 移动/复制/新建
  /\brm\b/i, // 普通删除（非递归/强制，已不在 dangerous 命中）
  /\b(tee|truncate)\b/i,
  // 改本地仓库状态的 git 子命令
  // 注意：
  // - 用 (\s|$) 而不是 \b 做边界，避免 merge-base / ls-files 这类 "子命令-子子命令" 被误匹配
  //   （\b 在 - 处会匹配，但 - 是 plumbing 命令的命名分隔符，不是写操作）
  // - stash / checkout / reset 有只读形式，stash 已用负向前瞻排除 list/show；checkout/reset
  //   保持粗粒度，isGitDestructiveCommand 在 PermissionGate 层处理破坏性细分
  /\bgit\s+(commit|add|checkout|reset|merge|rebase|restore)(\s|$)/i,
  // stash 写操作（push/pop/apply/drop/clear），裸 git stash = git stash push 也算写
  // stash list / stash show 除外（由 READ_ONLY_PATTERNS 命中，但因 workspace_write 优先级更高，
  // 需要这里明确排除——用负向前瞻保证 list/show 不被 workspace_write 匹配）
  /\bgit\s+stash\b(?!\s+(list|show))/i,
  /(^|[^0-9&])>>?\s*(?![&\s])/, // 重定向写文件（> 或 >>，后跟文件名）；排除 2>&1 / >& 这类流间重定向
];

/** 测试、类型检查、lint、构建等验证类命令模式。 */
const TEST_OR_BUILD_PATTERNS: RegExp[] = [
  /\b(npm|pnpm|yarn|bun)\s+(test|run|build|start|exec)\b/i, // 注意 install 已被 network 先命中
  /\b(vitest|jest|mocha|ava|playwright|cypress)\b/i,
  /\b(tsc|tsx|ts-node)\b/i,
  /\beslint\b/i, // 不带 --fix 的 lint（--fix 已被 workspace_write 先命中）
  /\b(make|cargo|go|mvn|gradle|pytest|tox)\b/i,
];

/** 只读、查看信息、不改状态的命令模式。 */
const READ_ONLY_PATTERNS: RegExp[] = [
  /^\s*(ls|pwd|cat|head|tail|less|more|wc|file|stat|tree|du|df)\b/i,
  // git 只读命令：查看状态/历史/差异/分支/标签/blame/stash 列表/reflog 等
  // 分两类：porcelain（用户友好）和 plumbing（底层查询），都是只读。
  // 注意：这些 pattern 都用 ^\s* 锚定行首，只匹配子命令开头是这些词的情况。
  /^\s*git\s+(status|log|diff|show|branch(\s+-a)?|remote\s+-v|rev-parse|tag(\s+-l|\s+--list)?|describe|shortlog|blame|stash\s+(list|show)|reflog|mergetool|help|grep)\b/i,
  // git plumbing / inspection 只读命令：这些底层命令只查询仓库数据、不修改工作区或对象库。
  // 常用的如 ls-files（列跟踪文件）、ls-tree（列树对象）、cat-file（查看对象）、rev-list（列提交）、
  // diff-tree（比较树）、for-each-ref（遍历引用）、symbolic-ref（读符号引用如 HEAD→refs/heads/...）、
  // name-rev（查提交的符号名）、merge-base（查合并基点）、show-ref（列引用）、var（读 git 变量）等。
  // 注意：不包含 hash-object（可以 -w 写对象）、unpack-file（创建临时文件）、update-ref（写引用）等
  // 可能产生写入的 plumbing 命令。
  /^\s*git\s+(ls-files|ls-tree|cat-file|for-each-ref|symbolic-ref|name-rev|merge-base|cherry|count-objects|verify-commit|verify-tag|fsck|rev-list|diff-tree|show-ref|var)\b/i,
  /^\s*(echo|printf|date|whoami|hostname|uname|env|which|type|id)\b/i,
  /^\s*(grep|rg|find|fd|ag)\b/i,
  // gh 只读命令：查看 PR/issue/release/repo/auth 状态等，不会改 GitHub 上的状态
  // 注意：gh --version / gh --help 由上面这条 pattern 的 (--version|--help) 分支覆盖
  /^\s*gh\s+(pr\s+(list|view|status|checks|check|diff)|issue\s+(list|view|status)|release\s+(list|view|download)|repo\s+(view|clone|list)|gist\s+(list|view)|auth\s+status|--version|--help|help)\b/i,
];

/**
 * 把命令按 shell 连接符粗略切成子命令。
 *
 * 用于组合命令（`a && curl ...`、`x | y`、`p; q`）的分段检查——只要任一段命中高风险，
 * 整条命令就按高风险处理。这是字符串级切分，不解析引号 / 转义，属于保守近似。
 *
 * 切分前先剥掉**流间重定向**（`2>&1` / `>&2` / `&>` / `1>&2` 等）：它们不是子命令分隔符，
 * 也不是写文件，若不剥掉，`&` 会被误当连接符，把 `2>&1` 切成 `2>` 和 `1` 两段——后者是无法
 * 识别的垃圾段，会被保守判成 workspace_write，进而把 `npm test 2>&1` 整体拉高到 workspace_write。
 */
function splitSubcommands(command: string): string[] {
  const withoutStreamRedirects = command.replace(/\d*>&\d*|&>>?/g, " ");
  return withoutStreamRedirects
    .split(/&&|\|\||[|;&\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** 判断某段命令是否命中任一模式。 */
function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * 分类单条（已切分的）子命令。
 *
 * 优先级从高到低：dangerous → network_or_external → workspace_write → test_or_build → read_only。
 * 都不命中返回 undefined，由上层做保守兜底。
 */
function classifySegment(segment: string): BashRiskLevel | undefined {
  if (matchesAny(segment, DANGEROUS_PATTERNS)) {
    return "dangerous";
  }
  if (matchesAny(segment, NETWORK_PATTERNS)) {
    return "network_or_external";
  }
  if (matchesAny(segment, WORKSPACE_WRITE_PATTERNS)) {
    return "workspace_write";
  }
  if (matchesAny(segment, TEST_OR_BUILD_PATTERNS)) {
    return "test_or_build";
  }
  if (matchesAny(segment, READ_ONLY_PATTERNS)) {
    return "read_only";
  }
  return undefined;
}

/** 风险等级排序，数值越大越危险，用于取组合命令里的最高风险段。 */
const RISK_ORDER: Record<BashRiskLevel, number> = {
  read_only: 0,
  test_or_build: 1,
  workspace_write: 2,
  network_or_external: 3,
  dangerous: 4,
};

/**
 * 对一条 shell 命令分类。
 *
 * 把命令按连接符切分后逐段分类，取其中**最高**的风险等级——这样 `npm test && curl evil.com`
 * 会被识别为 network_or_external，而不是被第一段的 test_or_build 蒙混过去。
 *
 * 兜底：如果所有段都无法识别（未知命令），保守归到 workspace_write（需要确认），
 * 而不是 read_only——未知命令不应被默认当作安全。
 */
export function classifyBashCommand(
  command: string,
  options?: { allowedExternalRoots?: readonly string[] },
): BashRiskLevel {
  const segments = splitSubcommands(command);

  if (segments.length === 0) {
    return "workspace_write";
  }

  let highest: BashRiskLevel | undefined;

  for (const segment of segments) {
    const level = classifySegment(segment);

    if (level === undefined) {
      /** 有任何一段无法识别，就保守地至少按 workspace_write 对待。 */
      highest = pickHigher(highest, "workspace_write");
      continue;
    }

    highest = pickHigher(highest, level);

    /** 已经是最高级，无需继续。 */
    if (highest === "dangerous") {
      return "dangerous";
    }
  }

  let result = highest ?? "workspace_write";

  /**
   * v1.2.2 reference-aware 叠加检查：命令若"写"reference 根目录，
   * 升级为 dangerous——与 dangerous bash 同级硬边界，bypassPermissions 也不放行。
   *
   * 只对原本就不是 read_only 的命令升级（read_only 命令如 cat/ls 提到 reference 路径
   * 是合法的，不应升级）。PermissionGate.checkReferenceViolation 还会做精确 path 匹配
   * 做最后兜底（PR-3 双重保险）。
   */
  const allowedRoots = options?.allowedExternalRoots ?? [];
  if (
    allowedRoots.length > 0
    && result !== "read_only"
    && commandInvolvesReferencePath(command, allowedRoots)
  ) {
    result = "dangerous";
  }

  return result;
}

/** 简单子串扫描：command 里出现任一 reference absDir 即视为命中。 */
function commandInvolvesReferencePath(command: string, allowedRoots: readonly string[]): boolean {
  for (const refAbs of allowedRoots) {
    if (refAbs === "") continue;
    if (command.includes(refAbs)) return true;
  }
  return false;
}

/** 取两个风险等级里更高的那个。 */
function pickHigher(current: BashRiskLevel | undefined, candidate: BashRiskLevel): BashRiskLevel {
  if (current === undefined) {
    return candidate;
  }
  return RISK_ORDER[candidate] > RISK_ORDER[current] ? candidate : current;
}

/**
 * 判断一条命令是否包含 git 破坏性操作（reset --hard / clean -f / checkout -- / restore / branch -D）。
 *
 * 这是 classifyBashCommand() 之外的额外检查——这些命令在 bash-risk 里仍分类为 workspace_write，
 * 但 PermissionGate 会对它们做 force-confirm（bypassPermissions 也不放行）。
 * 与 dangerous 的区别：这些命令只丢失本地未提交改动，不影响远端，硬拒绝过于激进——
 * 用户偶尔确实需要 "git checkout -- ." 撤销误改，强制确认比直接拒绝更合适。
 */
export function isGitDestructiveCommand(command: string): boolean {
  const segments = splitSubcommands(command);
  return segments.some((segment) => matchesAny(segment, GIT_DESTRUCTIVE_PATTERNS));
}
