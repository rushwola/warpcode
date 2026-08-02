/**
 * v0.3 文件遍历默认跳过的目录名。
 *
 * 这些目录通常要么体积很大，要么是生成物 / 运行时状态，不适合作为早期代码理解上下文。
 * 这里先按目录 basename 做简单判断，不解析 .gitignore；后续如果需要更贴近项目规则，
 * 可以在 workspace 层扩展为可配置 ignore policy。
 */
export const DEFAULT_IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  "node_modules",
  ".agentloom",
  "dist",
  "coverage",
]);

/** 判断目录名是否应在递归遍历时跳过。 */
export function isIgnoredDirectoryName(name: string): boolean {
  return DEFAULT_IGNORED_DIRECTORY_NAMES.has(name);
}
