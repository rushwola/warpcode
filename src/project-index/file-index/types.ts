/**
 * FileIndex 内核的共享类型。
 *
 * FileIndex 是纯内存的模糊文件索引（fzf/nucleo 风格打分），不持有文件句柄、
 * 不做持久化。它的输入是一个"路径字符串列表"（由 scanner 从 git/workspace 收集），
 * 输出是带分数的命中结果。排序与 frecency/mtime 的融合在 service 层完成。
 */

/** 单条模糊匹配结果。 */
export type FuzzySearchResult = {
  /** 相对 workspace root 的路径（目录条目以 / 结尾，由 IndexedPath 决定）。 */
  path: string;
  /** 最终排序分数（越大越好），已融合 fuzzy 分、basename 权重、test 降权。 */
  score: number;
  /** 本次匹配在路径中命中的字符下标（供 UI 高亮），未做匹配时为空数组。 */
  positions: number[];
};

/** 索引中的一条路径记录。 */
export type IndexedPath = {
  /** 归一化后的相对路径，目录以 / 结尾。 */
  path: string;
  /** 是否为目录条目（find_file 的 includeDirectories 控制是否参与返回）。 */
  isDirectory: boolean;
};

/** 渐进构建状态：调用方可据此在 UI 上展示 "已索引 N 个文件"。 */
export type IndexBuildProgress = {
  /** 已完成位图/小写预处理的路径数（可被 search 检索的前缀长度）。 */
  readyCount: number;
  /** 去重后的路径总数。 */
  totalCount: number;
};
