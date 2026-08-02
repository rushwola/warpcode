import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { AgentLoomError } from "../../../utils/errors.js";
import { SKILL_NAME_PATTERN } from "../types.js";

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_PATTERN.test(name);
}

/** 断言 `.agentloom/skills` 路径链中已存在的组件均为真实目录。 */
export async function assertSafeSkillsRoot(workspaceRoot: string): Promise<void> {
  let current = workspaceRoot;
  for (const component of [".agentloom", "skills"]) {
    current = join(current, component);
    const info = await lstatIfExists(current);
    if (!info) return;
    if (info.isSymbolicLink()) {
      throw new AgentLoomError(`Skills path must not contain symbolic links: ${current}`);
    }
    if (!info.isDirectory()) {
      throw new AgentLoomError(`Skills path is not a directory: ${current}`);
    }
  }
}

/** 单个 skill 目录和 SKILL.md 也不能借 symlink 跳出 workspace。 */
export async function assertSafeSkillEntry(
  skillDirectory: string,
  skillFile: string,
): Promise<void> {
  const directoryInfo = await lstatIfExists(skillDirectory);
  if (!directoryInfo || !directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw new AgentLoomError(`Skill path is not a safe directory: ${skillDirectory}`);
  }

  const fileInfo = await lstatIfExists(skillFile);
  if (!fileInfo || !fileInfo.isFile() || fileInfo.isSymbolicLink()) {
    throw new AgentLoomError(`Skill file is not a safe regular file: ${skillFile}`);
  }
}

async function lstatIfExists(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
}
