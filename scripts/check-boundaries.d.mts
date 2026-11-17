/**
 * check-boundaries.mjs 的类型声明：边界脚本是 .mjs 纯 JS，
 * 测试以虚拟 fixture 驱动其导出的纯函数，NodeNext 下需要相邻 .d.mts 才能通过 tsc。
 */
export interface BoundaryTargetArgs {
  /** 导入方相对 src 的路径。 */
  relFile: string;
  /** 已解析的被导入方相对 src 路径。 */
  target: string;
  /** 导入语句全文（规则五 b 判顶层 import type 用）。 */
  statement?: string;
}

/** 评估一条导入是否越界：返回违规消息，null 表示放行。 */
export declare function evaluateTarget(args: BoundaryTargetArgs): string | null;
