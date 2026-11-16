/**
 * read_file 参考工具插件（α3 两个范本工具之一）。
 *
 * 身份纪律：这是给 DIY 工具作者照抄的**范本**，不是工具集交付的开端。它演示一个
 * 只读工具的完整标准形状——挂一个 `tool:<name>` 服务即完成接入，不碰经络、不碰针、
 * 不 import 内核以外的任何机制件；权限经凭 readOnly:true 默认放行，安全针的脱敏/截断
 * 由工具脉统一兜底，工具自身只关心"怎么读、读出什么"。
 *
 * 与 v1 src/tools/read-file.ts 的差异都是 harness 形状差异，业务行为逐字对齐：
 * - v1 经 ToolContext.workspace 读取，v2 经 execute 上下文的 turn 快照定位器取 workspace 脏腑；
 * - v1 的 readTracker 可编辑快照不搬（编辑类工具整体在 DIY backlog，没有消费方）；
 * - 入参校验抛错由工具脉 guardedExecute 段归一化为 isError outcome（v1 由 ToolExecutor 兜底）；
 * - 200KB 截断边界仍烤在 v1 workspace 层，本插件只负责把 truncated 翻译成模型可见的正文说明。
 */
import type { JsonSchema } from "../../../../llm/provider.js";
import type { Plugin } from "../../../kernel/index.js";
import type { WorkspaceZang } from "../../core-zang/workspace.js";
import { MAX_FILE_BYTES } from "../../tool-meridian/safety/limits.js";
import type { ToolDefinition, ToolExecuteContext, ToolResult } from "../../tool-meridian/types.js";

/**
 * 暴露给模型的入参 schema，逐字复制 v1 readFileInputSchema：
 * 模型生成的 input 永远是不可信数据，schema 只是协议声明，运行时仍要自己校验。
 */
const readFileInputSchema: JsonSchema = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Path to the file to read, relative to the workspace root.",
    },
  },
  required: ["path"],
  additionalProperties: false,
};

/** 运行时入参校验：与 v1 parseReadFileInput 同文案，抛错由 guardedExecute 段归一化。 */
function parsePath(input: unknown): string {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    typeof (input as { path?: unknown }).path !== "string" ||
    ((input as { path: string }).path).trim() === ""
  ) {
    throw new Error("read_file requires a non-empty string path.");
  }
  return (input as { path: string }).path;
}

/**
 * 工具定义工厂。注意依赖访问纪律：
 * inject:["workspace"] 只声明构造拓扑（缺失在装配期 loud fail、保证预热序），
 * 真正读取发生在 execute 里、用每次 turn 的快照定位器 ctx.zang——单例工具不能持有
 * 构造期定位器，那会把一次性快照句柄长生命周期泄漏、挡住热替换 record 的退役。
 */
export function createReadFileToolPlugin(): Plugin {
  return {
    name: "tool-read-file",
    setup(ctx) {
      ctx.service(
        "tool:read_file",
        () => {
          const tool: ToolDefinition = {
            name: "read_file",
            description: "Read a text file from the current workspace.",
            inputSchema: readFileInputSchema,
            // 只读：权限经据此默认放行，不需要 classify；安全针仍统一加工 outcome。
            readOnly: true,

            async execute(execCtx: ToolExecuteContext, input: unknown): Promise<ToolResult> {
              const relPath = parsePath(input);
              const workspace = execCtx.zang.workspace as WorkspaceZang;

              // 路径越界/目录路径由 v1 workspace 抛错，这里不 catch：
              // guardedExecute 段统一归一化为"工具执行失败"error outcome，turn 继续。
              const file = await workspace.readTextWithMeta(relPath);

              // 截断说明是给模型看的正文（v1 同文案）；结构化标志进 metadata 供调试/审计。
              const content = file.truncated
                ? [
                    `File truncated: showing first ${MAX_FILE_BYTES} bytes of ${file.sizeBytes}.`,
                    file.content,
                  ].join("\n")
                : file.content;

              return {
                content,
                metadata: {
                  path: relPath,
                  sizeBytes: file.sizeBytes,
                  truncated: file.truncated,
                },
              };
            },
          };
          return tool;
        },
        { inject: ["workspace"] },
      );
    },
  };
}
