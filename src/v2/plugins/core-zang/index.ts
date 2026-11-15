/**
 * core-zang 插件：注册 α2 的六个核心脏腑。
 *
 * 一个插件包统管六个脏腑（α2 体量小，不拆六个插件；出现独立替换需求再按 Rule of Three 拆）。
 * v1 叶子能力都在各工厂里做窄接口包装，这里只负责按依赖声明装配；inject 列表必须反映
 * 真实构造依赖（拓扑序、缺失快速失败、循环检测都由 α1 服务注册表白送）。
 *
 * 注意 config 依赖的 `projection` 脏腑不由本插件注册——它是宿主机制件，由 loader/
 * 测试装配方提供，因此 core-zang 不能在没有 projection 的环境里单独构造 config。
 */
import type { ShellProvider } from "../../../shell/shell-provider.js";
import type { Plugin } from "../../kernel/index.js";
import { createConfigZang } from "./config.js";
import { createCredentialsZang } from "./credentials.js";
import { createLlmZang } from "./llm.js";
import { createSessionsZang } from "./sessions.js";
import { createShellZang } from "./shell.js";
import { createWorkspaceZang } from "./workspace.js";

export interface CoreZangOptions {
  /** 工作区根目录（workspace 脏腑用，config 文件也定位在其 .warpcode 下）。 */
  root: string;
  /** 测试注入的 auth.json 路径；缺省 ~/.warpcode/auth.json。 */
  authFilePath?: string;
  /** 测试注入的假 ShellProvider；生产路径内部探测。 */
  shellProvider?: ShellProvider;
  /** config mtime 轮询间隔；测试可调小。 */
  configPollIntervalMs?: number;
}

/** 调用具体实现自带的内部 dispose 钩子（窄接口不暴露它）。 */
function disposeInternal(instance: unknown): void {
  (instance as { dispose?: () => void }).dispose?.();
}

export function createCoreZangPlugin(options: CoreZangOptions): Plugin {
  return {
    name: "core-zang",
    setup(ctx) {
      // config 要发 configChanged 投影，故依赖宿主的 projection 机制脏腑。
      ctx.service("config", createConfigZang({
        root: options.root,
        pollIntervalMs: options.configPollIntervalMs,
      }), { inject: ["projection"], dispose: disposeInternal });

      ctx.service("credentials", createCredentialsZang({
        authFilePath: options.authFilePath,
      }));

      ctx.service("llm", createLlmZang(), {
        inject: ["config", "credentials"],
        dispose: disposeInternal,
      });

      // root 由装配选项给定，不经过 config；故 workspace 无 inject。
      ctx.service("workspace", createWorkspaceZang({ root: options.root }));

      // 默认 cwd 取自 workspace 脏腑，因此声明对它的构造依赖。
      ctx.service("shell", createShellZang({ provider: options.shellProvider }), {
        inject: ["workspace"],
        dispose: disposeInternal,
      });

      ctx.service("sessions", createSessionsZang(), { dispose: disposeInternal });
    },
  };
}
