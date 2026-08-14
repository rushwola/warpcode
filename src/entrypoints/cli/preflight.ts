/**
 * 启动前轻量自检。
 *
 * 与 doctor 的区别：
 * - doctor 是用户主动运行的详细诊断，检查所有项目（含网络、目录可写等），输出完整报告
 * - preflight 是每次启动交互会话（new/resume）前的快速门控：只检查那些"不通过就一定崩"
 *   的项目（Node 版本、必填环境变量、shell 可执行文件），失败直接退出并提示运行 doctor
 *
 * 这样可以避免用户启动后等半天在第一次模型调用时才看到"API key 缺失"这类错误。
 */

import { getEffectiveConfig, getShellProvider, type RuntimeConfig } from "../../runtime/index.js";
import { WarpcodeError } from "../../utils/errors.js";
import { versionAtLeast } from "./version-util.js";

export interface PreflightResult {
  ok: boolean;
  errors: string[];
  hints: string[];
}

export function runPreflight(): PreflightResult {
  const errors: string[] = [];
  const hints: string[] = [];

  // 1. Node 版本
  if (!versionAtLeast(process.versions.node, "22.0.0")) {
    errors.push(`Node.js v${process.versions.node} is too old (>= 22 required).`);
    hints.push("Install Node.js 22+ from https://nodejs.org/");
  }

  // 2. 配置可加载且 model 已配置（v0.21：经 facade 读合并后的 ResolvedConfig）。
  //    缺 model 时 bootstrap 本会抛 WarpcodeError，这里提前门控以免用户进入交互后才失败。
  //    同时拿到 config.runtime.shell 传给 shell 探测，避免 preflight 抢先缓存 auto 而忽略配置。
  let shellPreference: RuntimeConfig["shell"] | undefined;
  try {
    const config = getEffectiveConfig(process.cwd());
    shellPreference = config.runtime.shell;
    if (!config.model) {
      errors.push("No model configured.");
      hints.push(
        "Run `warpcode config init` to create a template, then set `model` in .warpcode/warpcode.jsonc.",
      );
    }
  } catch (error) {
    if (error instanceof WarpcodeError) {
      errors.push(error.message);
      if (error.hint) hints.push(error.hint);
      else hints.push("Run `warpcode doctor` for a detailed diagnosis.");
    } else {
      errors.push(error instanceof Error ? error.message : String(error));
      hints.push("Run `warpcode doctor` for a detailed diagnosis.");
    }
  }

  // 3. shell 可执行文件。preflight 在 createRuntime 之前运行，必须带上 config 里的 shell 偏好，
  //    否则工厂会以 auto 缓存实例，后续 bootstrap 传入的 config.runtime.shell 被缓存忽略。
  try {
    getShellProvider(shellPreference);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    hints.push(
      process.platform === "win32"
        ? "Install Git for Windows (https://git-scm.com) or WSL2 (wsl --install)."
        : "Install bash or zsh and ensure it is on PATH.",
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    hints,
  };
}

/**
 * 在 main.ts 进入交互会话前调用：preflight 失败时打印错误并退出。
 * doctor 命令自身不调用这个函数。
 */
export function preflightOrExit(): void {
  const result = runPreflight();
  if (result.ok) return;

  console.error("Warpcode cannot start because preflight checks failed:\n");
  for (const err of result.errors) {
    console.error(`  ✗ ${err}`);
  }
  for (const hint of result.hints) {
    console.error(`\n  hint: ${hint}`);
  }
  console.error("\nRun `warpcode doctor` for a full diagnosis.");
  process.exit(1);
}
