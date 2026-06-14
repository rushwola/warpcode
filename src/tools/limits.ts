/**
 * v0.3 只读工具的最小输出边界。
 *
 * 这些限制的职责是防止单次工具结果过大，把大量文件内容或搜索结果直接塞进模型上下文。
 * 它们不是完整的 context trimming / summarization 机制；真正的上下文管理会在后续阶段实现。
 */
/** 单次 read_file 最多读取的文件字节数，超过后只返回前缀内容并标记 truncated。 */
export const MAX_FILE_BYTES = 200_000;

/** 单次 list_files 最多返回的目录项数量，避免大目录一次性污染上下文。 */
export const MAX_LIST_ENTRIES = 200;

/** 单次 glob 最多返回的文件匹配数量，达到上限后停止继续收集结果。 */
export const MAX_GLOB_MATCHES = 200;

/** 单次 grep 最多返回的文本匹配行数量，达到上限后短路停止搜索。 */
export const MAX_GREP_MATCHES = 200;
