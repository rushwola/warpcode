/**
 * 工具风险分级的单点规则（α3）。
 *
 * 权限针（before:guardedExecute）与 guardedExecute 段都需要风险分级：前者据此决定
 * 放行/询问/硬拒，后者把分级写进 outcome.metadata 供审计。两处若各写一套缺省规则，
 * 迟早漂移成"询问时一个级别、落桶时另一个级别"。本模块是唯一规则源：
 *
 * - 工具自带 classify：以它对本次实际入参的判定为准（吃 input，故同一工具不同
 *   入参可以有不同风险，典型如 bash 的只读子命令 vs 危险子命令）；
 * - 无分级器：只读工具天然 read_only；非只读工具"拿不准"，保守落 workspace_write，
 *   权限针对它走询问——保守主义对齐 v1 未知命令的处置。
 */
import type { ToolRiskLevel } from "../../contract/qi.js";
import type { ToolDefinition } from "./types.js";

export function resolveToolRisk(tool: ToolDefinition, input: unknown): ToolRiskLevel {
  if (tool.classify) return tool.classify(input);
  return tool.readOnly ? "read_only" : "workspace_write";
}
