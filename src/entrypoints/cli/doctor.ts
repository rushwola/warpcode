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

import { loadEnv } from "../../config/env.js";
import { getShellProvider } from "../../shell/shell-provider-factory.js";
import { AgentLoomError } from "../../utils/errors.js";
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

function checkEnv(): CheckResult {
  try {
    const env = loadEnv();
    return {
      id: "env",
      label: "Environment configuration",
      status: "pass",
      detail: `provider=${env.provider}, model=${env.model}, baseUrl=${env.baseUrl}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint =
      error instanceof AgentLoomError && error.hint
        ? error.hint
        : "Copy .env.example to .env and fill in AGENT_LOOM_API_KEY, AGENT_LOOM_MODEL, AGENT_LOOM_BASE_URL.";
    return {
      id: "env",
      label: "Environment configuration",
      status: "fail",
      detail: message,
      hint,
    };
  }
}

function checkShell(): CheckResult {
  try {
    const shell = getShellProvider();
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
      detail: "AGENT_LOOM_BASE_URL not set",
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
        ? "Network is reachable but the API key was rejected. Check AGENT_LOOM_API_KEY."
        : undefined,
    };
  } catch (error) {
    return {
      id: "network",
      label: "Model endpoint reachability",
      status: "warn",
      detail: error instanceof Error ? error.message : String(error),
      hint: "Network is unreachable or DNS failed. Check your connection, proxy, and AGENT_LOOM_BASE_URL.",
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
  const checks: CheckResult[] = [
    checkNodeVersion(),
    checkEnv(),
    checkShell(),
    checkWritable(process.cwd(), "Workspace writable", "workspace"),
    checkWritable(join(homedir(), ".agentloom"), "Global config dir (~/.agentloom)", "global-config"),
    checkWritable(join(process.cwd(), ".agentloom"), "Project config dir (.agentloom)", "project-config"),
  ];

  if (!options.skipNetwork) {
    // 网络检查需要 env 里的 baseUrl；env 检查失败时 baseUrl 为 undefined，checkNetwork 会给出 warn。
    let baseUrl: string | undefined;
    try {
      baseUrl = loadEnv().baseUrl;
    } catch {
      baseUrl = undefined;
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
    writeFileSync(join(homedir(), ".agentloom", "doctor-ran"), "", { flag: "w" });
  } catch {
    // 写不进去不阻塞退出码；workspace/global-config 检查已经会报告这个问题。
  }

  return report.checks.some((c) => c.status === "fail") ? 1 : 0;
}
