/**
 * 项目指令加载器。
 *
 * 职责：
 * 1. 调用 discoverInstructionFiles 发现需要加载的文件
 * 2. 读取每个文件内容，单文件截断到 40KB
 * 3. 调用 detectConflicts 检测疑似冲突
 * 4. 返回结构化的 LoadedProjectInstructions | null
 *
 * 注意：本模块只负责"加载数据"，不负责 prompt 格式化。
 * 将指令拼接成 system prompt 文本是 prompt 层的职责
 * （见 prompt/system-prompt.ts 中的 buildProjectInstructionsSection）。
 * 这样 memory 层可以被非 prompt 场景复用（TUI 侧边栏展示、debug 命令打印等）。
 */

import { readFile } from "node:fs/promises";
import type {
  LoadedInstruction,
  LoadedProjectInstructions,
} from "./types.js";
import { discoverInstructionFiles } from "./discover.js";
import { detectConflicts } from "./conflict-detect.js";

/**
 * 单文件最大字节数。
 *
 * 40KB ≈ 约 10K tokens（英文）/ 20K 字符（中文），足够容纳绝大多数项目约定。
 * 超过截断，截断标记由 prompt 层在格式化时添加。
 */
export const MAX_INSTRUCTION_FILE_SIZE = 40_000;

/**
 * 读取单个指令文件，超过大小限制时截断。
 */
async function readInstructionFile(
  path: string,
): Promise<{ content: string; truncated: boolean }> {
  const raw = await readFile(path, "utf-8");
  const truncated = raw.length > MAX_INSTRUCTION_FILE_SIZE;
  const content = truncated ? raw.slice(0, MAX_INSTRUCTION_FILE_SIZE) : raw;
  return { content: content.trimEnd(), truncated };
}

/**
 * 加载项目指令（纯数据加载，不做 prompt 格式化）。
 *
 * 流程：discover → read → detect conflicts。
 * 如果没有发现任何指令文件，返回 null。
 * 单个文件读取失败不影响其他文件，打印 warn 后跳过。
 *
 * 返回的 LoadedProjectInstructions 包含结构化的指令列表和冲突信息，
 * prompt 层负责将其格式化为 system prompt 文本。
 */
export async function loadProjectInstructions(
  workspaceRoot: string,
  options: { disabled?: boolean } = {},
): Promise<LoadedProjectInstructions | null> {
  const discovered = await discoverInstructionFiles(workspaceRoot, options);

  if (discovered.length === 0) {
    return null;
  }

  const loaded: LoadedInstruction[] = [];

  for (const { path, scope } of discovered) {
    try {
      const { content, truncated } = await readInstructionFile(path);
      // 空文件（全空白）跳过
      if (content.trim().length === 0) continue;
      loaded.push({ path, scope, content, truncated });
    } catch (err) {
      // 单个文件读取失败不阻塞启动，打印 warn 后继续加载其他文件
      console.warn(
        `[instructions] Failed to read ${path}: ${(err as Error).message}`,
      );
    }
  }

  if (loaded.length === 0) {
    return null;
  }

  const conflicts = detectConflicts(loaded);

  return {
    instructions: loaded,
    conflicts,
  };
}
