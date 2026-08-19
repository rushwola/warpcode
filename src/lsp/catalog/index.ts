/**
 * LSP catalog 入口：把内置 server 列表与用户 jsonc 里的 resolved 覆盖合并成最终
 * 交给 LspManager 的 LspServer[]。
 *
 * 设计（spec §4 / §8）：
 *   - 内置 24 个 server 由 buildBuiltinServers(workspaceRoot) 生成默认定义；
 *   - 用户在 lsp.servers 里按 id 做 partial patch（enabled/command/args/extensions/env/
 *     initialization）；enabled:true 的项作为 overrides 传入，enabled:false 的内置 id 经
 *     disabledBuiltins 传入并在默认补回阶段跳过；
 *   - 未知 id（不在内置集合）成为自定义 server：必须有 command + extensions（schema 已
 *     强制），root() 回退到 workspace root，spawn 用用户声明的命令。
 *
 * 这样 loader 只产出纯数据 ResolvedLspServerConfig，不知道 LspServer 的函数形态；
 * 命令/root 策略等"活定义"仍集中在本目录，保持 config 层与 lsp kernel 解耦。
 */
import type { ResolvedLspServerConfig } from "../../config/types.js";
import { buildBuiltinServers } from "./builtin.js";
import type { LspServer, LspSpawnSpec } from "../types.js";

export { nearestRoot, strictNearestRoot } from "./root.js";

/** 一个被禁用内置 server 的展示信息（供设置页列出，不参与路由/spawn）。 */
export type DisabledBuiltin = {
  id: string;
  name: string;
  extensions: string[];
  /** 禁用声明所在的配置层（user/project），供设置页徽标。 */
  scope: "builtin" | "user" | "project";
  installHint?: string;
};

/** catalog 合并结果：启用的活定义 + 被禁用内置项的展示元数据。 */
export type BuiltLspServers = {
  servers: LspServer[];
  disabledServers: DisabledBuiltin[];
};

/**
 * 根据 resolved 配置构建最终 server 列表。
 *
 * @param workspaceRoot 工作区根（自定义 server 和无标记内置 server 的回退根）
 * @param overrides loader 归约后的 lsp.servers（仅含 enabled 项）
 * @param disabledBuiltins 用户显式 enabled:false 的内置 server id（默认补回阶段跳过）
 */
export function buildServersFromConfig(
  workspaceRoot: string,
  overrides: ResolvedLspServerConfig[],
  disabledBuiltins: readonly { id: string; scope: "builtin" | "user" | "project" }[] = [],
): BuiltLspServers {
  const builtins = buildBuiltinServers(workspaceRoot);
  const byId = new Map(builtins.map((s) => [s.id, s]));
  const servers: LspServer[] = [];
  const seen = new Set<string>();
  const disabledScope = new Map(disabledBuiltins.map((d) => [d.id, d.scope]));
  const disabledServers: DisabledBuiltin[] = [];

  for (const override of overrides) {
    seen.add(override.id);
    const base = byId.get(override.id);
    if (base) {
      servers.push(applyOverride(base, override));
    } else {
      servers.push(customServer(workspaceRoot, override));
    }
  }

  // 未被用户覆盖的内置 server：按默认定义加入；被显式禁用的收集为展示元数据。
  for (const server of builtins) {
    if (seen.has(server.id)) continue;
    const scope = disabledScope.get(server.id);
    if (scope) {
      disabledServers.push({
        id: server.id,
        name: server.name ?? server.id,
        extensions: server.extensions,
        scope,
        installHint: server.installHint,
      });
    } else {
      servers.push(server);
    }
  }

  return { servers, disabledServers };
}

/** 把 resolved patch 应用到内置 server 定义上，返回新对象（不改原定义）。 */
function applyOverride(base: LspServer, patch: ResolvedLspServerConfig): LspServer {
  const extensions = patch.extensions.length > 0 ? patch.extensions : base.extensions;

  // command 被覆盖时，spawn 用用户命令；args/env/initialization 也相应替换。
  // 未覆盖 command 时，spawn 仍走内置命令，但额外叠加用户 env / initializationOptions。
  const spawn = (root: string): LspSpawnSpec => {
    if (patch.command) {
      return {
        command: patch.command,
        args: patch.args,
        ...(Object.keys(patch.env).length > 0 ? { env: patch.env } : {}),
        ...(patch.initialization ? { initializationOptions: patch.initialization } : {}),
      };
    }
    const spec = base.spawn(root);
    return {
      ...spec,
      args: patch.args.length > 0 ? patch.args : spec.args,
      env: { ...(spec.env ?? {}), ...patch.env },
      ...(patch.initialization ? { initializationOptions: patch.initialization } : {}),
    };
  };

  return {
    ...base,
    extensions,
    scope: patch.scope,
    spawn,
  };
}

/** 构造自定义 server：root 恒为 workspace root，spawn 完全由用户配置决定。 */
function customServer(workspaceRoot: string, cfg: ResolvedLspServerConfig): LspServer {
  return {
    id: cfg.id,
    name: cfg.id,
    builtin: false,
    scope: cfg.scope,
    extensions: cfg.extensions,
    root: () => workspaceRoot,
    spawn: () => ({
      command: cfg.command!,
      args: cfg.args,
      ...(Object.keys(cfg.env).length > 0 ? { env: cfg.env } : {}),
      ...(cfg.initialization ? { initializationOptions: cfg.initialization } : {}),
    }),
  };
}
