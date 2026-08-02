import { VERSION } from "../version.js";

export const productName = "AgentLoom";

export const productVersion = VERSION;

/** 仓库主页；用于 user-agent、doctor、错误提示。 */
export const repositoryUrl = "https://github.com/rushwola/agent-loom";

export function getProductDescription(): string {
  return "A from-scratch local coding agent harness.";
}

/** 拼 HTTP User-Agent 头，例如 `AgentLoom/0.17.0-beta.0 (+https://github.com/rushwola/agent-loom)`。 */
export function userAgent(): string {
  return `${productName}/${productVersion} (+${repositoryUrl})`;
}
