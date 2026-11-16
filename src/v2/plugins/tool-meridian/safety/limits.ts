/**
 * 【α3 安全叶子·v1 常量摘录】
 * 出处：v1 src/tools/limits.ts（v1.2.2 冻结）。v1 原文件还承载 list/glob/grep/web 等
 * v2 尚不存在的工具边界，这里只摘录 α3 两个参考工具（read_file/bash）与安全针需要的
 * 四个常量，不整文件复制无关数字。值与 v1 逐字一致，调整时必须两边对账。
 */

/**
 * 单次 read_file 最多读取的文件字节数，超过后只返回前缀内容并标记 truncated。
 * 出处：v1 limits.ts MAX_FILE_BYTES（v0.3 只读工具边界）。
 */
export const MAX_FILE_BYTES = 200_000;

/**
 * 工具 outcome 正文最多保留的字节数，超过后安全针做头段截断。
 * 出处：v1 limits.ts MAX_BASH_OUTPUT_BYTES（v0.6 bash 输出边界）；α3 安全针把同一
 * 64KB 边界统一施加到所有工具的折回正文，而非 bash 专属。
 */
export const MAX_BASH_OUTPUT_BYTES = 64 * 1024;

/**
 * bash 命令默认超时时间；模型未显式指定 timeoutMs 时使用。
 * 出处：v1 limits.ts DEFAULT_BASH_TIMEOUT_MS（v0.6）。
 */
export const DEFAULT_BASH_TIMEOUT_MS = 120_000;

/**
 * bash 命令允许的最大超时时间，避免模型请求超长命令把 turn 挂死。
 * 出处：v1 limits.ts MAX_BASH_TIMEOUT_MS（v0.6）。
 */
export const MAX_BASH_TIMEOUT_MS = 600_000;
