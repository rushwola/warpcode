/**
 * 项目指令文件发现器。
 *
 * 按优先级链从低到高（global → parent → project → extra → agentloom）查找指令文件。
 * 不读取文件内容，只返回需要加载的路径列表和对应的 scope。
 *
 * 发现优先级（低→高，高优先级在 system prompt 中出现在后面）：
 * 1. ~/.agentloom/AGENTS.md               （global：用户全局偏好）
 * 2. 父目录级联（从最远祖先到 workspace 父目录，每个目录找 AGENTS.md/CLAUDE.md/...）
 * 3. workspace root 下的候选文件           （project：AGENTS.md → CLAUDE.md → .cursorrules → copilot-instructions）
 * 4. AGENT_LOOM_EXTRA_INSTRUCTIONS 指定的额外文件（extra）
 * 5. <workspace>/.agentloom/AGENTS.md      （agentloom：AgentLoom 专属覆盖）
 *
 * 同一目录下如果有多个候选文件，只取优先级最高的那个（AGENTS.md > CLAUDE.md > ...），
 * 避免重复加载和同目录内矛盾。
 */

import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname, resolve, sep } from "node:path";
import type { InstructionScope } from "./types.js";

/**
 * 候选文件名（在每个目录中按此顺序查找，找到第一个存在的就停止）。
 *
 * AGENTS.md 是主文件名（厂商中立、社区 emerging standard），
 * 其余是对已有项目的兼容回退。
 */
const INSTRUCTION_CANDIDATES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".cursorrules",
  ".github/copilot-instructions.md",
];

/** AgentLoom 专属覆盖文件路径（相对于 workspace root） */
const AGENT_LOOM_SPECIFIC_PATH = ".agentloom/AGENTS.md";

/**
 * 检查文件是否存在（可读）。
 */
async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 在指定目录中按优先级顺序查找第一个存在的候选文件。
 *
 * 返回找到的文件绝对路径，找不到返回 null。
 */
async function findFirstExistingCandidate(
  dir: string,
  candidates: string[],
): Promise<string | null> {
  for (const candidate of candidates) {
    const fullPath = join(dir, candidate);
    if (await fileExists(fullPath)) {
      return fullPath;
    }
  }
  return null;
}

/**
 * 收集从目标目录向上直到文件系统根的所有父目录。
 *
 * 返回顺序：从最远祖先到目标目录的直接父目录（目标目录本身不包含）。
 * 这个顺序保证 system prompt 中"远的通用规则在前，近的具体规则在后"。
 *
 * 例：dir = /home/user/projects/mono/pkg
 * 返回：['/home/user/projects', '/home/user/projects/mono']
 * （不包含 /home/user/projects/mono/pkg 本身）
 */
function collectParentDirectories(dir: string): string[] {
  const parents: string[] = [];
  let current = dirname(resolve(dir));
  const root = resolve(sep);

  while (current !== root) {
    parents.unshift(current); // unshift 保证最远祖先在最前面
    const parent = dirname(current);
    if (parent === current) break; // 到达根目录
    current = parent;
  }

  return parents;
}

/**
 * 解析 AGENT_LOOM_EXTRA_INSTRUCTIONS 环境变量。
 *
 * 格式：冒号分隔的绝对路径列表（类似 PATH）。
 * 不存在的路径在 load 阶段会被跳过，这里不做存在性检查。
 */
function parseExtraPathsEnv(): string[] {
  const raw = process.env.AGENT_LOOM_EXTRA_INSTRUCTIONS?.trim();
  if (!raw) return [];
  return raw
    .split(":")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/**
 * 发现需要加载的项目指令文件。
 *
 * @param workspaceRoot - 工作区根目录绝对路径
 * @param options - 可选配置
 * @returns 按加载顺序排列的文件列表（global → parent → project → extra → agentloom），
 *          每个元素包含文件绝对路径和 scope。
 */
export async function discoverInstructionFiles(
  workspaceRoot: string,
  options?: {
    /** 额外的指令文件路径（绝对路径），覆盖 AGENT_LOOM_EXTRA_INSTRUCTIONS 环境变量 */
    extraPaths?: string[];
    /** 是否禁用（AGENT_LOOM_DISABLE_PROJECT_INSTRUCTIONS=1），禁用时返回空数组 */
    disabled?: boolean;
  },
): Promise<Array<{ path: string; scope: InstructionScope }>> {
  if (options?.disabled || process.env.AGENT_LOOM_DISABLE_PROJECT_INSTRUCTIONS === "1") {
    return [];
  }

  const results: Array<{ path: string; scope: InstructionScope }> = [];

  // 1. 全局指令（~/.agentloom/AGENTS.md，最低优先级）
  const globalPath = join(homedir(), ".agentloom", "AGENTS.md");
  if (await fileExists(globalPath)) {
    results.push({ path: globalPath, scope: "global" });
  }

  // 2. 父目录级联（从最远祖先到 workspace 父目录）
  const parents = collectParentDirectories(workspaceRoot);
  for (const dir of parents) {
    const found = await findFirstExistingCandidate(dir, INSTRUCTION_CANDIDATES);
    if (found) {
      results.push({ path: found, scope: "parent" });
    }
  }

  // 3. workspace root 的主指令文件（project scope）
  const projectFile = await findFirstExistingCandidate(workspaceRoot, INSTRUCTION_CANDIDATES);
  if (projectFile) {
    results.push({ path: projectFile, scope: "project" });
  }

  // 4. 额外指令文件（AGENT_LOOM_EXTRA_INSTRUCTIONS 或 options.extraPaths）
  const extraPaths = options?.extraPaths ?? parseExtraPathsEnv();
  for (const p of extraPaths) {
    if (await fileExists(p)) {
      results.push({ path: p, scope: "extra" });
    }
  }

  // 5. AgentLoom 专属覆盖（.agentloom/AGENTS.md，最高优先级）
  const agentloomSpecific = join(workspaceRoot, AGENT_LOOM_SPECIFIC_PATH);
  if (await fileExists(agentloomSpecific)) {
    results.push({ path: agentloomSpecific, scope: "agentloom" });
  }

  return results;
}
