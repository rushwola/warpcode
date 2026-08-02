/**
 * 首次运行欢迎。
 *
 * 判定"首次"用两个条件同时满足：
 *   1. 项目级 `.agentloom/sessions/` 不存在或为空（这个工作区还没有过会话）
 *   2. 全局 marker `~/.agentloom/welcomed` 不存在（这台机器上从未展示过欢迎）
 *
 * 只要在这台机器上成功展示过一次欢迎，就写 marker 文件，后续项目都不再展示——
 * 欢迎信息是给"第一次听说 AgentLoom"的用户的，不是每个项目都要读一遍。
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { productName, productVersion } from "../../utils/product.js";

const WELCOME_MARKER = ".agentloom/welcomed";

function hasProjectSessions(cwd: string): boolean {
  const sessionsDir = join(cwd, ".agentloom", "sessions");
  if (!existsSync(sessionsDir)) return false;
  try {
    return readdirSync(sessionsDir).length > 0;
  } catch {
    return false;
  }
}

function hasGlobalMarker(): boolean {
  return existsSync(join(homedir(), WELCOME_MARKER));
}

function writeGlobalMarker(version: string): void {
  const marker = join(homedir(), WELCOME_MARKER);
  try {
    mkdirSync(join(homedir(), ".agentloom"), { recursive: true });
    writeFileSync(marker, `${version}\n`, "utf8");
  } catch {
    // marker 写不进去不阻塞启动；下次可能会再展示一次欢迎，这是可接受的降级。
  }
}

export function shouldShowWelcome(cwd: string = process.cwd()): boolean {
  return !hasGlobalMarker() && !hasProjectSessions(cwd);
}

export function renderWelcomeBanner(): string {
  return [
    `Welcome to ${productName} v${productVersion} — a from-scratch local coding agent harness.`,
    "",
    "Try asking something like:",
    '  "请阅读 src/main.ts，并用一句话告诉我它做了什么。"',
    "",
    "Type /help for available commands, /exit to quit.",
    "Docs: https://github.com/rushwola/agent-loom/blob/main/docs/quickstart.md",
  ].join("\n");
}

/**
 * 打印欢迎（如果应该展示），并写 marker。
 * 返回值表示本次是否真的展示了——调用方可以用来决定是否在欢迎后插入空行。
 */
export function printWelcomeIfNeeded(cwd: string = process.cwd()): boolean {
  if (!shouldShowWelcome(cwd)) return false;
  console.log(renderWelcomeBanner());
  console.log("");
  writeGlobalMarker(productVersion);
  return true;
}
