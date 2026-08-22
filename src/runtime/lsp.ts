/**
 * LSP 常驻服务 facade（v1.1 / v1.1.1 动态开关重构）。
 *
 * 形态对标 MCP registry：长生命周期、跨 runtime/会话复用，用 attach() 把 `lsp` 工具投影进
 * 每个 runtime 自己的 ToolRegistry。关键区别：LSP 只有一个聚合工具（无 deferred/OAuth/trust），
 * 因此 attach 只做一件事——按当前总开关注册/注销 `lsp` 工具，并在开关跳变时通知附件重建静态
 * system prompt。
 *
 * manager 生命周期：
 *   - start()/reloadFromConfig() 都按最新配置构造 manager（enabled 标志透传给 manager）；
 *   - 即使 features.lsp=false 也构造一个"展示用 manager"（enabled:false，不路由/spawn），
 *     让设置页/状态栏始终能列出完整 server 列表；
 *   - 但 getManager()（LspController 窄接口）仅在 enabled=true 时返回 manager，总开关关时
 *     返回 null——lsp 工具据此报"已禁用"，edit/write 诊断回调据此短路。
 *   - reloadFromConfig 会 dispose 旧 manager（杀掉已 spawn 的 server 进程）再建新的，
 *     因此关开关能立即停进程，开开关能拿到全新路由表。
 *
 * 边界：entrypoints → 本文件（src/runtime/）→ src/lsp/，与 mcp 同形态。
 */
import { loadConfig } from "../config/loader.js";
import { createWorkspace } from "../workspace/workspace.js";
import { LspManager } from "../lsp/manager.js";
import { buildServersFromConfig } from "../lsp/catalog/index.js";
import type { LspController } from "../lsp/controller.js";
import { createLspTool } from "../tools/lsp-tool.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { LspServerView } from "../lsp/types.js";

/** Re-export 给入口层使用的脱敏视图类型（经 runtime barrel 透出）。 */
export type { LspServerView };

/**
 * 附件：一次 attach() 的句柄。detach 把本服务投影进该 tools 的 `lsp` 工具注销，
 * 不影响 manager / server 连接（VSCode 下服务跨 runtime 复用）。
 *
 * setListeners 供 AgentRuntime 构造后挂 onEnabledChanged 桥接（bootstrap 阶段 attach
 * 只负责把工具投影进 ToolRegistry，此时 runtime 实例还不存在）。
 */
export interface LspAttachment {
  /** 注入/替换跳变监听者（runtime 据此重建静态 system prompt）。 */
  setListeners(hooks: LspAttachHooks): void;
  detach(): void;
}

/** attach 时传入的回调：总开关 enabled 跳变时通知附件（runtime 据此重建静态 prompt）。 */
export interface LspAttachHooks {
  onEnabledChanged?(enabled: boolean): void;
}

/** service 级监听器（runtime 把 manager 状态桥成 typed 事件）。 */
export interface LspServiceListeners {
  onStatus?(view: LspServerView): void;
  onLog?(line: string): void;
}

/**
 * LSP 常驻服务公共句柄（入口层可见）。同时实现 LspController，供 `lsp` 工具/诊断回调
 * 惰性取当前 manager——工具闭包捕获 service 本身而非某个 manager 实例。
 */
export interface LspService extends LspController {
  /** 启动：加载配置并构造 manager（懒启动，不立即 spawn 任何进程）。幂等。 */
  start(): Promise<void>;
  /** 关闭所有已连接的 language server（扩展 deactivate / CLI 结束调用）。 */
  stop(): Promise<void>;

  /**
   * 配置写回后重建 manager（重新读盘、按新配置建路由表、杀旧进程）。
   * 若 features.lsp 总开关跳变，会对所有附件注册/注销 `lsp` 工具并回调 onEnabledChanged。
   */
  reloadFromConfig(): Promise<void>;

  /** 当前所有 server 的脱敏状态视图（未触发的内置 server 也列出，禁用时也能列）。 */
  list(): LspServerView[];

  /** 订阅状态变化（VSCode 面板用）；回调立即收到一次快照，之后增量推送。 */
  subscribe(cb: (servers: LspServerView[]) => void): () => void;
  /** 订阅 server 日志（Output 面板用）。 */
  subscribeLog(cb: (line: string) => void): () => void;

  /**
   * 挂 service 级监听器（runtime 把 onStatus 桥成 lspServerStatus 事件）。
   * 返回 detach。reload 重建 manager 后自动重新挂接，调用方无需感知。
   */
  setListeners(listeners: LspServiceListeners): () => void;

  /**
   * 把 `lsp` 工具投影进一个 runtime 的 ToolRegistry：
   *   - 总开关开 → 立即注册 lsp 工具；
   *   - 总开关关 → 不注册（等开启时由 reloadFromConfig 注册）；
   *   - 之后开关跳变由服务自动 register/unregister，并经 hooks.onEnabledChanged 通知。
   * 必须在构建静态 system prompt 之前调用（priority=55 教育段按 lsp 工具是否存在开关）。
   */
  attach(tools: ToolRegistry, hooks?: LspAttachHooks): LspAttachment;
}

/**
 * 创建一个 LSP 常驻服务。
 *
 * 只调 loadConfig（quiet 模式：缺 model 不影响，因为这里不解析 model），按 resolved
 * 配置构造 manager。server 懒启动，构造后 start() 不会立即 spawn。
 */
export function createLspService(cwd: string): LspService {
  const workspace = createWorkspace(cwd);

  // 当前 manager。start() 后非空；即便总开关关也保留一个 enabled:false 的展示用 manager。
  let manager: LspManager | null = null;
  // 当前总开关状态（与 manager.options.enabled 一致，单独存以便跳变对比）。
  let enabled = false;
  // UI 状态订阅者（webview 面板/状态栏）。
  const subscribers = new Set<(servers: LspServerView[]) => void>();
  const logSubscribers = new Set<(line: string) => void>();
  // runtime 通过 setListeners 挂的 service 级桥接（reload 后需重新挂到新 manager）。
  let serviceListeners: LspServiceListeners = {};
  let detachServiceListeners: (() => void) | null = null;
  // 附件集合：每个 runtime 一个，持有它自己的 ToolRegistry 和跳变回调。
  const attachments = new Set<{
    tools: ToolRegistry;
    hooks?: LspAttachHooks;
    /** 该附件当前是否已注册 lsp 工具（开关反复跳变时据此幂等 register/unregister）。 */
    toolRegistered: boolean;
  }>();

  function readEnabled(): boolean {
    return loadConfig({ cwd, quiet: true }).features.lsp;
  }

  function buildManager(): LspManager {
    const config = loadConfig({ cwd, quiet: true });
    // 即使总开关关闭，也构建完整 server 列表（含被禁用内置项元数据），只是 enabled:false
    // 让 manager 不路由/spawn；设置页据此渲染"置灰的完整列表"，用户可重新勾选启用。
    const built = buildServersFromConfig(
      workspace.root,
      config.lsp.servers,
      config.lsp.disabledBuiltins,
    );
    const mgr = new LspManager({
      servers: built.servers,
      disabledServers: built.disabledServers,
      enabled: config.features.lsp,
      workspaceRoot: workspace.root,
    });
    // 任一 server 状态变化 → 广播全量脱敏快照（UI 整体重渲染该面板）。
    mgr.setListeners({
      onStatus: () => broadcastWith(mgr),
      onLog: (line) => {
        for (const cb of logSubscribers) cb(line);
        serviceListeners.onLog?.(line);
      },
    });
    // runtime 的 service 级 onStatus 桥接：单独挂一份（setListeners 是单播，不能与上面的
    // 广播互斥），reload 后重新挂接。
    detachServiceListeners?.();
    detachServiceListeners = mgr.setListeners({
      onStatus: (view) => serviceListeners.onStatus?.(view),
    });
    return mgr;
  }

  function broadcastWith(mgr: LspManager): void {
    const snapshot = mgr.listStatuses();
    for (const cb of subscribers) cb(snapshot);
  }

  /** 按当前 enabled 状态，对单个附件幂等地注册/注销 lsp 工具。 */
  function syncAttachmentTool(att: { tools: ToolRegistry; toolRegistered: boolean }): void {
    if (enabled && !att.toolRegistered) {
      att.tools.register(createLspTool(service));
      att.toolRegistered = true;
    } else if (!enabled && att.toolRegistered) {
      att.tools.unregister("lsp");
      att.toolRegistered = false;
    }
  }

  function attach(tools: ToolRegistry, hooks?: LspAttachHooks): LspAttachment {
    const att = { tools, hooks, toolRegistered: false };
    attachments.add(att);
    // 立即按当前状态重放：开启时当场注册，保证 attach 在静态 prompt 构建前完成时教育段可见。
    syncAttachmentTool(att);
    return {
      // AgentRuntime 构造后用它登记 onEnabledChanged（bootstrap 阶段 attach 时还没有 runtime）。
      setListeners(next) {
        att.hooks = next;
      },
      detach() {
        if (att.toolRegistered) {
          att.tools.unregister("lsp");
          att.toolRegistered = false;
        }
        attachments.delete(att);
      },
    };
  }

  const service: LspService = {
    // LspController：仅总开关开时返回 manager，工具/诊断惰性取用。
    getManager() {
      return enabled ? manager : null;
    },

    /**
     * v1.2.2：把 reference absDir 加入 manager extraRoots。
     * 仅在 enabled=true 时生效；总开关关时忽略（reference 服务此时也不会启动）。
     */
    addRoot(absDir: string) {
      if (enabled && manager) manager.addRoot(absDir);
    },
    /** v1.2.2：从 manager extraRoots 移除 reference。 */
    removeRoot(absDir: string) {
      if (enabled && manager) manager.removeRoot(absDir);
    },

    async start() {
      // LSP server 懒启动：start 只确保 manager 已构造（读配置、建路由表），
      // 不主动 spawn；真正的 initialize 发生在首次 lsp 工具调用或编辑落盘时。
      if (!manager) {
        enabled = readEnabled();
        manager = buildManager();
      }
    },

    async stop() {
      detachServiceListeners?.();
      detachServiceListeners = null;
      if (manager) {
        await manager.dispose();
        manager = null;
      }
    },

    async reloadFromConfig() {
      const wasEnabled = enabled;
      enabled = readEnabled();
      const config = loadConfig({ cwd, quiet: true });
      const built = buildServersFromConfig(
        workspace.root,
        config.lsp.servers,
        config.lsp.disabledBuiltins,
      );

      if (!manager) {
        // manager 还没构造（start 未调或已 stop）：直接建一个新的。
        manager = buildManager();
        broadcastWith(manager);
      } else {
        // 已有 manager：增量更新，只停被禁用/删除的 server，保留其他正在运行的。
        // 这样用户取消勾选一个 server 时不会把所有 LSP server 都杀掉重启。
        await manager.updateConfig({
          servers: built.servers,
          enabled: config.features.lsp,
          disabledServers: built.disabledServers,
        });
        broadcastWith(manager);
      }

      // 总开关跳变 → 对所有附件 live 地 register/unregister lsp 工具，并通知 runtime
      // 重建静态 system prompt（priority=55 教育段按工具是否存在开关）。per-server 开关
      // 只更新了 manager 的路由表，工具仍在，getManager 下次惰性取到新配置，无需动附件。
      if (wasEnabled !== enabled) {
        for (const att of attachments) {
          syncAttachmentTool(att);
          att.hooks?.onEnabledChanged?.(enabled);
        }
      }
    },

    list() {
      if (!manager) {
        // 未 start（理论上宿主激活即 start）；懒构造一次以保证设置页总有数据。
        enabled = readEnabled();
        manager = buildManager();
      }
      return manager.listStatuses();
    },

    subscribe(cb) {
      subscribers.add(cb);
      if (manager) cb(manager.listStatuses());
      return () => {
        subscribers.delete(cb);
      };
    },

    subscribeLog(cb) {
      logSubscribers.add(cb);
      return () => {
        logSubscribers.delete(cb);
      };
    },

    setListeners(listeners) {
      serviceListeners = listeners;
      // 若 manager 已在，立即把 onStatus 桥接挂上（buildManager 也会挂，这里处理 start 后才
      // setListeners 的顺序）。detach 旧的避免重复。
      detachServiceListeners?.();
      detachServiceListeners = manager
        ? manager.setListeners({ onStatus: (view) => serviceListeners.onStatus?.(view) })
        : null;
      return () => {
        detachServiceListeners?.();
        detachServiceListeners = null;
        serviceListeners = {};
      };
    },

    attach,
  };

  return service;
}
