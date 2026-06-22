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

/**
 * v0.6 bash 命令执行的最小输出与超时边界。
 *
 * 与只读工具一样，这些限制只防止单次命令结果过大或长时间挂起，不是完整的 sandbox
 * 或资源隔离机制。更细的命令风险分类、环境变量白名单和进程树清理留到 v0.6.2。
 */
/** 单次 bash 命令 stdout / stderr 各自最多保留的字节数，超过后截断并标记 truncated。 */
export const MAX_BASH_OUTPUT_BYTES = 64 * 1024;

/** bash 命令默认超时时间；模型未显式指定 timeout 时使用。 */
export const DEFAULT_BASH_TIMEOUT_MS = 120_000;

/** bash 命令允许的最大超时时间，避免模型请求超长命令把 agent 挂死。 */
export const MAX_BASH_TIMEOUT_MS = 600_000;

/**
 * v0.6.1 网络检索工具的最小边界。
 *
 * 同样只防止单次结果过大或请求长时间挂起，不是完整的网络隔离或缓存机制。
 */
/** 单次 web_search 最多返回的候选来源数量，超过后截断并标记 truncated。 */
export const MAX_WEB_SEARCH_RESULTS = 10;

/** 单次 web_fetch 最多保留的网页正文字节数，超过后截断并标记 truncated。 */
export const MAX_WEB_FETCH_BYTES = 64 * 1024;

/** 网络请求默认超时时间；search / fetch 共用。 */
export const DEFAULT_WEB_TIMEOUT_MS = 30_000;

/** 网络请求允许的最大超时时间。 */
export const MAX_WEB_TIMEOUT_MS = 120_000;
