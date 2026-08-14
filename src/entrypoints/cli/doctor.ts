/**
 * `warpcode doctor` 命令：启动自检。
 *
 * 设计目标：让用户（和提交 issue 时的维护者）一眼看到"什么是好的、什么有警告、什么直接坏掉"，
 * 而不是让用户自己去猜为什么跑不起来。输出同时提供人类可读文本和 `--json` 结构化格式。
 *
 * 退出码：
 *   0 - 所有检查通过（允许有警告）
 *   1 - 有红线失败（不修复就跑不起来）
 *   2 - doctor 自身出错（解析/IO 异常）
 *
 * 网络检查默认开启但失败只算警告（离线环境是合法使用场景），用 `--skip-network` 完全跳过。
 */

import { accessSync, constants as fsConstants, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { getEffectiveConfig, getShellProvider } from "../../runtime/index.js";
import type { ResolvedConfig, RuntimeConfig } from "../../runtime/index.js";
import { WarpcodeError } from "../../utils/errors.js";
import { productName, productVersion, repositoryUrl } from "../../utils/product.js";
import { versionAtLeast } from "./version-util.js";

type CheckStatus = "pass" | "warn" | "fail";

interface CheckResult {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

interface DoctorReport {
  product: string;
  version: string;
  node: string;
  platform: string;
  arch: string;
  cwd: string;
  checks: CheckResult[];
}

function checkNodeVersion(): CheckResult {
  const current = process.versions.node;
  if (versionAtLeast(current, "22.0.0")) {
    return {
      id: "node",
      label: "Node.js version",
      status: "pass",
      detail: `v${current} (>= 22 required)`,
    };
  }
  return {
    id: "node",
    label: "Node.js version",
    status: "fail",
    detail: `v${current} is too old`,
    hint: "Install Node.js 22 or later (https://nodejs.org/).",
  };
}

function checkConfig(): CheckResult {
  try {
    const config: ResolvedConfig = getEffectiveConfig(process.cwd());
    if (!config.model) {
      return {
        id: "config",
        label: "Configuration (warpcode.jsonc)",
        status: "fail",
        detail: "No model configured.",
        hint:
          "Run `warpcode config init`, then set \"model\" (e.g. \"openai/gpt-4o\") in .warpcode/warpcode.jsonc " +
          "and add the provider key with `warpcode config set-key <id>`.",
      };
    }
    // 主 agent model 解析到的 provider 是否有凭证；缺凭证时 provider 被惰性跳过，这里提前告警。
    const provider = config.providers[config.model.split("/")[0]!];
    if (provider?.missingCredential) {
      return {
        id: "config",
        label: "Configuration (warpcode.jsonc)",
        status: "fail",
        detail: `Provider "${provider.name ?? config.model.split("/")[0]}" has no API key.`,
        hint: `Run \`warpcode config set-key ${config.model.split("/")[0]}\` or set WARPCODE_API_KEY_${config.model.split("/")[0]!.toUpperCase()}.`,
      };
    }
    return {
      id: "config",
      label: "Configuration (warpcode.jsonc)",
      status: "pass",
      detail: `model=${config.model}, providers=${Object.keys(config.providers).length}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint =
      error instanceof WarpcodeError && error.hint
        ? error.hint
        : "Run `warpcode config init` to create a warpcode.jsonc template, then edit it.";
    return {
      id: "config",
      label: "Configuration (warpcode.jsonc)",
      status: "fail",
      detail: message,
      hint,
    };
  }
}

function checkShell(shellPreference?: string): CheckResult {
  try {
    const shell = getShellProvider(shellPreference as never);
    return {
      id: "shell",
      label: "Shell provider",
      status: "pass",
      detail: `type=${shell.type}, path=${shell.shellPath}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isWindows = process.platform === "win32";
    return {
      id: "shell",
      label: "Shell provider",
      status: "fail",
      detail: message,
      hint: isWindows
        ? "Install Git for Windows (https://git-scm.com) or WSL2 (wsl --install), then retry."
        : "Install bash or zsh and ensure it is on PATH.",
    };
  }
}

function checkWritable(target: string, label: string, id: string): CheckResult {
  try {
    if (!existsSync(target)) {
      mkdirSync(target, { recursive: true });
    }
    accessSync(target, fsConstants.W_OK);
    return { id, label, status: "pass" as const, detail: target };
  } catch (error) {
    return {
      id,
      label,
      status: "fail" as const,
      detail: target,
      hint: error instanceof Error ? error.message : "Directory is not writable.",
    };
  }
}

/**
 * 网络检查：探测 baseUrl 是否可达。
 *
 * 故意不做完整认证（models list 通常需要 key），只看 TCP/TLS 能不能建连。
 * 任何失败都降级为 warn——离线用户仍然可以用 agent，只是不能调模型。
 */
async function checkNetwork(baseUrl: string | undefined): Promise<CheckResult> {
  if (!baseUrl) {
    return {
      id: "network",
      label: "Model endpoint reachability",
      status: "warn",
      detail: "No baseURL for the active model (nothing to probe)",
    };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    // HEAD / 一个不存在的路径，期望拿到任何 HTTP 响应（哪怕 401/404）都证明网络通。
    const res = await fetch(baseUrl.replace(/\/$/, "") + "/models", {
      method: "GET",
      signal: controller.signal,
    });
    clearTimeout(timer);
    return {
      id: "network",
      label: "Model endpoint reachability",
      status: res.status < 500 ? "pass" : "warn",
      detail: `${baseUrl} responded ${res.status}`,
      hint: res.status === 401 || res.status === 403
        ? "Network is reachable but the API key was rejected. Check WARPCODE_API_KEY."
        : undefined,
    };
  } catch (error) {
    return {
      id: "network",
      label: "Model endpoint reachability",
      status: "warn",
      detail: error instanceof Error ? error.message : String(error),
      hint: "Network is unreachable or DNS failed. Check your connection, proxy, and WARPCODE_BASE_URL.",
    };
  }
}

function buildReport(checks: CheckResult[]): DoctorReport {
  return {
    product: productName,
    version: productVersion,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    cwd: process.cwd(),
    checks,
  };
}

function renderText(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`${report.product} v${report.version} — doctor`);
  lines.push(`Node ${report.node} | ${report.platform}-${report.arch} | cwd=${report.cwd}`);
  lines.push("");
  const icon = { pass: "✓", warn: "!", fail: "✗" } as const;
  for (const c of report.checks) {
    lines.push(`[${icon[c.status]}] ${c.label}: ${c.detail}`);
    if (c.hint) {
      lines.push(`    ${c.hint}`);
    }
  }
  lines.push("");
  const hasFail = report.checks.some((c) => c.status === "fail");
  const hasWarn = report.checks.some((c) => c.status === "warn");
  if (hasFail) {
    lines.push("Result: FAIL — fix the items marked ✗ above before running warpcode.");
  } else if (hasWarn) {
    lines.push("Result: OK with warnings.");
  } else {
    lines.push("Result: OK.");
  }
  lines.push(`Docs: ${repositoryUrl}/blob/main/docs/quickstart.md`);
  return lines.join("\n");
}

export interface DoctorOptions {
  json?: boolean;
  skipNetwork?: boolean;
}

export async function runDoctorCli(options: DoctorOptions = {}): Promise<number> {
  // 先尝试加载一次配置，供 shell/network 检查复用；加载失败时 checkConfig 会报告，
  // 这里把异常吞掉（降级为 undefined），让其余检查仍能运行。
  let config: ResolvedConfig | undefined;
  try {
    config = getEffectiveConfig(process.cwd());
  } catch {
    config = undefined;
  }

  const checks: CheckResult[] = [
    checkNodeVersion(),
    checkConfig(),
    checkShell(config?.runtime.shell),
    checkWritable(process.cwd(), "Workspace writable", "workspace"),
    checkWritable(join(homedir(), ".warpcode"), "Global config dir (~/.warpcode)", "global-config"),
    checkWritable(join(process.cwd(), ".warpcode"), "Project config dir (.warpcode)", "project-config"),
  ];

  if (!options.skipNetwork) {
    // 网络检查探测主 model 所属 provider 的 baseURL；未配置/解析失败时 baseUrl 为 undefined，给 warn。
    let baseUrl: string | undefined;
    if (config?.model) {
      const providerId = config.model.split("/")[0];
      const provider = config.providers[providerId!];
      baseUrl = provider?.baseURL;
    }
    checks.push(await checkNetwork(baseUrl));
  }

  const report = buildReport(checks);

  if (options.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(renderText(report) + "\n");
  }

  // 标记一个 sentinel 文件，让 preflight 等后续启动检查能区分"从未跑过 doctor"和"跑过"。
  try {
    writeFileSync(join(homedir(), ".warpcode", "doctor-ran"), "", { flag: "w" });
  } catch {
    // 写不进去不阻塞退出码；workspace/global-config 检查已经会报告这个问题。
  }

  return report.checks.some((c) => c.status === "fail") ? 1 : 0;
}
