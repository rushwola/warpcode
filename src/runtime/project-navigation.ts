/**
 * ProjectNavigation 常驻服务 facade（v1.2 项目导航）。
 *
 * 形态对标 runtime/lsp.ts：长生命周期、跨 runtime/会话复用（VSCode 宿主在激活时创建并经
 * createRuntime 注入；CLI 路径在 bootstrap 自建）。它把三个 v1.2 内核服务拢在一起：
 *
 *   - ProjectIndexService（find_file 的模糊文件索引 + frecency/mtime）
 *   - ProjectOverviewService（project_overview + 静态 priority=60 全貌段的数据来源）
 *   - WorkspaceDiagnosticsInjector（每轮 <workspace_diagnostics> 动态段）
 *
 * 三个 feature 开关（features.projectIndex / projectOverview / lspDiagnostics）可以各自独立
 * 启停。reloadFromConfig（设置页写回 jsonc 后调用）按需 start/dispose 服务并对所有附件
 * register/unregister 对应工具，然后经 onToolsChanged 通知 runtime 重建静态 system prompt——
 * 与 LSP 的 attach 模型一致，不重建 runtime、不重启 LSP server 进程。
 *
 * 边界：entrypoints → 本文件（src/runtime/）→ src/project-index/，入口层不直接 import 内核。
 */
import { loadConfig } from "../config/loader.js";
import { createWorkspace } from "../workspace/workspace.js";
import type { ToolRegistry } from "../tools/registry.js";
import { findFileTool } from "../tools/find-file.js";
import { createProjectOverviewTool } from "../tools/project-overview.js";
import { createLspDiagnosticsTool } from "../tools/lsp-diagnostics.js";
import { ProjectIndexService } from "../project-index/project-index-service.js";
import { ProjectOverviewService } from "../project-index/overview/overview.js";
import { WorkspaceDiagnosticsInjector } from "../project-index/diagnostics/workspace-diagnostics.js";
import type { LspController } from "../lsp/controller.js";
import type { ProjectIndexSearcher } from "../tools/types.js";

/** 一次 attach() 的句柄：detach 注销投影工具，setListeners 登记开关跳变回调。 */
export interface ProjectNavigationAttachment {
  setListeners(hooks: { onToolsChanged?(): void }): void;
  detach(): void;
}

/** v1.2 三个开关的快照（reload 时对比变化用）。 */
type FeatureState = {
  projectIndex: boolean;
  projectOverview: boolean;
  lspDiagnostics: boolean;
};

export interface ProjectNavigationService {
  /** 启动：按当前配置构造并 start 各子服务（幂等）。 */
  start(): Promise<void>;
  /** 停止所有子服务并释放轮询定时器（扩展 deactivate / CLI 结束）。 */
  stop(): Promise<void>;
  /** 重新读盘配置，按需启停服务、register/unregister 工具，通知附件。 */
  reloadFromConfig(): Promise<void>;

  /** find_file 经 businessContext 使用的窄查询接口；projectIndex 关时返回 undefined。 */
  getIndexSearcher(): ProjectIndexSearcher | undefined;
  /**
   * v1.2.2 (PR-4)：返回 ProjectIndexService 完整实例，供 ReferenceNavigationService
   * 调 attachReference/detachReference 让 find_file 跨 reference 根搜。
   * projectIndex 关时返回 undefined。
   */
  getProjectIndex?(): ProjectIndexService | undefined;
  /** 静态段/工具用的 overview 服务；projectOverview 关时返回 undefined。 */
  getOverview(): ProjectOverviewService | undefined;
  /** 每轮动态诊断段注入器；lspDiagnostics 关时返回 undefined。 */
  getDiagnosticsInjector(): WorkspaceDiagnosticsInjector | undefined;
  /** 记录一次 find_file 搜索的曝光信号（frecency）。 */
  recordSearch(paths: string[]): void;
  /** 记录一次文件访问（read_file/edit_file），提升其 frecency。 */
  recordAccess(path: string, weight?: number): void;
  /** 文件写入后让诊断注入器丢弃该文件的已投递缓存（下轮重新评估）。 */
  invalidateDiagnostics(relativePath: string): void;

  /** 把三个工具按开关投影进一个 runtime 的 ToolRegistry。必须在静态 prompt 构建前调用。 */
  attach(tools: ToolRegistry, lsp: LspController): ProjectNavigationAttachment;
}

export function createProjectNavigationService(cwd: string): ProjectNavigationService {
  const workspace = createWorkspace(cwd);

  let index: ProjectIndexService | null = null;
  let overview: ProjectOverviewService | null = null;
  let diagnostics = new WorkspaceDiagnosticsInjector(); // 无状态句柄可常驻
  let state: FeatureState = { projectIndex: false, projectOverview: false, lspDiagnostics: false };
  let started = false;

  const attachments = new Set<{
    tools: ToolRegistry;
    lsp: LspController;
    hooks: { onToolsChanged?(): void };
    registered: Set<string>;
  }>();

  function readState(): FeatureState {
    const f = loadConfig({ cwd, quiet: true }).features;
    return {
      projectIndex: f.projectIndex,
      projectOverview: f.projectOverview,
      lspDiagnostics: f.lspDiagnostics,
    };
  }

  /** 按当前 state 对单个附件幂等地 register/unregister 三个工具。 */
  function syncAttachmentTools(
    att: { tools: ToolRegistry; lsp: LspController; registered: Set<string> },
  ): void {
    const want = new Set<string>();
    if (state.projectIndex) want.add("find_file");
    if (state.projectOverview) want.add("project_overview");
    if (state.lspDiagnostics) want.add("lsp_diagnostics");

    // 注册想要但还没注册的。
    for (const name of want) {
      if (att.registered.has(name)) continue;
      if (name === "find_file") att.tools.register(findFileTool);
      if (name === "project_overview" && overview) att.tools.register(createProjectOverviewTool(overview));
      if (name === "lsp_diagnostics") att.tools.register(createLspDiagnosticsTool(att.lsp));
      att.registered.add(name);
    }
    // 注销不再想要的。
    for (const name of [...att.registered]) {
      if (want.has(name)) continue;
      att.tools.unregister(name);
      att.registered.delete(name);
    }
  }

  async function ensureServices(): Promise<void> {
    // 任一开关需要索引 / overview 时才构造；两者都关则不产生后台轮询。
    const needIndex = state.projectIndex;
    const needOverview = state.projectOverview;

    if (needIndex && !index) {
      index = new ProjectIndexService(workspace);
      // waitForQueryable 让首批路径可查后再返回（不 await done，后台继续渐进构建）。
      await index.start({ waitForQueryable: true }).catch((err) => {
        console.warn(`[project-index] start failed: ${(err as Error).message}`);
      });
    }
    if (needOverview && !overview) {
      // overview 复用 index 的规模统计；index 关时传 undefined，overview 自行降级为顶层扫描。
      overview = new ProjectOverviewService(workspace, index ?? undefined);
    }
  }

  function teardownServices(): void {
    if (index) {
      index.dispose();
      index = null;
    }
    // overview 无后台资源，置空即可；diagnostics 注入器无定时器，保留实例（只清缓存）。
    overview = null;
    diagnostics.reset();
  }

  const service: ProjectNavigationService = {
    async start() {
      if (started) return;
      started = true;
      state = readState();
      await ensureServices();
    },

    async stop() {
      started = false;
      teardownServices();
    },

    async reloadFromConfig() {
      const next = readState();
      const changed =
        next.projectIndex !== state.projectIndex ||
        next.projectOverview !== state.projectOverview ||
        next.lspDiagnostics !== state.lspDiagnostics;
      state = next;
      if (next.projectIndex || next.projectOverview) {
        await ensureServices();
      } else {
        // 两个需要后台资源的开关都关了：停轮询。
        if (index) {
          index.dispose();
          index = null;
        }
        overview = null;
      }
      // 无论开关是否变化都重放一次工具集（reload 也可能是 server 配置变化的连带调用，幂等）。
      for (const att of attachments) syncAttachmentTools(att);
      diagnostics.reset();
      if (changed) {
        for (const att of attachments) att.hooks.onToolsChanged?.();
      }
    },

    getIndexSearcher() {
      return index ?? undefined;
    },
    /**
     * v1.2.2 (PR-4)：返回 ProjectIndexService 完整实例。ReferenceNavigationService
     * 用它调 attachReference/detachReference 让 find_file 跨 reference 根。
     * projectIndex 关闭时返回 undefined。
     */
    getProjectIndex() {
      return index ?? undefined;
    },
    getOverview() {
      return overview ?? undefined;
    },
    getDiagnosticsInjector() {
      // 只有开关开时才参与每轮构建；关时返回 undefined，agent-runtime 据此跳过。
      return state.lspDiagnostics ? diagnostics : undefined;
    },
    recordSearch(paths) {
      index?.recordSearch(paths);
    },
    recordAccess(path, weight) {
      index?.recordAccess(path, weight);
    },
    invalidateDiagnostics(relativePath) {
      diagnostics.invalidateFile(relativePath);
    },

    attach(tools, lsp) {
      const att = { tools, lsp, hooks: {}, registered: new Set<string>() };
      attachments.add(att);
      syncAttachmentTools(att);
      return {
        setListeners(hooks) {
          att.hooks = hooks;
        },
        detach() {
          for (const name of att.registered) tools.unregister(name);
          att.registered.clear();
          attachments.delete(att);
        },
      };
    },
  };

  return service;
}
