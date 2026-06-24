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

/** 破坏性、不可逆的命令模式：删大量文件、提权、磁盘级操作等。 */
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
];

/** 访问网络、安装依赖、推送远端或影响外部状态的命令模式。 */
const NETWORK_PATTERNS: RegExp[] = [
  /\b(curl|wget|nc|netcat|telnet|ssh|scp|rsync|ftp|sftp)\b/i, // 网络客户端
  /\bgit\s+(push|pull|fetch|clone|remote)\b/i, // git 远端操作
  /\b(npm|pnpm|yarn|bun|npx)\s+(install|i|add|ci|publish|create|dlx)\b/i, // 包管理联网
  /\b(pip|pip3|poetry|uv)\s+(install|download|publish)\b/i,
  /\b(brew|apt|apt-get|yum|dnf|pacman)\s+(install|update|upgrade|add)\b/i,
  /\b(docker|kubectl)\s+(pull|push|run|build|apply)\b/i,
];

/** 会修改 workspace 内文件的写类命令模式。 */
const WORKSPACE_WRITE_PATTERNS: RegExp[] = [
  /\b(prettier|biome)\b[^|;&]*\s(--write|-w)\b/i, // 格式化写入
  /\beslint\b[^|;&]*\s--fix\b/i, // eslint 自动修
  /\b(mv|cp|mkdir|touch|ln)\b/i, // 移动/复制/新建
  /\brm\b/i, // 普通删除（非递归/强制，已不在 dangerous 命中）
  /\b(tee|truncate)\b/i,
  /\bgit\s+(commit|add|checkout|reset|merge|rebase|stash|apply|restore)\b/i, // 改本地仓库状态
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
  /^\s*git\s+(status|log|diff|show|branch|remote\s+-v|rev-parse)\b/i,
  /^\s*(echo|printf|date|whoami|hostname|uname|env|which|type|id)\b/i,
  /^\s*(grep|rg|find|fd|ag)\b/i,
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
export function classifyBashCommand(command: string): BashRiskLevel {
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

  return highest ?? "workspace_write";
}

/** 取两个风险等级里更高的那个。 */
function pickHigher(current: BashRiskLevel | undefined, candidate: BashRiskLevel): BashRiskLevel {
  if (current === undefined) {
    return candidate;
  }
  return RISK_ORDER[candidate] > RISK_ORDER[current] ? candidate : current;
}
