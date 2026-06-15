/**
 * 生成最小 unified diff preview 所需的输入。
 *
 * v0.4 的 diff 只用于“写入前给用户确认”，不作为可被机器重新应用的 patch。因此这里
 * 只需要知道文件路径、旧内容和新内容，就能渲染出足够用户判断的文本差异。
 */
export type RenderUnifiedDiffInput = {
  /** 展示在 diff header 中的 workspace 相对路径。 */
  path: string;

  /** 修改前的完整文本内容。 */
  oldContent: string;

  /** 修改后的完整文本内容。 */
  newContent: string;
};

/** diff preview 中变化区域前后保留的上下文行数。 */
const DIFF_CONTEXT_LINES = 2;

/**
 * 渲染 v0.4 使用的最小 unified diff preview。
 *
 * 这个函数只服务于写入前给用户确认，不是完整 git diff 实现，也不负责 patch apply。
 * 它接收完整旧文件和新文件内容，但只展示实际变化区域以及少量上下文，避免小改动时把
 * 整个文件都渲染成“全部删除 + 全部新增”。
 */
export function renderUnifiedDiff(input: RenderUnifiedDiffInput): string {
  if (input.oldContent === input.newContent) {
    return [`--- ${input.path}`, `+++ ${input.path}`, "@@", "No changes."].join("\n");
  }

  /** 先按行处理，diff preview 的展示粒度是“行”，而不是字符或 token。 */
  const oldLines = splitLines(input.oldContent);
  const newLines = splitLines(input.newContent);

  /**
   * 找出文件开头连续相同的行数。
   *
   * 这些行不属于变化区域，只需要在 diff 中保留靠近变化位置的少量上下文。
   */
  const prefixLength = countCommonPrefix(oldLines, newLines);

  /**
   * 找出文件结尾连续相同的行数。
   *
   * 传入 prefixLength 是为了避免在“整个文件都相同”或短文件场景中，后缀统计越过前缀。
   */
  const suffixLength = countCommonSuffix(oldLines, newLines, prefixLength);

  /** 旧文件中变化区域的结束位置，不包含后缀中未变化的行。 */
  const oldChangeEnd = oldLines.length - suffixLength;

  /** 新文件中变化区域的结束位置，不包含后缀中未变化的行。 */
  const newChangeEnd = newLines.length - suffixLength;

  /** diff 展示从变化区域前的少量上下文开始，避免只看到孤立的增删行。 */
  const contextStart = Math.max(0, prefixLength - DIFF_CONTEXT_LINES);

  /** diff 展示到变化区域后的少量上下文结束，避免把整个文件都打印出来。 */
  const oldContextEnd = Math.min(oldLines.length, oldChangeEnd + DIFF_CONTEXT_LINES);

  /**
   * v0.4 暂时不输出标准 hunk 行号（例如 @@ -10,3 +10,3 @@）。
   * 当前目标是让用户看懂改动内容，而不是生成可被 patch / git apply 等外部工具重新应用的标准补丁。
   */
  return [
    `--- ${input.path}`,
    `+++ ${input.path}`,
    "@@",
    ...oldLines.slice(contextStart, prefixLength).map((line) => ` ${line}`),
    ...oldLines.slice(prefixLength, oldChangeEnd).map((line) => `-${line}`),
    ...newLines.slice(prefixLength, newChangeEnd).map((line) => `+${line}`),
    ...oldLines.slice(oldChangeEnd, oldContextEnd).map((line) => ` ${line}`),
  ].join("\n");
}

/**
 * 将文本内容拆成行。
 *
 * 这里同时兼容 Unix 的 `\n` 和 Windows 的 `\r\n`。空文件返回空数组，而不是 `[""]`，
 * 这样新建空文件或清空文件时不会生成一行假的 diff 内容。
 */
function splitLines(content: string): string[] {
  if (content === "") {
    return [];
  }

  return content.split(/\r?\n/u);
}

function countCommonPrefix(left: string[], right: string[]): number {
  const maxLength = Math.min(left.length, right.length);

  for (let index = 0; index < maxLength; index++) {
    if (left[index] !== right[index]) {
      return index;
    }
  }

  return maxLength;
}

function countCommonSuffix(left: string[], right: string[], prefixLength: number): number {
  const maxLength = Math.min(left.length, right.length) - prefixLength;

  for (let offset = 0; offset < maxLength; offset++) {
    const leftIndex = left.length - 1 - offset;
    const rightIndex = right.length - 1 - offset;

    if (left[leftIndex] !== right[rightIndex]) {
      return offset;
    }
  }

  return maxLength;
}
